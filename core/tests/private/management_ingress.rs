use std::{net::SocketAddr, os::unix::fs::MetadataExt};

use super::*;
use base64::prelude::{BASE64_STANDARD, Engine as _};
use http_body_util::BodyExt;
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
    sync::oneshot,
    task::JoinHandle,
};

struct Fixture {
    address: SocketAddr,
    web: UnixListener,
    assets: UnixListener,
    stop: CancellationToken,
    task: JoinHandle<io::Result<()>>,
    _directory: TempDir,
}

#[tokio::test(start_paused = true)]
async fn stalled_vectored_http_write_times_out_and_returns_its_slot() {
    let (stream, _peer) = tokio::io::duplex(1);
    let mut writer = HttpWriteIo::new(stream, Arc::default());
    writer.write_u8(1).await.unwrap();
    let slots = Arc::new(Semaphore::new(1));
    let permit = slots.clone().try_acquire_owned().unwrap();
    let waiting = tokio::spawn(async move {
        let _permit = permit;
        let buffers = [io::IoSlice::new(b"a"), io::IoSlice::new(b"b")];
        std::future::poll_fn(|cx| {
            let result = Pin::new(&mut writer).poll_write_vectored(cx, &buffers);
            // A successful TCP-style flush does not move outstanding body bytes.
            assert!(Pin::new(&mut writer).poll_flush(cx).is_ready());
            result
        })
        .await
    });
    assert_eq!(slots.available_permits(), 0);
    let result = timeout(HTTP_WRITE_IDLE_TIMEOUT + Duration::from_secs(1), waiting)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
    assert_eq!(slots.available_permits(), 1);
}

#[tokio::test(start_paused = true)]
async fn incomplete_upgrade_closes_http_at_its_handshake_deadline() {
    let (stream, _peer) = tokio::io::duplex(1);
    let handshake = Arc::<UpgradeHandshake>::default();
    let mut writer = HttpWriteIo::new(stream, Arc::clone(&handshake));
    writer.write_u8(1).await.unwrap();
    let deadline = Instant::now() + UPGRADE_TIMEOUT;
    assert!(
        handshake
            .finish(deadline, writer.write_u8(2))
            .await
            .is_none()
    );
    assert_eq!(Instant::now(), deadline);
    assert!(handshake.close_client.is_cancelled());
    assert!(!handshake.established.load(Ordering::Relaxed));
}

#[tokio::test(start_paused = true)]
async fn progressing_http_writes_can_outlast_multiple_idle_windows() {
    let (stream, mut peer) = tokio::io::duplex(1);
    let mut writer = HttpWriteIo::new(stream, Arc::default());
    let sending = tokio::spawn(async move { writer.write_all(b"progress").await });
    for expected in b"progress" {
        sleep(HTTP_WRITE_IDLE_TIMEOUT / 2).await;
        assert_eq!(peer.read_u8().await.unwrap(), *expected);
    }
    sending.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn idle_http_between_chunks_and_established_tunnel_writes_keep_their_lifecycle() {
    let (stream, mut peer) = tokio::io::duplex(1);
    let handshake = Arc::<UpgradeHandshake>::default();
    let mut writer = HttpWriteIo::new(stream, Arc::clone(&handshake));
    writer.write_u8(1).await.unwrap();
    assert_eq!(peer.read_u8().await.unwrap(), 1);
    sleep(HTTP_WRITE_IDLE_TIMEOUT * 2).await;
    writer.write_u8(2).await.unwrap();
    assert!(
        handshake
            .finish(
                Instant::now() + UPGRADE_TIMEOUT,
                std::future::ready(Ok::<_, io::Error>(()))
            )
            .await
            .is_some()
    );
    let sending = tokio::spawn(async move { writer.write_u8(3).await });
    sleep(HTTP_WRITE_IDLE_TIMEOUT * 2).await;
    assert!(!sending.is_finished());
    assert_eq!(peer.read_u8().await.unwrap(), 2);
    sending.await.unwrap().unwrap();
    assert_eq!(peer.read_u8().await.unwrap(), 3);
}

impl Fixture {
    async fn start() -> Self {
        Self::with_web_peer(|uid| uid).await
    }

    async fn with_web_peer(web_uid: impl FnOnce(u32) -> u32) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let web_path = directory.path().join("web.sock");
        let asset_path = directory.path().join("assets.sock");
        let web = UnixListener::bind(&web_path).unwrap();
        let assets = UnixListener::bind(&asset_path).unwrap();
        let uid = std::fs::metadata(&web_path).unwrap().uid();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let stop = CancellationToken::new();
        let task = tokio::spawn(serve(
            listener,
            Backends {
                web: Endpoint {
                    path: web_path,
                    uid: web_uid(uid),
                },
                assets: Endpoint {
                    path: asset_path,
                    uid,
                },
            },
            stop.clone().cancelled_owned(),
        ));
        Self {
            address,
            web,
            assets,
            stop,
            task,
            _directory: directory,
        }
    }

    async fn shutdown(self) {
        self.stop.cancel();
        timeout(Duration::from_secs(2), self.task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

async fn read_head(reader: &mut (impl AsyncBufRead + Unpin)) -> String {
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert!(reader.read_line(&mut head).await.unwrap() > 0);
    }
    head
}

async fn request(address: SocketAddr, bytes: &str) -> String {
    let mut tcp = TcpStream::connect(address).await.unwrap();
    tcp.write_all(bytes.as_bytes()).await.unwrap();
    let mut response = String::new();
    timeout(Duration::from_secs(3), tcp.read_to_string(&mut response))
        .await
        .unwrap()
        .unwrap();
    response
}

async fn reply(listener: &UnixListener, response: &str) -> String {
    let (stream, _) = timeout(Duration::from_secs(3), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut reader = BufReader::new(stream);
    let head = read_head(&mut reader).await;
    reader
        .get_mut()
        .write_all(response.as_bytes())
        .await
        .unwrap();
    head
}

#[tokio::test]
async fn keeps_health_and_exact_call_on_web_and_preserves_end_to_end_headers() {
    let fixture = Fixture::start().await;
    for (method, path) in [("GET", "/health/ready"), ("POST", "/__app-ui/call")] {
        let wire = format!(
            "{method} {path} HTTP/1.1\r\nHost: management.example:3000\r\nConnection: close, x-local\r\nx-local: fixture\r\nx-rentnerproxy-management-peer: ignored\r\nx-forwarded-for: 192.0.2.1, 2001:db8::1\r\nx-forwarded-proto: https\r\n\r\n"
        );
        let (response, head) = tokio::join!(
            request(fixture.address, &wire),
            reply(
                &fixture.web,
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\nok"
            ),
        );
        let head = head.to_ascii_lowercase();
        assert!(head.starts_with(&format!(
            "{} {path} http/1.1\r\n",
            method.to_ascii_lowercase()
        )));
        assert!(head.contains("\r\nhost: management.example:3000\r\n"));
        assert!(head.contains("\r\nx-forwarded-for: 192.0.2.1, 2001:db8::1\r\n"));
        assert!(head.contains("\r\nx-forwarded-proto: https\r\n"));
        assert!(head.contains("\r\nx-rentnerproxy-management-peer: 127.0.0.1\r\n"));
        assert!(!head.contains("ignored") && !head.contains("x-local"));
        assert_eq!(
            response.to_ascii_lowercase().matches("set-cookie:").count(),
            2
        );
        assert!(response.ends_with("ok"));
    }
    fixture.shutdown().await;
}

#[tokio::test]
async fn assets_have_their_own_listener_and_private_unavailability() {
    let fixture = Fixture::start().await;
    let wire = "GET /__app-ui/frame/icons/test.svg?style=1 HTTP/1.1\r\nHost: management.example\r\nConnection: close\r\nOrigin: null\r\nSec-Fetch-Dest: image\r\nx-rentnerproxy-management-peer: ignored\r\n\r\n";
    let (response, head) = tokio::join!(
        request(fixture.address, wire),
        reply(
            &fixture.assets,
            "HTTP/1.1 404 Not Found\r\nCache-Control: private, no-store\r\nContent-Length: 0\r\n\r\n"
        ),
    );
    assert!(head.starts_with("GET /__app-ui/frame/icons/test.svg?style=1 HTTP/1.1"));
    let head = head.to_ascii_lowercase();
    assert!(head.contains("origin: null") && head.contains("sec-fetch-dest: image"));
    assert!(!head.contains(MANAGEMENT_PEER));
    assert!(response.starts_with("HTTP/1.1 404"));
    std::fs::remove_file(fixture.assets.local_addr().unwrap().as_pathname().unwrap()).unwrap();
    let answer = request(fixture.address, wire).await.to_ascii_lowercase();
    assert!(answer.starts_with("http/1.1 503"));
    assert!(answer.contains("cache-control: private, no-store"));
    assert!(answer.contains("cross-origin-resource-policy: same-origin"));
    assert!(!answer.contains("frame/icons"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn downloads_stream_before_the_backend_has_finished() {
    let fixture = Fixture::start().await;
    let (next_chunk, wait) = oneshot::channel();
    let backend = async {
        let (stream, _) = fixture.web.accept().await.unwrap();
        let mut reader = BufReader::new(stream);
        read_head(&mut reader).await;
        let stream = reader.get_mut();
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\none\r\n")
            .await
            .unwrap();
        wait.await.unwrap();
        stream.write_all(b"3\r\ntwo\r\n0\r\n\r\n").await.unwrap();
    };
    let browser = async {
        let stream = TcpStream::connect(fixture.address).await.unwrap();
        let (mut sender, connection) = client::handshake(TokioIo::new(stream)).await.unwrap();
        let driver = tokio::spawn(connection);
        let response = sender
            .send_request(
                Request::get("/api/admin/backups/fixture/download")
                    .header("host", "management.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let mut body = response.into_body();
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(&first[..], b"one");
        fixture.stop.cancel();
        next_chunk.send(()).unwrap();
        assert_eq!(&body.collect().await.unwrap().to_bytes()[..], b"two");
        drop(sender);
        driver.await.unwrap().unwrap();
    };
    timeout(Duration::from_secs(3), async {
        tokio::join!(backend, browser)
    })
    .await
    .unwrap();
    fixture.shutdown().await;
}

#[tokio::test]
async fn ordinary_routes_cannot_negotiate_a_live_socket() {
    let fixture = Fixture::start().await;
    let wire = "GET /api/live/status HTTP/1.1\r\nHost: management.example\r\nConnection: close, upgrade\r\nUpgrade: websocket\r\n\r\n";
    let (response, head) = tokio::join!(
        request(fixture.address, wire),
        reply(&fixture.web, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
    );
    assert!(!head.to_ascii_lowercase().contains("upgrade"));
    assert!(response.starts_with("HTTP/1.1 200"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn dropping_a_download_closes_the_backend_stream() {
    let fixture = Fixture::start().await;
    let backend = async {
        let (stream, _) = fixture.web.accept().await.unwrap();
        let mut reader = BufReader::new(stream);
        read_head(&mut reader).await;
        reader
            .get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n012")
            .await
            .unwrap();
        assert_eq!(reader.read(&mut [0; 1]).await.unwrap(), 0);
    };
    let browser = async {
        let mut reader = BufReader::new(TcpStream::connect(fixture.address).await.unwrap());
        reader
            .get_mut()
            .write_all(b"GET /backup HTTP/1.1\r\nHost: management.example\r\n\r\n")
            .await
            .unwrap();
        read_head(&mut reader).await;
        let mut bytes = [0; 3];
        reader.read_exact(&mut bytes).await.unwrap();
        assert_eq!(&bytes, b"012");
    };
    timeout(Duration::from_secs(3), async {
        tokio::join!(backend, browser)
    })
    .await
    .unwrap();
    fixture.shutdown().await;
}

#[tokio::test]
async fn web_credentials_are_checked_before_sending_request_metadata() {
    let fixture = Fixture::with_web_peer(|uid| uid.wrapping_add(1)).await;
    let backend = async {
        let (mut stream, _) = fixture.web.accept().await.unwrap();
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).await.unwrap();
        assert!(bytes.is_empty());
    };
    let browser = request(
        fixture.address,
        "GET /health/live HTTP/1.1\r\nHost: management.example\r\nConnection: close\r\n\r\n",
    );
    let ((), response) = timeout(Duration::from_secs(3), async {
        tokio::join!(backend, browser)
    })
    .await
    .unwrap();
    assert!(response.starts_with("HTTP/1.1 503"));
    fixture.shutdown().await;
}

#[tokio::test]
async fn request_target_and_host_errors_are_private_before_connecting() {
    let fixture = Fixture::start().await;
    for (target, fields) in [
        (
            "http://management.example/health/ready",
            "Host: management.example\r\n",
        ),
        ("/health/ready", ""),
        ("/health/ready", "Host:\r\n"),
        (
            "/health/ready",
            "Host: management.example\r\nHost: management.example\r\n",
        ),
        ("/health/ready", "Host: management.example:beta\r\n"),
    ] {
        let wire = format!("GET {target} HTTP/1.1\r\n{fields}Connection: close\r\n\r\n");
        let response = request(fixture.address, &wire).await.to_ascii_lowercase();
        assert!(response.starts_with("http/1.1 400"));
        assert!(response.contains("cache-control: private, no-store"));
        assert!(response.contains("cross-origin-resource-policy: same-origin"));
        assert_eq!(response.split_once("\r\n\r\n").unwrap().1, "");
    }

    let wire =
        "GET /health/ready HTTP/1.1\r\nHost: [2001:db8::1]:9443\r\nConnection: close\r\n\r\n";
    let (response, head) = tokio::join!(
        request(fixture.address, wire),
        reply(&fixture.web, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
    );
    assert!(response.starts_with("HTTP/1.1 200"));
    assert!(
        head.to_ascii_lowercase()
            .contains("host: [2001:db8::1]:9443")
    );
    fixture.shutdown().await;
}

#[tokio::test]
async fn live_websocket_relays_negotiated_protocol_and_buffered_frames_both_ways() {
    let fixture = Fixture::start().await;
    let backend = async {
        let (stream, _) = fixture.web.accept().await.unwrap();
        let mut reader = BufReader::new(stream);
        let head = read_head(&mut reader).await.to_ascii_lowercase();
        assert!(head.starts_with("get /api/live http/1.1"));
        assert!(head.contains("sec-websocket-protocol: fixture"));
        assert!(head.contains("origin: https://management.example"));
        reader.get_mut().write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: upgrade\r\nSec-WebSocket-Protocol: fixture\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n\x89\x00").await.unwrap();
        let mut pong = [0; 6];
        reader.read_exact(&mut pong).await.unwrap();
        assert_eq!(pong, [0x8a, 0x80, 1, 2, 3, 4]);
    };
    let browser = async {
        let stream = TcpStream::connect(fixture.address).await.unwrap();
        let mut reader = BufReader::new(stream);
        let nonce = BASE64_STANDARD.encode(b"the sample nonce");
        let request = format!(
            "GET /api/live HTTP/1.1\r\n\
             Host: management.example\r\n\
             Origin: https://management.example\r\n\
             Connection: upgrade\r\n\
             Upgrade: websocket\r\n\
             Sec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Key: {nonce}\r\n\
             Sec-WebSocket-Protocol: fixture\r\n\r\n"
        );
        reader
            .get_mut()
            .write_all(request.as_bytes())
            .await
            .unwrap();
        let head = read_head(&mut reader).await.to_ascii_lowercase();
        assert!(head.starts_with("http/1.1 101"));
        assert!(head.contains("sec-websocket-protocol: fixture"));
        let mut ping = [0; 2];
        reader.read_exact(&mut ping).await.unwrap();
        assert_eq!(ping, [0x89, 0]);
        reader
            .get_mut()
            .write_all(&[0x8a, 0x80, 1, 2, 3, 4])
            .await
            .unwrap();
    };
    timeout(Duration::from_secs(3), async {
        tokio::join!(backend, browser)
    })
    .await
    .unwrap();
    fixture.shutdown().await;
}
