use std::{
    convert::Infallible,
    env, fs, io,
    net::Ipv4Addr,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt, chown},
    path::Path,
    sync::Arc,
    time::Duration,
};

use aws_lc_rs::digest::{SHA256, digest};
use axum::body::Body;
use hyper::{
    Method, Request, Response, StatusCode, Version,
    body::Incoming,
    header::{self, HeaderMap, HeaderValue},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpStream, UnixListener},
    sync::Semaphore,
    task::JoinSet,
    time::{Instant, timeout, timeout_at},
};

use crate::app_ipc::{
    filesystem::require_safe_parents,
    gateway::{HEADER_TIMEOUT, MAX_HEADER_BYTES, MAX_HEADERS, RPC_TIMEOUT},
};
use crate::management_ingress::ASSET_SOCKET;

use super::{
    Registry,
    authority::{Authority, AuthorizationError, Identity},
    frame_tokens::FrameUse,
    frames::now_ms,
    header_value,
    package::valid_relative_path,
    protected, response,
};

const INGRESS_UID: u32 = 10_004;
const PREFIX: &str = "/__app-ui/";
const MAX_CONNECTIONS: usize = 64;
const MAX_FILE_READS: usize = 16;
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(12);
const VALKEY_TIMEOUT: Duration = Duration::from_millis(500);
const SESSION_COOKIE: &str = "rentnerproxy_session";

#[cfg(test)]
#[path = "../../../tests/private/app_ui_assets.rs"]
mod tests;

pub(in crate::app_manager) async fn serve(registry: Registry) -> io::Result<()> {
    let origin: Arc<str> = public_origin()
        .ok_or_else(|| io::Error::other("Invalid app UI origin"))?
        .into();
    let listener = bind(Path::new(ASSET_SOCKET))?;
    let authority = registry.authority.clone();
    let blocking = Arc::new(Semaphore::new(MAX_FILE_READS));
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                let (stream, _) = accepted?;
                if !stream.peer_cred().is_ok_and(|peer| peer.uid() == INGRESS_UID) {
                    continue;
                }
                let registry = registry.clone();
                let origin = Arc::clone(&origin);
                let authority = authority.clone();
                let blocking = Arc::clone(&blocking);
                connections.spawn(async move {
                    let service = service_fn(|request| async {
                        let reply = timeout(RPC_TIMEOUT, handle(&registry, &authority, &origin, &blocking, request))
                            .await.unwrap_or(Err(StatusCode::SERVICE_UNAVAILABLE)).unwrap_or_else(failure);
                        Ok::<_, Infallible>(reply)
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

fn bind(path: &Path) -> io::Result<UnixListener> {
    require_safe_parents(path, 0)?;
    match fs::symlink_metadata(path) {
        Ok(file) if file.file_type().is_socket() && file.uid() == 0 => fs::remove_file(path)?,
        Ok(_) => return Err(io::Error::other("Unsafe app UI asset socket")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = UnixListener::bind(path)?;
    chown(path, Some(0), Some(INGRESS_UID))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o660))?;
    Ok(listener)
}

fn public_origin() -> Option<String> {
    let configured = env::var("PUBLIC_ORIGIN")
        .or_else(|_| env::var("RENTNERPROXY_PUBLIC_ORIGIN"))
        .ok()?;
    canonical_origin(&configured)
}

fn canonical_origin(configured: &str) -> Option<String> {
    let input = configured.trim();
    let url = reqwest::Url::parse(input).ok()?;
    if url.scheme() != "https"
        || input.contains('@')
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

fn maintenance_started() -> bool {
    maintenance_at(
        [
            Path::new("/run/rentnerproxy/backups/request.json"),
            Path::new("/run/rentnerproxy/backups/active.json"),
        ],
        Path::new("/run/rentnerproxy/backups/app-ui-admission.json"),
    )
}

fn maintenance_at(markers: [&Path; 2], admission: &Path) -> bool {
    let active = markers.into_iter().any(|path| !matches!(fs::symlink_metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound));
    active || !assets_admitted(admission).unwrap_or(false)
}

fn assets_admitted(path: &Path) -> io::Result<bool> {
    use std::io::Read;

    let mut file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file()
        || info.uid() != 0
        || info.nlink() != 1
        || info.mode() & 0o022 != 0
        || info.len() != 5
    {
        return Ok(false);
    }
    let mut value = [0; 5];
    file.read_exact(&mut value)?;
    Ok(&value == b"true\n")
}

fn asset_route<B>(request: &Request<B>) -> Result<(&str, &str), StatusCode> {
    if request.method() != Method::GET
        || request.version() != Version::HTTP_11
        || request.uri().authority().is_some()
        || request.uri().query().is_some()
    {
        return Err(StatusCode::NOT_FOUND);
    }
    request
        .uri()
        .path()
        .strip_prefix(PREFIX)
        .and_then(|path| path.split_once('/'))
        .filter(|(_, path)| valid_relative_path(path))
        .ok_or(StatusCode::NOT_FOUND)
}

async fn handle(
    registry: &Registry,
    authority: &Authority,
    origin: &str,
    blocking: &Arc<Semaphore>,
    request: Request<Incoming>,
) -> Result<Response<Body>, StatusCode> {
    let (token, path) = asset_route(&request)?;
    let keys = registry
        .frame_keys
        .as_deref()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let now = now_ms()?;
    let grant = keys
        .open(token, origin, FrameUse::Asset, now)
        .ok_or(StatusCode::NOT_FOUND)?;
    let lease = grant.asset_lease.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let document = path == grant.document;
    let mime = asset_type(request.headers(), path, document).ok_or(StatusCode::FORBIDDEN)?;
    let cookie = if document {
        Some(session_hash(request.headers()).ok_or(StatusCode::FORBIDDEN)?)
    } else {
        None
    };
    if maintenance_started() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    if lease.bootstrap_expires_at <= now && !lease_is_live(&lease.id).await {
        return Err(StatusCode::NOT_FOUND);
    }
    let principal = authority
        .authorize(
            Identity {
                app_id: &grant.app_id,
                installation_id: &grant.installation_id,
                generation: grant.generation,
                uid: grant.uid,
            },
            &grant.session_id,
            cookie.as_deref(),
        )
        .await
        .map_err(|error| authority_status(error, document))?;
    if document {
        authority
            .touch_session(&grant.session_id, &principal.user_id)
            .await;
    }
    let expires = grant.expires_at.min(
        principal
            .expires_at_ms
            .try_into()
            .map_err(|_| StatusCode::UNAUTHORIZED)?,
    );
    let remaining = expires
        .checked_sub(now_ms()?)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let deadline = Instant::now()
        .checked_add(Duration::from_millis(remaining))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let entry = registry.entry(&grant.installation_id, grant.generation)?;
    protected(&entry, async {
        if maintenance_started() {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let operation = entry.operation_permit()?;
        let permit = Arc::clone(blocking)
            .try_acquire_owned()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let package = Arc::clone(&entry);
        let file = path.to_owned();
        let bytes = timeout_at(
            deadline,
            tokio::task::spawn_blocking(move || {
                let (_operation, _blocking) = (operation, permit);
                package.package.asset(&file)
            }),
        )
        .await
        .map_err(|_| StatusCode::PRECONDITION_FAILED)?
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .map_err(|_| StatusCode::NOT_FOUND)?;
        entry.require_current(deadline)?;
        if maintenance_started() {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let mut reply = response(mime, bytes)?;
        asset_headers(reply.headers_mut(), origin, token, document)?;
        Ok(reply)
    })
    .await
}

fn authority_status(error: AuthorizationError, document: bool) -> StatusCode {
    match error {
        AuthorizationError::Invalid => StatusCode::BAD_REQUEST,
        AuthorizationError::Unauthorized if document => StatusCode::FORBIDDEN,
        AuthorizationError::Unauthorized => StatusCode::UNAUTHORIZED,
        AuthorizationError::Forbidden => StatusCode::FORBIDDEN,
        AuthorizationError::NotFound => StatusCode::NOT_FOUND,
        AuthorizationError::Preparing | AuthorizationError::Unavailable => {
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

fn session_hash(headers: &HeaderMap) -> Option<String> {
    let mut token: Option<&str> = None;
    for header in headers.get_all(header::COOKIE) {
        for value in header.to_str().ok()?.split(';') {
            if let Some((name, value)) = value.trim().split_once('=')
                && name == SESSION_COOKIE
            {
                if token.is_some()
                    || value.len() != 43
                    || !value
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                {
                    return None;
                }
                token = Some(value);
            }
        }
    }
    let mut hash = String::with_capacity(64);
    let digits = b"0123456789abcdef";
    for &byte in digest(&SHA256, token?.as_bytes()).as_ref() {
        hash.push(char::from(digits[usize::from(byte >> 4)]));
        hash.push(char::from(digits[usize::from(byte & 0x0f)]));
    }
    Some(hash)
}

async fn lease_is_live(id: &str) -> bool {
    timeout(VALKEY_TIMEOUT, async {
        let key = format!("rentnerproxy:app-ui:asset-lease:{id}");
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, 6379)).await?;
        stream
            .write_all(format!("*2\r\n$3\r\nGET\r\n${}\r\n{key}\r\n", key.len()).as_bytes())
            .await?;
        let mut prefix = [0; 4];
        stream.read_exact(&mut prefix).await?;
        if &prefix != b"$1\r\n" {
            return Ok(false);
        }
        let mut value = [0; 3];
        stream.read_exact(&mut value).await?;
        Ok::<_, io::Error>(&value == b"1\r\n")
    })
    .await
    .is_ok_and(|result| result.unwrap_or(false))
}

fn asset_type(headers: &HeaderMap, path: &str, document: bool) -> Option<&'static str> {
    let equal = |name, expected| header_value(headers, name).is_some_and(|value| value == expected);
    if document {
        return (equal("sec-fetch-dest", "iframe")
            && equal("sec-fetch-mode", "navigate")
            && equal("sec-fetch-site", "same-origin"))
        .then_some("text/html; charset=utf-8");
    }
    if (headers.contains_key(header::ORIGIN) && !equal("origin", "null"))
        || !(equal("sec-fetch-mode", "cors") || equal("sec-fetch-mode", "no-cors"))
    {
        return None;
    }
    let (_, extension) = path
        .rsplit_once('/')
        .map_or(path, |(_, file)| file)
        .rsplit_once('.')?;
    let (mime, dest) = match extension.to_ascii_lowercase().as_str() {
        "js" | "mjs" => ("text/javascript; charset=utf-8", "script"),
        "css" => ("text/css; charset=utf-8", "style"),
        "svg" => ("image/svg+xml", "image"),
        "png" => ("image/png", "image"),
        "jpg" | "jpeg" => ("image/jpeg", "image"),
        "webp" => ("image/webp", "image"),
        "avif" => ("image/avif", "image"),
        "gif" => ("image/gif", "image"),
        "ico" => ("image/x-icon", "image"),
        "woff" => ("font/woff", "font"),
        "woff2" => ("font/woff2", "font"),
        "ttf" => ("font/ttf", "font"),
        "otf" => ("font/otf", "font"),
        _ => return None,
    };
    equal("sec-fetch-dest", dest).then_some(mime)
}

fn private_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
}

fn asset_headers(
    headers: &mut HeaderMap,
    origin: &str,
    token: &str,
    document: bool,
) -> Result<(), StatusCode> {
    private_headers(headers);
    let source = format!("{origin}{PREFIX}{token}/");
    let policy = format!(
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors {origin}; script-src {source}; style-src {source}; img-src {source}; font-src {source}; sandbox allow-scripts"
    );
    headers.insert(
        "content-security-policy",
        HeaderValue::from_str(&policy).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?,
    );
    headers.insert(
        "strict-transport-security",
        HeaderValue::from_static("max-age=31536000"),
    );
    if document {
        headers.insert(
            "cross-origin-opener-policy",
            HeaderValue::from_static("same-origin"),
        );
        headers.insert(
            "cross-origin-resource-policy",
            HeaderValue::from_static("same-origin"),
        );
    } else {
        headers.insert(
            "cross-origin-resource-policy",
            HeaderValue::from_static("cross-origin"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("null"),
        );
    }
    Ok(())
}

fn failure(status: StatusCode) -> Response<Body> {
    let (status, code, title) = match status {
        StatusCode::UNAUTHORIZED => (
            401,
            "unauthorized",
            "App authority has expired or is invalid.",
        ),
        StatusCode::FORBIDDEN => (403, "scopeDenied", "App UI access is forbidden."),
        StatusCode::NOT_FOUND => (404, "notFound", "This app UI is unavailable."),
        StatusCode::PRECONDITION_FAILED => (
            409,
            "staleGeneration",
            "The app has changed. Reload its UI.",
        ),
        StatusCode::TOO_MANY_REQUESTS => {
            (429, "rateLimited", "The app has too many active requests.")
        }
        _ => (503, "unavailable", "App UI is unavailable."),
    };
    let body = serde_json::json!({"ok": false, "problem": {
        "type": format!("urn:rentnerproxy:problem:{code}"), "title": title, "status": status,
        "code": code, "requestId": "asset",
    }});
    let mut response = Response::new(Body::from(body.to_string()));
    *response.status_mut() = StatusCode::from_u16(status).expect("fixed HTTP status");
    let headers = response.headers_mut();
    private_headers(headers);
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; sandbox"),
    );
    headers.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    response
}
