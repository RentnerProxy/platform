pub(super) mod assets;
mod authority;
mod calls;
mod frame_tokens;
mod frames;
mod operation_policy;
mod package;
mod providers;

use std::{
    collections::BTreeMap,
    fs::{self, DirBuilder, Permissions},
    io,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt, chown},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::body::Body;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode, Version,
    body::Incoming,
    header::{self, HeaderMap, HeaderValue},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Serialize;
use serde_json::Value;
use tokio::{
    net::UnixListener,
    sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore},
    task::JoinSet,
    time::{Instant, timeout, timeout_at},
};
use tokio_util::sync::CancellationToken;

use super::{catalog, crash_log, lifecycle};
use crate::app_install::TargetEnvironment;
use crate::app_ipc::{
    APP_ROOT, WEB_UID,
    filesystem::require_safe_parents,
    gateway::{
        APP_API_PREFIX, HEADER_TIMEOUT, MAX_HEADER_BYTES, MAX_HEADERS, MAX_JSON_BYTES,
        MAX_UI_LEASE_MS, RPC_TIMEOUT, UI_LEASE, UI_LEASE_REMAINING_MS, send_to_peer,
    },
    wire_json,
};

use super::{MAX_GENERATION, bad, valid_id};
pub(super) use package::Package;
pub(super) use providers::Publication as ProviderPublication;

const SOCKET: &str = "/run/rentnerproxy/app-ui/web.sock";
const MAX_CONNECTIONS: usize = 16;
const MAX_LIST_REQUESTS: usize = 2;
const MAX_LIST_PROBES: usize = 16;
const LIST_RECHECK_TIMEOUT: Duration = Duration::from_millis(250);
// Accommodates 256 entries, including the descriptors and route/permission metadata.
const MAX_LIST_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_CATALOG_RESPONSE_BYTES: usize = 12 * 1024 * 1024;
const MAX_INSTALL_BYTES: usize = 4 * 1024;
// An install or lifecycle request with an approval or revocation of up to 128 grants.
const MAX_CATALOG_REQUEST_BYTES: usize = 64 * 1024;
// 256 installations with their release identity, state and provider profiles.
const MAX_TARGET_CHECK_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_OPERATIONS_PER_INSTALLATION: usize = 4;
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(20);
const LEASE_RETRY_DELAY: Duration = Duration::from_millis(250);

#[cfg(test)]
#[path = "../../tests/private/app_ui.rs"]
pub(super) mod tests;

#[derive(Clone)]
pub(super) struct Registry {
    entries: Arc<Mutex<BTreeMap<String, Arc<Entry>>>>,
    lists: Arc<Semaphore>,
    providers: providers::Registry,
    frame_keys: Option<Arc<frame_tokens::FrameKeys>>,
    authority: authority::Authority,
    pub(super) crash_logs: crash_log::CrashLogs,
}

struct Entry {
    package: Package,
    broker_socket: PathBuf,
    cancelled: CancellationToken,
    operations: Arc<Semaphore>,
    lease_cache: Mutex<Option<CachedLease>>,
    lease_refresh: AsyncMutex<()>,
}

enum CachedLease {
    Confirmed(Instant),
    Failed {
        retry_at: Instant,
        status: StatusCode,
    },
}

pub(super) struct Publication {
    registry: Registry,
    entry: Arc<Entry>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            entries: Arc::default(),
            lists: Arc::new(Semaphore::new(MAX_LIST_REQUESTS)),
            providers: providers::Registry::default(),
            frame_keys: None,
            authority: authority::Authority::default(),
            crash_logs: crash_log::CrashLogs::default(),
        }
    }
}

impl Registry {
    pub(super) fn with_frame_encryption() -> Self {
        let frame_keys = crate::runtime::encryption_key_from_environment()
            .ok()
            .map(zeroize::Zeroizing::new)
            .and_then(|root| frame_tokens::FrameKeys::from_root(&root).ok())
            .map(Arc::new);
        if frame_keys.is_none() {
            eprintln!("App UI frame encryption is unavailable");
        }
        Self {
            frame_keys,
            ..Self::default()
        }
    }

    pub(super) fn publish(&self, package: Package) -> Option<Publication> {
        self.publish_in(package, Path::new(APP_ROOT))
    }

    /// Make the providers of an activated generation invocable on the web socket.
    pub(super) fn publish_providers(
        &self,
        installation_id: &str,
        uid: u32,
        generation: u64,
    ) -> Option<ProviderPublication> {
        self.providers.publish(installation_id, uid, generation)
    }

    fn publish_in(&self, package: Package, app_root: &Path) -> Option<Publication> {
        let broker_socket = app_root
            .join(package.metadata.uid.to_string())
            .join(package.metadata.generation.to_string())
            .join("core.sock");
        let entry = Arc::new(Entry {
            package,
            broker_socket,
            cancelled: CancellationToken::new(),
            operations: Arc::new(Semaphore::new(MAX_OPERATIONS_PER_INSTALLATION)),
            lease_cache: Mutex::default(),
            lease_refresh: AsyncMutex::default(),
        });
        let key = entry.package.metadata.installation_id.clone();
        if let Some(previous) = self.entries.lock().ok()?.insert(key, Arc::clone(&entry)) {
            previous.retire();
        }
        Some(Publication {
            registry: self.clone(),
            entry,
        })
    }

    fn entry(&self, id: &str, generation: u64) -> Result<Arc<Entry>, StatusCode> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let entry = entries.get(id).ok_or(StatusCode::NOT_FOUND)?;
        if entry.package.metadata.generation != generation || entry.cancelled.is_cancelled() {
            return Err(StatusCode::PRECONDITION_FAILED);
        }
        Ok(Arc::clone(entry))
    }

    fn snapshot(&self) -> Result<Vec<Arc<Entry>>, StatusCode> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        Ok(entries.values().cloned().collect())
    }
}

impl Drop for Publication {
    fn drop(&mut self) {
        self.entry.retire();
        if let Ok(mut entries) = self.registry.entries.lock() {
            let id = &self.entry.package.metadata.installation_id;
            if entries
                .get(id)
                .is_some_and(|entry| Arc::ptr_eq(entry, &self.entry))
            {
                entries.remove(id);
            }
        }
    }
}

pub(super) fn bind() -> io::Result<UnixListener> {
    bind_path(Path::new(SOCKET))
}

fn bind_path(path: &Path) -> io::Result<UnixListener> {
    require_safe_parents(path.parent().expect("socket directory"), 0)?;
    let parent = path.parent().expect("socket directory");
    match DirBuilder::new().mode(0o700).create(parent) {
        Ok(()) => {
            chown(parent, Some(0), Some(WEB_UID))?;
            fs::set_permissions(parent, Permissions::from_mode(0o710))?;
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let metadata = fs::symlink_metadata(parent)?;
    if !metadata.is_dir()
        || metadata.uid() != 0
        || metadata.gid() != WEB_UID
        || metadata.mode() & 0o7777 != 0o710
    {
        return Err(bad("Unsafe app UI socket directory"));
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_socket() && metadata.uid() == 0 => {
            fs::remove_file(path)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
        _ => return Err(bad("Unsafe app UI socket")),
    }
    let listener = UnixListener::bind(path)?;
    chown(path, Some(0), Some(WEB_UID))?;
    fs::set_permissions(path, Permissions::from_mode(0o660))?;
    Ok(listener)
}

pub(super) async fn serve(
    listener: UnixListener,
    registry: Registry,
    catalog: catalog::Endpoint,
) -> io::Result<()> {
    let mut connections = JoinSet::new();
    let blocking = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        tokio::select! {
            _ = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                let (stream, _) = accepted?;
                if !stream.peer_cred().is_ok_and(|peer| peer.uid() == WEB_UID) {
                    continue;
                }
                let registry = registry.clone();
                let catalog = catalog.clone();
                let blocking = Arc::clone(&blocking);
                connections.spawn(async move {
                    let service = service_fn(move |request| {
                        let registry = registry.clone();
                        let catalog = catalog.clone();
                        let blocking = Arc::clone(&blocking);
                        async move {
                            let response = timeout(RPC_TIMEOUT, handle(registry, catalog, blocking, request))
                                .await
                                .unwrap_or(Err(StatusCode::GATEWAY_TIMEOUT))
                                .unwrap_or_else(empty);
                            Ok::<_, std::convert::Infallible>(response)
                        }
                    });
                    let connection = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_TIMEOUT)
                        .max_headers(MAX_HEADERS)
                        .max_buf_size(MAX_HEADER_BYTES)
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service);
                    let _ = timeout(CONNECTION_TIMEOUT, connection).await;
                });
            }
        }
    }
}

async fn handle(
    registry: Registry,
    catalog: catalog::Endpoint,
    blocking: Arc<Semaphore>,
    request: Request<Incoming>,
) -> Result<Response<Body>, StatusCode> {
    let uri = request.uri();
    if request.version() != Version::HTTP_11
        || uri.scheme().is_some()
        || uri.authority().is_some()
        || uri.query().is_some()
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (parts, incoming) = request.into_parts();
    let path = parts.uri.path();
    if parts.method == Method::GET {
        if !read_body(incoming).await?.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        if path == "/v1/apps" {
            return list(&registry).await;
        }
        if path == "/v1/catalog" {
            let view = catalog
                .view()
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            if view.len() > MAX_CATALOG_RESPONSE_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            return response("application/json", Bytes::from(view));
        }
        if let Some(id) = path
            .strip_prefix("/v1/catalog/crash-log/")
            .filter(|id| valid_id(id))
        {
            let log = registry.crash_logs.get(id).ok_or(StatusCode::NOT_FOUND)?;
            return json(&log, crash_log::RESPONSE_BYTES);
        }
        let (entry, resource, value) = selection(&registry, path)?;
        return protected(&entry, async {
            let operation = entry.operation_permit()?;
            let deadline = entry.check_live().await?;
            let reply = match (resource, value) {
                ("metadata", None) => json(&entry.package.metadata, MAX_JSON_BYTES),
                ("assets", Some(value)) if package::valid_relative_path(value) => {
                    let permit = blocking
                        .try_acquire_owned()
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    let directory = Arc::clone(&entry);
                    let value = value.to_owned();
                    let bytes = timeout_at(
                        deadline,
                        tokio::task::spawn_blocking(move || {
                            let (_operation, _blocking) = (operation, permit);
                            directory.package.asset(&value)
                        }),
                    )
                    .await
                    .map_err(|_| StatusCode::PRECONDITION_FAILED)?;
                    let bytes = bytes
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                        .map_err(|_| StatusCode::NOT_FOUND)?;
                    response("application/octet-stream", bytes)
                }
                ("operations", Some(value)) if valid_id(value) => {
                    let operation = entry
                        .package
                        .operations
                        .get(value)
                        .ok_or(StatusCode::NOT_FOUND)?;
                    json(&operation.access, MAX_JSON_BYTES)
                }
                _ => Err(StatusCode::NOT_FOUND),
            }?;
            entry.require_current(deadline)?;
            Ok(reply)
        })
        .await;
    }
    if parts.method != Method::POST {
        return Err(StatusCode::NOT_FOUND);
    }
    if matches!(path, "/v1/frames/mint" | "/v1/frames/open") {
        return frames::handle(&registry, path, &parts.headers, incoming).await;
    }
    if path == "/v1/catalog/target-check" {
        if !header_value(&parts.headers, header::CONTENT_TYPE.as_str()).is_some_and(json_media_type)
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        let bytes = read_body_limited(incoming, MAX_INSTALL_BYTES).await?;
        let environment: TargetEnvironment =
            serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
        if !environment.valid() {
            return Err(StatusCode::BAD_REQUEST);
        }
        let permit = blocking
            .try_acquire_owned()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let view = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            catalog.check_target(&environment)
        })
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .map_err(|error| {
            eprintln!("Application target check unavailable: {error}");
            StatusCode::SERVICE_UNAVAILABLE
        })?;
        if view.len() > MAX_TARGET_CHECK_RESPONSE_BYTES {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        return response("application/json", Bytes::from(view));
    }
    if matches!(path, "/v1/catalog/install" | "/v1/catalog/lifecycle") {
        if !header_value(&parts.headers, header::CONTENT_TYPE.as_str()).is_some_and(json_media_type)
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        let bytes = read_body_limited(incoming, MAX_CATALOG_REQUEST_BYTES).await?;
        let map_failure = |error| match error {
            catalog::Failure::Conflict => StatusCode::CONFLICT,
            catalog::Failure::ApprovalRequired => StatusCode::UNPROCESSABLE_ENTITY,
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        let mut reply = if path == "/v1/catalog/install" {
            let selection: catalog::Selection =
                serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
            if !selection.valid() {
                return Err(StatusCode::BAD_REQUEST);
            }
            let install = catalog.submit(selection).map_err(map_failure)?;
            json(&install, MAX_INSTALL_BYTES)?
        } else {
            let request: lifecycle::Request =
                serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
            if !request.valid() {
                return Err(StatusCode::BAD_REQUEST);
            }
            let operation = catalog.submit_lifecycle(request).map_err(map_failure)?;
            json(&operation, MAX_INSTALL_BYTES)?
        };
        *reply.status_mut() = StatusCode::ACCEPTED;
        return Ok(reply);
    }
    if let Some(target) = path.strip_prefix("/v1/providers/") {
        let (installation, provider) = target
            .split_once('/')
            .filter(|(installation, provider)| valid_id(installation) && valid_id(provider))
            .ok_or(StatusCode::NOT_FOUND)?;
        let idempotency = header_value(&parts.headers, "idempotency-key")
            .filter(|value| value.to_str().is_ok_and(valid_id))
            .ok_or(StatusCode::BAD_REQUEST)?;
        if !header_value(&parts.headers, header::CONTENT_TYPE.as_str()).is_some_and(json_media_type)
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        // A caller that decided on the grants of one generation names it, so a replacement
        // in between answers 412 instead of reaching the newer generation.
        let expected = match header_value(&parts.headers, "x-app-generation") {
            None if parts.headers.contains_key("x-app-generation") => {
                return Err(StatusCode::BAD_REQUEST);
            }
            None => None,
            Some(value) => Some(canonical_decimal(value).ok_or(StatusCode::BAD_REQUEST)?),
        };
        let body = read_body(incoming).await?;
        return registry
            .providers
            .invoke(installation, provider, expected, idempotency, body)
            .await;
    }
    let (installation_id, generation, "operations", Some(id)) = target(path)? else {
        return Err(StatusCode::NOT_FOUND);
    };
    if !valid_id(id) {
        return Err(StatusCode::NOT_FOUND);
    }
    if !header_value(&parts.headers, header::CONTENT_TYPE.as_str()).is_some_and(json_media_type) {
        return Err(StatusCode::BAD_REQUEST);
    }
    calls::invoke(&registry, installation_id, generation, id, incoming).await
}

fn selection<'a>(
    registry: &Registry,
    path: &'a str,
) -> Result<(Arc<Entry>, &'a str, Option<&'a str>), StatusCode> {
    let (id, generation, resource, value) = target(path)?;
    Ok((registry.entry(id, generation)?, resource, value))
}

fn target(path: &str) -> Result<(&str, u64, &str, Option<&str>), StatusCode> {
    let mut components = path
        .strip_prefix("/v1/apps/")
        .ok_or(StatusCode::NOT_FOUND)?
        .splitn(4, '/');
    let id = components
        .next()
        .filter(|id| valid_id(id))
        .ok_or(StatusCode::NOT_FOUND)?;
    let generation = components
        .next()
        .and_then(generation_number)
        .ok_or(StatusCode::NOT_FOUND)?;
    let resource = components.next().ok_or(StatusCode::NOT_FOUND)?;
    Ok((id, generation, resource, components.next()))
}

fn generation_number(value: &str) -> Option<u64> {
    if value.starts_with('0') || value.len() > 16 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value
        .parse()
        .ok()
        .filter(|n| (1..=MAX_GENERATION).contains(n))
}

async fn protected<T>(
    entry: &Entry,
    work: impl Future<Output = Result<T, StatusCode>>,
) -> Result<T, StatusCode> {
    tokio::select! {
        biased;
        _ = entry.cancelled.cancelled() => Err(StatusCode::PRECONDITION_FAILED),
        result = work => {
            if entry.cancelled.is_cancelled() {
                return Err(StatusCode::PRECONDITION_FAILED);
            }
            result
        }
    }
}

async fn list(registry: &Registry) -> Result<Response<Body>, StatusCode> {
    let _list = registry
        .lists
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let entries = registry.snapshot()?;
    let mut live = Vec::new();
    for batch in entries.chunks(MAX_LIST_PROBES) {
        let mut tasks = JoinSet::new();
        for entry in batch {
            let entry = Arc::clone(entry);
            tasks.spawn(async move {
                listing_lease(&entry)
                    .await
                    .ok()
                    .map(|deadline| (entry, deadline))
            });
        }
        while let Some(result) = tasks.join_next().await {
            if let Ok(Some(entry)) = result {
                live.push(entry);
            }
        }
    }
    // A slow broker in another batch can outlast an earlier confirmation. Give
    // expired confirmations one quick retry under a shared listing deadline.
    let _ = timeout(LIST_RECHECK_TIMEOUT, async {
        for batch in live.chunks_mut(MAX_LIST_PROBES) {
            let mut tasks = JoinSet::new();
            for (index, (entry, deadline)) in batch.iter().enumerate() {
                if Instant::now() >= *deadline && !entry.cancelled.is_cancelled() {
                    let entry = Arc::clone(entry);
                    tasks.spawn(async move { (index, listing_lease(&entry).await) });
                }
            }
            while let Some(result) = tasks.join_next().await {
                if let Ok((index, Ok(deadline))) = result {
                    batch[index].1 = deadline;
                }
            }
        }
    })
    .await;
    live.sort_unstable_by(|(first, _), (second, _)| {
        first
            .package
            .metadata
            .installation_id
            .cmp(&second.package.metadata.installation_id)
    });
    let metadata: Vec<_> = live
        .iter()
        .filter(|(entry, deadline)| entry.require_current(*deadline).is_ok())
        .map(|(entry, _)| &entry.package.metadata)
        .collect();
    json(&metadata, MAX_LIST_RESPONSE_BYTES)
}

async fn listing_lease(entry: &Entry) -> Result<Instant, StatusCode> {
    protected(entry, async {
        if let Some(deadline) = entry.cached_lease()? {
            return Ok(deadline);
        }
        let _operation = entry.operation_permit()?;
        entry.check_live().await
    })
    .await
}

impl Entry {
    fn retire(&self) {
        let mut cache = self
            .lease_cache
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        self.cancelled.cancel();
        *cache = None;
    }

    fn operation_permit(&self) -> Result<OwnedSemaphorePermit, StatusCode> {
        Arc::clone(&self.operations)
            .try_acquire_owned()
            .map_err(|_| StatusCode::TOO_MANY_REQUESTS)
    }

    fn require_current(&self, deadline: Instant) -> Result<(), StatusCode> {
        if self.cancelled.is_cancelled() || Instant::now() >= deadline {
            return Err(StatusCode::PRECONDITION_FAILED);
        }
        Ok(())
    }

    fn cached_lease(&self) -> Result<Option<Instant>, StatusCode> {
        let cache = self
            .lease_cache
            .lock()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        if self.cancelled.is_cancelled() {
            return Err(StatusCode::PRECONDITION_FAILED);
        }
        let now = Instant::now();
        match *cache {
            Some(CachedLease::Confirmed(deadline)) if now < deadline => Ok(Some(deadline)),
            Some(CachedLease::Failed { retry_at, status }) if now < retry_at => Err(status),
            _ => Ok(None),
        }
    }

    fn broker_request(&self) -> hyper::http::request::Builder {
        Request::builder()
            .header(header::HOST, "localhost")
            .header(header::CONNECTION, "close")
            .header("x-app-installation", &self.package.metadata.installation_id)
            .header(
                "x-app-generation",
                self.package.metadata.generation.to_string(),
            )
    }

    async fn check_live(&self) -> Result<Instant, StatusCode> {
        if let Some(deadline) = self.cached_lease()? {
            return Ok(deadline);
        }
        let _refresh = self.lease_refresh.lock().await;
        if let Some(deadline) = self.cached_lease()? {
            return Ok(deadline);
        }
        let result = self.probe_lease().await;
        let mut cache = self
            .lease_cache
            .lock()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        if self.cancelled.is_cancelled() {
            return Err(StatusCode::PRECONDITION_FAILED);
        }
        let now = Instant::now();
        let result = result.and_then(|deadline| {
            (now < deadline)
                .then_some(deadline)
                .ok_or(StatusCode::PRECONDITION_FAILED)
        });
        // Share failures as well as successes with callers queued behind this probe.
        *cache = Some(match result {
            Ok(deadline) => CachedLease::Confirmed(deadline),
            Err(status) => CachedLease::Failed {
                retry_at: now + LEASE_RETRY_DELAY,
                status,
            },
        });
        result
    }

    async fn probe_lease(&self) -> Result<Instant, StatusCode> {
        let request = self
            .broker_request()
            .uri(UI_LEASE)
            .body(Full::new(Bytes::new()))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let started = Instant::now();
        let (response, _) = timeout(
            Duration::from_secs(3),
            send_to_peer(&self.broker_socket, 0, request),
        )
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .map_err(socket_status)?;
        match response.status() {
            StatusCode::NO_CONTENT => {
                let millis = header_value(response.headers(), UI_LEASE_REMAINING_MS)
                    .and_then(canonical_decimal)
                    .filter(|millis| (1..=MAX_UI_LEASE_MS).contains(millis))
                    .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
                // Charge the entire request time against the broker's confirmed lease.
                Ok(started + Duration::from_millis(millis))
            }
            StatusCode::FORBIDDEN => Err(StatusCode::PRECONDITION_FAILED),
            _ => Err(StatusCode::SERVICE_UNAVAILABLE),
        }
    }

    async fn invoke(
        &self,
        id: &str,
        idempotency: &HeaderValue,
        body: Bytes,
        payload: &Value,
    ) -> Result<Value, StatusCode> {
        let operation = self
            .package
            .operations
            .get(id)
            .ok_or(StatusCode::NOT_FOUND)?;
        let _permit = self.operation_permit()?;
        if !operation.access.valid_resource(payload) || !operation.request.is_valid(payload) {
            return Err(StatusCode::BAD_REQUEST);
        }
        let request = self
            .broker_request()
            .method(Method::POST)
            .uri(format!("{APP_API_PREFIX}{id}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header("idempotency-key", idempotency)
            .body(Full::new(body))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let (reply, _connection) = send_to_peer(&self.broker_socket, 0, request)
            .await
            .map_err(socket_status)?;
        match reply.status() {
            StatusCode::FORBIDDEN => return Err(StatusCode::PRECONDITION_FAILED),
            StatusCode::CONFLICT => return Err(StatusCode::CONFLICT),
            StatusCode::GATEWAY_TIMEOUT => return Err(StatusCode::GATEWAY_TIMEOUT),
            StatusCode::OK => {}
            _ => return Err(StatusCode::BAD_GATEWAY),
        }
        if !header_value(reply.headers(), header::CONTENT_TYPE.as_str())
            .is_some_and(json_media_type)
        {
            return Err(StatusCode::BAD_GATEWAY);
        }
        let body = read_body(reply.into_body())
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        let payload = json_object(&body).ok_or(StatusCode::BAD_GATEWAY)?;
        if !operation.response.is_valid(&payload) {
            return Err(StatusCode::BAD_GATEWAY);
        }
        Ok(payload)
    }
}

fn socket_status(error: io::Error) -> StatusCode {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => {
            StatusCode::PRECONDITION_FAILED
        }
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

/// A decimal `u64` without a sign or leading zeros.
fn canonical_decimal(value: &HeaderValue) -> Option<u64> {
    let text = value.to_str().ok()?;
    let canonical = text == "0"
        || (!text.is_empty()
            && !text.starts_with('0')
            && text.bytes().all(|byte| byte.is_ascii_digit()));
    canonical.then(|| text.parse().ok()).flatten()
}

fn header_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a HeaderValue> {
    let mut values = headers.get_all(name).into_iter();
    values.next().filter(|_| values.next().is_none())
}

fn json_media_type(value: &HeaderValue) -> bool {
    value.to_str().is_ok_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|media_type| media_type.trim().eq_ignore_ascii_case("application/json"))
    })
}

fn json_object(body: &[u8]) -> Option<Value> {
    if !wire_json::valid(body) {
        return None;
    }
    let payload: Value = serde_json::from_slice(body).ok()?;
    (payload.is_object() && bounded_lists(&payload)).then_some(payload)
}

fn bounded_lists(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.len() <= 100 && items.iter().all(bounded_lists),
        Value::Object(fields) => fields.values().all(bounded_lists),
        _ => true,
    }
}

async fn read_body(incoming: Incoming) -> Result<Bytes, StatusCode> {
    read_body_limited(incoming, MAX_JSON_BYTES).await
}

async fn read_body_limited(incoming: Incoming, limit: usize) -> Result<Bytes, StatusCode> {
    Limited::new(incoming, limit)
        .collect()
        .await
        .map(|collected| collected.to_bytes())
        .map_err(|error| {
            if error.is::<http_body_util::LengthLimitError>() {
                StatusCode::PAYLOAD_TOO_LARGE
            } else {
                StatusCode::BAD_REQUEST
            }
        })
}

fn json(value: &impl Serialize, limit: usize) -> Result<Response<Body>, StatusCode> {
    let bytes = serde_json::to_vec(value).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if bytes.len() > limit {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    response("application/json", bytes)
}

fn response(
    content_type: &'static str,
    body: impl Into<Body>,
) -> Result<Response<Body>, StatusCode> {
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body.into())
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}

fn empty(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
