use super::*;
use http_body_util::BodyExt;

#[test]
fn maintenance_requires_an_explicit_trusted_admission_without_pending_backup_markers() {
    let tmp = tempfile::tempdir().unwrap();
    let admission = tmp.path().join("app-ui-admission.json");
    let request = tmp.path().join("request.json");
    let active = tmp.path().join("active.json");
    let closed = || maintenance_at([request.as_path(), active.as_path()], &admission);
    assert!(closed());
    for contents in [b"false".as_slice(), b"true", b"true\n\n"] {
        fs::write(&admission, contents).unwrap();
        assert!(closed());
    }
    fs::write(&admission, b"true\n").unwrap();
    fs::set_permissions(&admission, fs::Permissions::from_mode(0o640)).unwrap();
    let owner_is_root = fs::metadata(&admission).unwrap().uid() == 0;
    assert_eq!(closed(), !owner_is_root);
    for marker in [&request, &active] {
        fs::write(marker, b"{}").unwrap();
        assert!(closed());
        fs::remove_file(marker).unwrap();
    }
    fs::set_permissions(&admission, fs::Permissions::from_mode(0o660)).unwrap();
    assert!(closed());
    fs::set_permissions(&admission, fs::Permissions::from_mode(0o640)).unwrap();
    let second_name = tmp.path().join("second-name");
    fs::hard_link(&admission, &second_name).unwrap();
    assert!(closed());
    fs::remove_file(second_name).unwrap();
    assert_eq!(closed(), !owner_is_root);
    fs::remove_file(&admission).unwrap();
    fs::create_dir(&admission).unwrap();
    assert!(closed());
}

#[tokio::test]
async fn asset_socket_rebinds_only_a_root_owned_socket_with_ingress_group_access() {
    assert_eq!(ASSET_SOCKET, "/run/rentnerproxy/management/assets.sock");
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    // The production parent check requires a root-owned path. This private temporary
    // directory never contains or connects to an appliance service.
    let root = tempfile::Builder::new()
        .prefix("asset-socket-test-")
        .tempdir_in("/run")
        .unwrap();
    let socket = root.path().join("assets.sock");
    fs::write(&socket, b"fixture").unwrap();
    assert!(bind(&socket).is_err());
    assert_eq!(fs::read(&socket).unwrap(), b"fixture");
    fs::remove_file(&socket).unwrap();
    for _ in 0..2 {
        let listener = bind(&socket).unwrap();
        let info = fs::symlink_metadata(&socket).unwrap();
        assert!(info.file_type().is_socket());
        assert_eq!(
            (info.uid(), info.gid(), info.mode() & 0o7777),
            (0, INGRESS_UID, 0o660)
        );
        let (client, accepted) =
            tokio::join!(tokio::net::UnixStream::connect(&socket), listener.accept());
        client.unwrap();
        accepted.unwrap();
    }
}

#[test]
fn subresource_types_match_browser_destinations_in_both_fetch_modes() {
    let files = [
        ("main.js", "script", "text/javascript; charset=utf-8"),
        ("main.mjs", "script", "text/javascript; charset=utf-8"),
        ("theme.css", "style", "text/css; charset=utf-8"),
        ("logo.svg", "image", "image/svg+xml"),
        ("logo.png", "image", "image/png"),
        ("logo.jpg", "image", "image/jpeg"),
        ("logo.jpeg", "image", "image/jpeg"),
        ("logo.webp", "image", "image/webp"),
        ("logo.avif", "image", "image/avif"),
        ("logo.gif", "image", "image/gif"),
        ("favicon.ico", "image", "image/x-icon"),
        ("sans.woff", "font", "font/woff"),
        ("sans.woff2", "font", "font/woff2"),
        ("sans.ttf", "font", "font/ttf"),
        ("sans.otf", "font", "font/otf"),
    ];
    for (mode, origin) in [("cors", Some("null")), ("no-cors", None)] {
        let mut headers = HeaderMap::new();
        headers.insert("sec-fetch-mode", HeaderValue::from_static(mode));
        if let Some(origin) = origin {
            headers.insert(header::ORIGIN, HeaderValue::from_static(origin));
        }
        for (path, dest, mime) in files {
            headers.insert("sec-fetch-dest", HeaderValue::from_static(dest));
            assert_eq!(
                asset_type(&headers, path, false),
                Some(mime),
                "{mode} {path}"
            );
            headers.insert("sec-fetch-dest", HeaderValue::from_static("document"));
            assert_eq!(asset_type(&headers, path, false), None);
        }
        for path in ["LICENSE", "assets.v1/logo", "data.json"] {
            assert_eq!(asset_type(&headers, path, false), None);
        }
    }
}

#[test]
fn fetch_context_requires_a_single_expected_origin_mode_and_destination() {
    let mut headers = HeaderMap::new();
    headers.insert("sec-fetch-dest", HeaderValue::from_static("style"));
    headers.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    assert_eq!(asset_type(&headers, "app.css", false), None);
    headers.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
    headers.insert(
        header::ORIGIN,
        HeaderValue::from_static("https://ui.example.test"),
    );
    assert_eq!(asset_type(&headers, "app.css", false), None);
    headers.insert(header::ORIGIN, HeaderValue::from_static("null"));
    headers.append(header::ORIGIN, HeaderValue::from_static("null"));
    assert_eq!(asset_type(&headers, "app.css", false), None);
    headers.clear();
    headers.insert("sec-fetch-dest", HeaderValue::from_static("iframe"));
    headers.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    for site in ["cross-site", "same-site", "none"] {
        headers.insert("sec-fetch-site", HeaderValue::from_static(site));
        assert_eq!(asset_type(&headers, "index.html", true), None);
    }
}

#[test]
fn public_origin_canonicalizes_https_authorities_without_extra_url_components() {
    for (input, expected) in [
        (
            "  https://UI.Example.test:443/  ",
            "https://ui.example.test",
        ),
        (
            "https://ui.example.test:8443",
            "https://ui.example.test:8443",
        ),
        ("https://[::1]:8443/", "https://[::1]:8443"),
    ] {
        assert_eq!(canonical_origin(input).as_deref(), Some(expected));
    }
    for input in [
        "",
        "http://ui.example.test",
        "https://user@ui.example.test",
        "https://ui.example.test/settings",
        "https://ui.example.test/?theme=dark",
        "https://ui.example.test/#view",
    ] {
        assert_eq!(canonical_origin(input), None);
    }
}

#[test]
fn asset_routes_require_origin_form_http11_get_and_a_valid_relative_filename() {
    let make = |method, version, uri: &str| {
        Request::builder()
            .method(method)
            .version(version)
            .uri(uri)
            .body(())
            .unwrap()
    };
    let path = "/__app-ui/frame/icons/logo.svg";
    assert_eq!(
        asset_route(&make(Method::GET, Version::HTTP_11, path)),
        Ok(("frame", "icons/logo.svg"))
    );
    for request in [
        make(Method::HEAD, Version::HTTP_11, path),
        make(Method::GET, Version::HTTP_10, path),
        make(
            Method::GET,
            Version::HTTP_11,
            "https://ui.example.test/__app-ui/frame/icons/logo.svg",
        ),
        make(
            Method::GET,
            Version::HTTP_11,
            "/__app-ui/frame/icons/logo.svg?v=2",
        ),
        make(Method::GET, Version::HTTP_11, "/__app-ui/call"),
        make(Method::GET, Version::HTTP_11, "/__app-ui/frame/"),
        make(Method::GET, Version::HTTP_11, "/assets/logo.svg"),
    ] {
        assert_eq!(asset_route(&request), Err(StatusCode::NOT_FOUND));
    }
}

#[test]
fn session_cookie_accepts_one_canonical_value_across_cookie_fields() {
    let token = format!("{}-_0", "value".repeat(8));
    let assigned = format!("{SESSION_COOKIE}={token}");
    let mut headers = HeaderMap::new();
    headers.append(
        header::COOKIE,
        HeaderValue::from_static("theme=light; preference"),
    );
    assert!(session_hash(&headers).is_none());
    headers.append(
        header::COOKIE,
        HeaderValue::from_str(&format!(" language=en; {assigned} ")).unwrap(),
    );
    let expected: String = digest(&SHA256, token.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(session_hash(&headers), Some(expected));
    headers.append(header::COOKIE, HeaderValue::from_str(&assigned).unwrap());
    assert!(session_hash(&headers).is_none());
    for bad in [
        String::new(),
        "a".repeat(42),
        "a".repeat(44),
        format!("{}=", "a".repeat(42)),
    ] {
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("{SESSION_COOKIE}={bad}")).unwrap(),
        );
        assert!(session_hash(&headers).is_none());
    }
    headers.insert(header::COOKIE, HeaderValue::from_bytes(&[0x80]).unwrap());
    assert!(session_hash(&headers).is_none());
}

#[tokio::test]
async fn asset_outcomes_use_private_problem_bodies_and_stable_public_codes() {
    for (internal, public, code) in [
        (StatusCode::UNAUTHORIZED, 401, "unauthorized"),
        (StatusCode::FORBIDDEN, 403, "scopeDenied"),
        (StatusCode::NOT_FOUND, 404, "notFound"),
        (StatusCode::PRECONDITION_FAILED, 409, "staleGeneration"),
        (StatusCode::TOO_MANY_REQUESTS, 429, "rateLimited"),
        (StatusCode::SERVICE_UNAVAILABLE, 503, "unavailable"),
    ] {
        let reply = failure(internal);
        assert_eq!(reply.status().as_u16(), public);
        let headers = reply.headers();
        for (key, value) in [
            ("content-type", "application/json"),
            ("cache-control", "private, no-store"),
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "no-referrer"),
            ("x-frame-options", "DENY"),
            ("cross-origin-opener-policy", "same-origin"),
            ("cross-origin-resource-policy", "same-origin"),
            (
                "content-security-policy",
                "default-src 'none'; frame-ancestors 'none'; sandbox",
            ),
        ] {
            assert_eq!(headers[key], value);
        }
        let body = reply.into_body().collect().await.unwrap().to_bytes();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["problem"]["code"], code);
        assert_eq!(value["problem"]["status"], public);
        assert_eq!(value["problem"]["requestId"], "asset");
        assert_eq!(
            value["problem"]["type"],
            format!("urn:rentnerproxy:problem:{code}")
        );
    }
    for (error, document, resource) in [
        (
            AuthorizationError::Invalid,
            StatusCode::BAD_REQUEST,
            StatusCode::BAD_REQUEST,
        ),
        (
            AuthorizationError::Unauthorized,
            StatusCode::FORBIDDEN,
            StatusCode::UNAUTHORIZED,
        ),
        (
            AuthorizationError::Forbidden,
            StatusCode::FORBIDDEN,
            StatusCode::FORBIDDEN,
        ),
        (
            AuthorizationError::NotFound,
            StatusCode::NOT_FOUND,
            StatusCode::NOT_FOUND,
        ),
        (
            AuthorizationError::Preparing,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (
            AuthorizationError::Unavailable,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
    ] {
        assert_eq!(authority_status(error, true), document);
        assert_eq!(authority_status(error, false), resource);
    }
}

#[test]
fn media_sources_match_the_installed_frame_destinations() {
    let mut headers = HeaderMap::new();
    headers.insert("sec-fetch-dest", HeaderValue::from_static("iframe"));
    headers.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    headers.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
    assert_eq!(
        asset_type(&headers, "main.html", true),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(asset_type(&headers, "main.html", false), None);

    headers.insert("sec-fetch-dest", HeaderValue::from_static("script"));
    headers.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
    headers.insert(header::ORIGIN, HeaderValue::from_static("null"));
    assert_eq!(
        asset_type(&headers, "scripts/main.MJS", false),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(asset_type(&headers, "main.html", true), None);
    assert_eq!(asset_type(&headers, "styles/main.css", false), None);
}

#[test]
fn asset_responses_keep_opaque_subresources_private_and_document_isolated() {
    let origin = "https://appliance.example.test";
    for document in [false, true] {
        let mut headers = HeaderMap::new();
        asset_headers(&mut headers, origin, "frame-token", document).unwrap();
        assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
        let csp = headers["content-security-policy"].to_str().unwrap();
        assert!(csp.contains("script-src https://appliance.example.test/__app-ui/frame-token/"));
        assert!(csp.ends_with("sandbox allow-scripts"));
        assert_eq!(headers.contains_key("cross-origin-opener-policy"), document);
        assert_eq!(
            headers.contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            !document
        );
    }
}
