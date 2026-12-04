use super::*;
use std::{os::unix::fs::FileTypeExt, process::Output};

const SOCKET: &str = "/run/rentnerproxy/management/assets.sock";
const BACKUPS: &str = "/run/rentnerproxy/backups";
const VALKEY: &str = "/opt/rentnerproxy/valkey/bin/valkey-server";
const VALKEY_CLI: &str = "/opt/rentnerproxy/valkey/bin/valkey-cli";
const DOCUMENT: [&str; 3] = [
    "Sec-Fetch-Dest: iframe",
    "Sec-Fetch-Mode: navigate",
    "Sec-Fetch-Site: same-origin",
];
const SCRIPT: [&str; 3] = [
    "Sec-Fetch-Dest: script",
    "Sec-Fetch-Mode: cors",
    "Origin: null",
];

struct Reply {
    status: u16,
    head: String,
    body: Vec<u8>,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.head.lines().skip(1).find_map(|line| {
            let (field, value) = line.split_once(':')?;
            field.eq_ignore_ascii_case(name).then_some(value.trim())
        })
    }

    fn denies(&self, status: u16, code: &str) {
        let body: Value = serde_json::from_slice(&self.body).unwrap();
        assert_eq!(self.status, status, "{body}");
        assert_eq!(body["problem"]["code"], code);
        assert_eq!(self.header("x-frame-options"), Some("DENY"));
        assert_eq!(self.header("cache-control"), Some("private, no-store"));
        assert_eq!(self.header("access-control-allow-origin"), None);
    }
}

async fn request(ingress_peer: bool, path: &str, headers: &[&str]) -> Output {
    let mut command = if ingress_peer {
        let mut command = Process::new("gosu");
        command.args(["10004:10004", "curl"]);
        command
    } else {
        Process::new("curl")
    };
    command
        .args([
            "--disable",
            "--proto",
            "=http",
            "--http1.1",
            "--max-time",
            "4",
            "--silent",
            "--show-error",
            "--noproxy",
            "*",
            "--unix-socket",
            SOCKET,
            "--include",
        ])
        .args(headers.iter().flat_map(|header| ["--header", header]))
        .arg(format!("http://localhost{path}"))
        .kill_on_drop(true)
        .output()
        .await
        .unwrap()
}

async fn read(path: &str, headers: &[&str]) -> Reply {
    let output = request(true, path, headers).await;
    assert!(
        output.status.success(),
        "asset transport: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let boundary = output
        .stdout
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .unwrap();
    let head = String::from_utf8(output.stdout[..boundary].to_vec()).unwrap();
    let status = head
        .split_ascii_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    Reply {
        status,
        head,
        body: output.stdout[boundary + 4..].to_vec(),
    }
}

pub(super) async fn exercise(installation: &str, generation: u64, files: &Path) {
    timeout(Duration::from_secs(5), async {
        while !fs::symlink_metadata(SOCKET).is_ok_and(|entry| entry.file_type().is_socket()) {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    let frame = mint_greeting_source(installation, generation).await;
    let token = frame["assetToken"].as_str().unwrap();
    let document = frame["document"].as_str().unwrap();
    let document_path = format!("/__app-ui/{token}/{document}");
    let script_path = format!("/__app-ui/{token}/app.js");
    let cookie = format!("Cookie: unrelated=fixture; rentnerproxy_session={OWNER_COOKIE}");
    let document_headers = [DOCUMENT.as_slice(), &[cookie.as_str()]].concat();

    let wrong_peer = request(false, &document_path, &document_headers).await;
    assert!(!wrong_peer.status.success() && wrong_peer.stdout.is_empty());
    read(&document_path, &DOCUMENT)
        .await
        .denies(403, "scopeDenied");

    fs::create_dir_all(BACKUPS).unwrap();
    let admission = Path::new(BACKUPS).join("app-ui-admission.json");
    assert!(!admission.exists());
    read(&document_path, &document_headers)
        .await
        .denies(503, "unavailable");
    fs::write(&admission, b"true\n").unwrap();
    fs::set_permissions(&admission, fs::Permissions::from_mode(0o644)).unwrap();

    let reply = read(&document_path, &document_headers).await;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, fs::read(files.join(document)).unwrap());
    assert_eq!(
        reply.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        reply.header("cross-origin-resource-policy"),
        Some("same-origin")
    );
    assert_eq!(
        reply.header("cross-origin-opener-policy"),
        Some("same-origin")
    );
    assert_eq!(reply.header("access-control-allow-origin"), None);
    let policy = reply.header("content-security-policy").unwrap();
    assert!(policy.contains(&format!("script-src {UI_ORIGIN}/__app-ui/{token}/")));
    assert!(policy.contains("sandbox allow-scripts"));
    assert_eq!(reply.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(reply.header("referrer-policy"), Some("no-referrer"));

    let script = read(&script_path, &SCRIPT).await;
    assert_eq!(script.status, 200);
    assert_eq!(script.body, fs::read(files.join("app.js")).unwrap());
    assert_eq!(
        script.header("content-type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(
        script.header("cross-origin-resource-policy"),
        Some("cross-origin")
    );
    assert_eq!(script.header("access-control-allow-origin"), Some("null"));
    let css = read(
        &format!("/__app-ui/{token}/app.css"),
        &["Sec-Fetch-Dest: style", "Sec-Fetch-Mode: no-cors"],
    )
    .await;
    assert_eq!(css.status, 200);
    assert_eq!(css.header("content-type"), Some("text/css; charset=utf-8"));
    assert_eq!(css.body, fs::read(files.join("app.css")).unwrap());

    let wrong_cookie = format!("Cookie: rentnerproxy_session={}", "b".repeat(43));
    for cookies in [
        vec![wrong_cookie.as_str()],
        vec![cookie.as_str(), cookie.as_str()],
        vec!["Cookie: rentnerproxy_session=short"],
    ] {
        let headers = [DOCUMENT.as_slice(), &cookies].concat();
        read(&document_path, &headers)
            .await
            .denies(403, "scopeDenied");
    }
    read(
        &script_path,
        &[
            "Sec-Fetch-Dest: script",
            "Sec-Fetch-Mode: cors",
            "Origin: https://other.invalid",
        ],
    )
    .await
    .denies(403, "scopeDenied");
    read(&format!("/__app-ui/{token}/missing.js"), &SCRIPT)
        .await
        .denies(404, "notFound");
    read(&format!("{script_path}?version=1"), &SCRIPT)
        .await
        .denies(404, "notFound");
    let rpc = frame["frameToken"].as_str().unwrap();
    read(&format!("/__app-ui/{rpc}/{document}"), &document_headers)
        .await
        .denies(404, "notFound");

    for name in ["request.json", "active.json"] {
        let marker = Path::new(BACKUPS).join(name);
        assert!(!marker.exists());
        fs::write(&marker, b"{}").unwrap();
        read(&script_path, &SCRIPT).await.denies(503, "unavailable");
        fs::remove_file(marker).unwrap();
        assert_eq!(read(&script_path, &SCRIPT).await.status, 200);
    }
    let variables = [("session", OWNER_SESSION.into())];
    authority_sql(
        b"UPDATE rentnerproxy.sessions SET expires_at = now() WHERE id = :'session';",
        &variables,
    )
    .await;
    read(&document_path, &document_headers)
        .await
        .denies(403, "scopeDenied");
    read(&script_path, &SCRIPT)
        .await
        .denies(401, "unauthorized");
    authority_sql(b"UPDATE rentnerproxy.sessions SET expires_at = now() + interval '1 hour' WHERE id = :'session';", &variables).await;
    exercise_lease(token).await;
    fs::remove_file(admission).unwrap();
}

async fn valkey(arguments: &[&str]) -> Output {
    Process::new(VALKEY_CLI)
        .args(["-h", "127.0.0.1", "-p", "6379"])
        .args(arguments)
        .kill_on_drop(true)
        .output()
        .await
        .unwrap()
}

async fn exercise_lease(token: &str) {
    let (status, grant) = send_ui(
        "POST",
        "/v1/frames/open",
        Some(&json!({
            "token": token,
            "origin": UI_ORIGIN,
            "use": "asset",
        })),
    )
    .await;
    assert_eq!(status, 200, "{grant}");
    let id = grant["assetLease"]["id"].as_str().unwrap();
    let key = format!("rentnerproxy:app-ui:asset-lease:{id}");
    // Keep the genuine frame identity and expiry while advancing its bootstrap cutoff.
    // This leaves the real server, clock and production lease policy in use.
    let token = crate::app_manager::ui::tests::fixture_expired_bootstrap_asset_token(
        grant, UI_ORIGIN, &FRAME_KEY,
    );
    let path = format!("/__app-ui/{token}/app.js");
    read(&path, &SCRIPT).await.denies(404, "notFound");

    let mut server = Process::new(VALKEY)
        .args([
            "--bind",
            "127.0.0.1",
            "--port",
            "6379",
            "--save",
            "",
            "--appendonly",
            "no",
            "--dir",
            "/tmp",
        ])
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    timeout(Duration::from_secs(5), async {
        while valkey(&["PING"]).await.stdout != b"PONG\n" {
            assert!(server.try_wait().unwrap().is_none());
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    read(&path, &SCRIPT).await.denies(404, "notFound");
    assert_eq!(
        valkey(&["SET", &key, "0", "EX", "30"]).await.stdout,
        b"OK\n"
    );
    read(&path, &SCRIPT).await.denies(404, "notFound");
    assert_eq!(
        valkey(&["SET", &key, "1", "EX", "30"]).await.stdout,
        b"OK\n"
    );
    assert_eq!(read(&path, &SCRIPT).await.status, 200);
    assert_eq!(valkey(&["PEXPIRE", &key, "1"]).await.stdout, b"1\n");
    timeout(Duration::from_secs(2), async {
        while valkey(&["EXISTS", &key]).await.stdout == b"1\n" {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    read(&path, &SCRIPT).await.denies(404, "notFound");
    server.kill().await.unwrap();
}
