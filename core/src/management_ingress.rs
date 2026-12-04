use std::{
    convert::Infallible,
    future::Future,
    io,
    net::IpAddr,
    path::PathBuf,
    pin::Pin,
    process::ExitCode,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};

use axum::body::Body;
use hyper::{
    Method, Request, Response, StatusCode, Version,
    body::Incoming,
    client::conn::http1 as client,
    header::{self, HeaderMap, HeaderName, HeaderValue},
    server::conn::http1 as server,
    service::service_fn,
    upgrade,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf, copy_bidirectional},
    net::{TcpListener, TcpStream, UnixStream},
    sync::{OwnedSemaphorePermit, Semaphore},
    time::{Instant, Sleep, sleep, timeout, timeout_at},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::shutdown::{SHUTDOWN_TIMEOUT, wait_for_shutdown};

const MANAGEMENT_PEER: &str = "x-rentnerproxy-management-peer";
pub(crate) const ASSET_SOCKET: &str = "/run/rentnerproxy/management/assets.sock";
const MAX_CONNECTIONS: usize = 512;
const MAX_ASSET_REQUESTS: usize = 64;
const MAX_HEADERS: usize = 128;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const HTTP_WRITE_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(10);
// Allow the asset service's 10s budget to produce its private HTTP problem response.
const ASSET_RESPONSE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Default)]
struct UpgradeHandshake {
    established: AtomicBool,
    close_client: CancellationToken,
}

impl UpgradeHandshake {
    async fn finish<T, E>(
        &self,
        deadline: Instant,
        upgrading: impl Future<Output = Result<T, E>>,
    ) -> Option<T> {
        match timeout_at(deadline, upgrading).await {
            Ok(Ok(streams)) => {
                self.established.store(true, Ordering::Relaxed);
                Some(streams)
            }
            _ => {
                // A partially written 101 is still owned by Hyper. Drop that HTTP connection
                // as well as the pending relay so it cannot retain the admission permit.
                self.close_client.cancel();
                None
            }
        }
    }
}

/// Bound a blocked HTTP write. No timer runs between chunks while the backend prepares data.
/// A successful upgrade transfers the same buffered socket to the WebSocket relay.
struct HttpWriteIo<T> {
    stream: T,
    handshake: Arc<UpgradeHandshake>,
    write_timer: Option<Pin<Box<Sleep>>>,
    flush_timer: Option<Pin<Box<Sleep>>>,
}

impl<T> HttpWriteIo<T> {
    fn new(stream: T, handshake: Arc<UpgradeHandshake>) -> Self {
        Self {
            stream,
            handshake,
            write_timer: None,
            flush_timer: None,
        }
    }

    fn bound_write(
        &mut self,
        cx: &mut Context<'_>,
        result: Poll<io::Result<usize>>,
    ) -> Poll<io::Result<usize>> {
        if matches!(result, Poll::Ready(Ok(0))) {
            return result;
        }
        if matches!(result, Poll::Ready(Ok(_))) {
            self.flush_timer = None;
        }
        bound_pending(cx, result, &mut self.write_timer, &self.handshake)
    }
}

fn bound_pending<T>(
    cx: &mut Context<'_>,
    result: Poll<io::Result<T>>,
    timer: &mut Option<Pin<Box<Sleep>>>,
    handshake: &UpgradeHandshake,
) -> Poll<io::Result<T>> {
    if result.is_ready() || handshake.established.load(Ordering::Relaxed) {
        *timer = None;
        return result;
    }
    let deadline = timer.get_or_insert_with(|| Box::pin(sleep(HTTP_WRITE_IDLE_TIMEOUT)));
    if deadline.as_mut().poll(cx).is_ready() {
        Poll::Ready(Err(io::ErrorKind::TimedOut.into()))
    } else {
        Poll::Pending
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for HttpWriteIo<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for HttpWriteIo<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let result = Pin::new(&mut self.stream).poll_write(cx, buf);
        self.bound_write(cx, result)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let result = Pin::new(&mut self.stream).poll_write_vectored(cx, bufs);
        self.bound_write(cx, result)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let result = Pin::new(&mut this.stream).poll_flush(cx);
        bound_pending(cx, result, &mut this.flush_timer, &this.handshake)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let result = Pin::new(&mut this.stream).poll_shutdown(cx);
        bound_pending(cx, result, &mut this.flush_timer, &this.handshake)
    }
}

struct Endpoint {
    path: PathBuf,
    uid: u32,
}

struct Backends {
    web: Endpoint,
    assets: Endpoint,
}

#[derive(Clone)]
struct Ingress {
    backends: Arc<Backends>,
    asset_slots: Arc<Semaphore>,
    tasks: TaskTracker,
    force_stop: CancellationToken,
}

/// Serve the management port independently of the optional app manager.
pub async fn run_management_ingress() -> ExitCode {
    let backends = Backends {
        web: Endpoint {
            path: "/run/rentnerproxy/management/web.sock".into(),
            uid: 10_002,
        },
        assets: Endpoint {
            path: ASSET_SOCKET.into(),
            uid: 0,
        },
    };
    let result = async {
        let listener = TcpListener::bind("0.0.0.0:3000").await?;
        serve(listener, backends, wait_for_shutdown()).await
    }
    .await;
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Management ingress stopped: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn serve(
    listener: TcpListener,
    backends: Backends,
    stop: impl Future<Output = ()>,
) -> io::Result<()> {
    let ingress = Ingress {
        backends: Arc::new(backends),
        asset_slots: Arc::new(Semaphore::new(MAX_ASSET_REQUESTS)),
        tasks: TaskTracker::new(),
        force_stop: CancellationToken::new(),
    };
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let draining = CancellationToken::new();
    tokio::pin!(stop);
    let result = loop {
        let accepted = tokio::select! {
            biased;
            () = &mut stop => break Ok(()),
            accepted = listener.accept() => accepted,
        };
        let (stream, peer) = match accepted {
            Ok(connection) => connection,
            Err(error) if error.kind() == io::ErrorKind::ConnectionAborted => continue,
            Err(error) => break Err(error),
        };
        if let Ok(permit) = Arc::clone(&slots).try_acquire_owned() {
            ingress.tasks.spawn(serve_client(
                stream,
                peer.ip(),
                Arc::new(permit),
                ingress.clone(),
                draining.clone(),
            ));
        }
    };
    drop(listener);
    draining.cancel();
    ingress.tasks.close();
    if timeout(SHUTDOWN_TIMEOUT, ingress.tasks.wait())
        .await
        .is_err()
    {
        ingress.force_stop.cancel();
        ingress.tasks.wait().await;
    }
    result
}

async fn serve_client(
    stream: TcpStream,
    peer: IpAddr,
    permit: Arc<OwnedSemaphorePermit>,
    ingress: Ingress,
    draining: CancellationToken,
) {
    let force_stop = ingress.force_stop.child_token();
    let handshake = Arc::new(UpgradeHandshake {
        close_client: force_stop.clone(),
        ..Default::default()
    });
    let stream = HttpWriteIo::new(stream, Arc::clone(&handshake));
    let service = service_fn(move |request| {
        let ingress = ingress.clone();
        let permit = Arc::clone(&permit);
        let handshake = Arc::clone(&handshake);
        async move {
            Ok::<_, Infallible>(
                forward(request, peer, permit, ingress, handshake)
                    .await
                    .unwrap_or_else(failure),
            )
        }
    });
    let connection = server::Builder::new()
        .max_headers(MAX_HEADERS)
        .max_buf_size(MAX_HEADER_BYTES)
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades();
    tokio::pin!(connection);
    tokio::select! {
        _ = &mut connection => return,
        () = force_stop.cancelled() => return,
        () = draining.cancelled() => connection.as_mut().graceful_shutdown(),
    }
    tokio::select! {
        _ = connection => {},
        () = force_stop.cancelled() => {},
    }
}

fn failure(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    for (name, value) in [
        ("cache-control", "private, no-store"),
        ("cross-origin-opener-policy", "same-origin"),
        ("cross-origin-resource-policy", "same-origin"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}

/// Remove connection options on each hop. A websocket handshake gets fresh, verified
/// Upgrade/Connection fields; end-to-end fields such as Set-Cookie retain their multiplicity.
fn strip_hop_headers(headers: &mut HeaderMap) -> Result<bool, ()> {
    let websocket = headers.get_all(header::UPGRADE).iter().count() == 1
        && headers
            .get(header::UPGRADE)
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"));
    let mut nominated = Vec::new();
    for line in headers.get_all(header::CONNECTION) {
        for token in line.as_bytes().split(|byte| *byte == b',') {
            let token = token.trim_ascii();
            if !token.is_empty() {
                let name = HeaderName::from_bytes(token).map_err(|_| ())?;
                let field = name.as_str();
                if matches!(
                    field,
                    "host"
                        | "content-length"
                        | "cookie"
                        | "set-cookie"
                        | "authorization"
                        | "origin"
                        | "forwarded"
                ) || field.starts_with("x-forwarded-")
                    || field.starts_with("sec-fetch-")
                    || field.starts_with("sec-websocket-")
                {
                    return Err(());
                }
                nominated.push(name);
            }
        }
    }
    let upgrade = websocket && nominated.contains(&header::UPGRADE);
    for name in nominated {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        MANAGEMENT_PEER,
    ] {
        headers.remove(name);
    }
    Ok(upgrade)
}

fn set_websocket(headers: &mut HeaderMap) {
    headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
}

// Bun constructs request.url from Host on the Unix socket. Require a single authority that
// its WHATWG URL parser can use, and forward the original field (including an explicit port).
fn valid_host(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(header::HOST).iter();
    let Some(value) = values.next().and_then(|header| header.to_str().ok()) else {
        return false;
    };
    if values.next().is_some()
        || value.is_empty()
        || value.ends_with(':')
        || value.bytes().any(|byte| {
            byte.is_ascii_whitespace() || matches!(byte, b'/' | b'\\' | b'?' | b'#' | b'@' | b',')
        })
    {
        return false;
    }
    reqwest::Url::parse(&format!("http://{value}")).is_ok_and(|url| url.has_host())
}

async fn forward(
    mut request: Request<Incoming>,
    peer: IpAddr,
    permit: Arc<OwnedSemaphorePermit>,
    ingress: Ingress,
    handshake: Arc<UpgradeHandshake>,
) -> Result<Response<Body>, StatusCode> {
    let uri = request.uri();
    if uri.scheme().is_some()
        || uri.authority().is_some()
        || !uri.path().starts_with('/')
        || request.method() == Method::CONNECT
        || !valid_host(request.headers())
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let asset = uri.path().starts_with("/__app-ui/") && uri.path() != "/__app-ui/call";
    let live = uri.path() == "/api/live"
        && request.method() == Method::GET
        && request.version() == Version::HTTP_11;
    let upgrade_requested =
        strip_hop_headers(request.headers_mut()).map_err(|()| StatusCode::BAD_REQUEST)?;
    let downstream = if live && upgrade_requested {
        set_websocket(request.headers_mut());
        Some((upgrade::on(&mut request), Instant::now() + UPGRADE_TIMEOUT))
    } else {
        None
    };

    let (endpoint, asset_slot) = if asset {
        let slot = Arc::clone(&ingress.asset_slots)
            .try_acquire_owned()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        (&ingress.backends.assets, Some(slot))
    } else {
        request.headers_mut().insert(
            MANAGEMENT_PEER,
            HeaderValue::from_str(&peer.to_string()).expect("literal IP"),
        );
        (&ingress.backends.web, None)
    };
    let (mut sender, connection) = timeout(CONNECT_TIMEOUT, async {
        let stream = UnixStream::connect(&endpoint.path).await?;
        if stream.peer_cred()?.uid() != endpoint.uid {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        client::Builder::new()
            .max_headers(MAX_HEADERS)
            .max_buf_size(MAX_HEADER_BYTES)
            .handshake(TokioIo::new(stream))
            .await
            .map_err(io::Error::other)
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let stop = ingress.force_stop.child_token();
    let pending = stop.clone().drop_guard();
    ingress.tasks.spawn(async move {
        let _slot = asset_slot;
        tokio::select! {
            _ = connection.with_upgrades() => {},
            () = stop.cancelled() => {},
        }
    });
    let sending = sender.send_request(request);
    let head_deadline = if asset {
        Some(Instant::now() + ASSET_RESPONSE_TIMEOUT)
    } else {
        downstream.as_ref().map(|(_, deadline)| *deadline)
    };
    let mut response = if let Some(deadline) = head_deadline {
        timeout_at(deadline, sending)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    } else {
        sending.await
    }
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let upgraded =
        strip_hop_headers(response.headers_mut()).map_err(|()| StatusCode::BAD_GATEWAY)?;
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let (downstream, deadline) = downstream
            .filter(|_| upgraded)
            .ok_or(StatusCode::BAD_GATEWAY)?;
        set_websocket(response.headers_mut());
        let upstream = upgrade::on(&mut response);
        // A tunnel outlives the HTTP handler and retains its connection slot until both sides close.
        ingress.tasks.spawn(async move {
            let _slot = permit;
            let relay = async {
                let (client, backend) = handshake
                    .finish(deadline, async { tokio::try_join!(downstream, upstream) })
                    .await?;
                copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(backend))
                    .await
                    .ok()
            };
            tokio::select! {
                _ = relay => {},
                () = ingress.force_stop.cancelled() => {},
            }
        });
    }
    pending.disarm();
    Ok(response.map(Body::new))
}

#[cfg(test)]
#[path = "../tests/private/management_ingress.rs"]
mod tests;
