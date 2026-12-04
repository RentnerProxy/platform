use super::*;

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
