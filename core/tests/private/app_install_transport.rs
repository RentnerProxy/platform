use std::{
    io::{self, BufRead, BufReader, Write},
    net::{SocketAddr, TcpListener},
    sync::Arc,
    thread,
};

use rentnerproxy_artifacts::{FileIdentity, digest};

use crate::app_install::package::write_download;

use super::{
    Client, DownloadAsset, Duration, Http, Instant, Name, Resolve, Resolving, Source, Url,
    metadata_url, public_dns_addresses, release_redirect_allowed, release_url, unreachable,
    unreachable_source,
};

#[test]
fn metadata_stays_under_the_reviewed_public_https_root() {
    let root = Url::parse("https://catalog.example:8443/reviewed/catalog/").unwrap();
    for path in [
        "metadata/timestamp.json",
        "metadata/2.root.json",
        "targets/123.catalog.json",
        "targets/assets/123.456.svg",
    ] {
        assert_eq!(
            metadata_url(&root, path).unwrap().as_str(),
            format!("{root}{path}"),
        );
    }

    for path in [
        "",
        "/metadata/timestamp.json",
        "//elsewhere.example/metadata/timestamp.json",
        "https://elsewhere.example/metadata/timestamp.json",
        "../catalog-other/metadata/timestamp.json",
        "metadata/../timestamp.json",
        "metadata/./timestamp.json",
        "metadata//timestamp.json",
        "metadata/%2etimestamp.json",
        "metadata/timestamp.json?extra=value",
        "metadata/timestamp.json#fragment",
    ] {
        assert_eq!(
            metadata_url(&root, path).unwrap_err().kind(),
            io::ErrorKind::InvalidData,
        );
    }
}

#[test]
fn initial_archive_and_probe_require_the_catalog_release_directory() {
    let approved = "https://github.com/RentnerProxy/app-catalog/releases/download/example.app-v1.2.3+build/example.app-1.2.3+build-linux-x64.tar.zst";
    assert_eq!(release_url(approved).unwrap().as_str(), approved);
    let http = Http::new("https://catalog.example/").unwrap();
    for url in [
        approved.replace("github.com", "objects.githubusercontent.com"),
        approved.replace("github.com", "github.com:8443"),
        approved.replace("https://", "http://"),
        approved.replace("github.com", "reader@github.com"),
        approved.replace("RentnerProxy/app-catalog", "Other/app-catalog"),
        approved.replace("app-catalog/releases", "app-catalog-other/releases"),
        approved.replace(".tar.zst", ".json"),
        format!("{approved}?key=value"),
        format!("{approved}#fragment"),
    ] {
        let asset = DownloadAsset {
            url,
            sha256: "",
            size_bytes: 3,
        };
        assert_eq!(
            http.archive(&asset).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(http.package_source_answers(&asset), None);
    }
}

#[test]
fn release_redirects_remain_on_approved_https_origins() {
    for url in [
        "https://github.com/release",
        "https://objects.githubusercontent.com/package",
        "https://release-assets.githubusercontent.com:443/package?expires=5&signature=fixture",
    ] {
        let url = Url::parse(url).unwrap();
        assert!(release_redirect_allowed(&url, 3));
        assert!(!release_redirect_allowed(&url, 4));
    }
    for url in [
        "http://github.com/package",
        "https://github.com:8443/package",
        "https://user@github.com/package",
        "https://:password@github.com/package",
        "https://github.com.example.invalid/package",
        "https://127.0.0.1/package",
        "https://[::1]/package",
    ] {
        assert!(!release_redirect_allowed(&Url::parse(url).unwrap(), 1));
    }
}

#[test]
fn nonpublic_literals_and_mixed_dns_answers_are_denied() {
    for literal in [
        "127.0.0.1",
        "0.0.0.0",
        "10.0.0.1",
        "100.64.0.1",
        "169.254.1.1",
        "192.168.10.1",
        "192.0.2.10",
        "198.18.0.1",
        "224.0.0.1",
        "[::1]",
        "[::ffff:7f00:1]",
        "[fc00::1]",
        "[fe80::1]",
        "[2001:db8::1]",
        "[2002::1]",
    ] {
        let root = format!("https://{literal}/tuf/");
        let parsed = Url::parse(&root).unwrap();
        let address: SocketAddr = format!("{literal}:0").parse().unwrap();
        assert!(super::repository_url(&root).is_ok());
        assert!(
            matches!(Http::new(&root), Err(error) if error.kind() == io::ErrorKind::InvalidData)
        );
        assert_eq!(
            metadata_url(&parsed, "metadata/timestamp.json")
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData,
        );
        assert!(
            public_dns_addresses(["93.184.216.34:0".parse().unwrap(), address].into_iter())
                .is_err()
        );
    }

    let public = [
        "93.184.216.34:0".parse().unwrap(),
        "[2606:4700::1]:0".parse().unwrap(),
    ];
    assert_eq!(
        public_dns_addresses(public.into_iter())
            .unwrap()
            .collect::<Vec<_>>(),
        public
    );
    assert!(
        metadata_url(
            &Url::parse("https://93.184.216.34/tuf/").unwrap(),
            "metadata/timestamp.json"
        )
        .is_ok()
    );
}

struct TestDns(bool);

impl Resolve for TestDns {
    fn resolve(&self, _: Name) -> Resolving {
        let reject = self.0;
        Box::pin(async move {
            if reject {
                Ok(public_dns_addresses(
                    ["127.0.0.1:0".parse().unwrap()].into_iter(),
                )?)
            } else {
                Err(io::Error::new(io::ErrorKind::NotFound, "Synthetic DNS failure").into())
            }
        })
    }
}

#[test]
fn connector_dns_policy_denials_are_distinct_from_dns_outages() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    for reject in [false, true] {
        let client = Client::builder()
            .https_only(true)
            .no_proxy()
            .dns_resolver(Arc::new(TestDns(reject)))
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let error = unreachable(
            Source::Catalog,
            client.get("https://catalog.example/").send().unwrap_err(),
        );
        if reject {
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert_eq!(unreachable_source(&error), None);
        } else {
            assert_eq!(unreachable_source(&error), Some(Source::Catalog));
        }
    }
}

fn response(header: &'static str, body: &'static [u8]) -> (Http, thread::JoinHandle<()>) {
    answer(Some(header), body)
}

/// Read one request and close the connection without any HTTP response.
fn unanswered() -> (Http, thread::JoinHandle<()>) {
    answer(None, b"")
}

fn answer(header: Option<&'static str>, body: &'static [u8]) -> (Http, thread::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut connection = loop {
            match listener.accept() {
                Ok((connection, _)) => break connection,
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("Local HTTP fixture did not receive a request: {error}"),
            }
        };
        connection.set_nonblocking(false).unwrap();
        connection
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut reader = BufReader::new(&connection);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() != 0 && line != "\r\n" {
            line.clear();
        }
        let Some(header) = header else {
            return;
        };
        let _ = write!(
            &mut connection,
            "HTTP/1.1 {header}\r\nConnection: close\r\n\r\n"
        );
        let _ = connection.write_all(body);
    });
    let mut http = Http::new("https://example.com/tuf/").unwrap();
    let local = Client::builder().no_proxy().build().unwrap();
    http.metadata_client = local.clone();
    http.package_client = local;
    http.root = url;
    (http, server)
}

#[test]
fn metadata_limits_headers_and_streamed_bytes() {
    for (head, content, expected) in [
        (
            "200 OK\r\nContent-Length: 2",
            &b"ok"[..],
            Ok(Some(b"ok".to_vec())),
        ),
        ("404 Not Found", b"", Ok(None)),
        ("302 Found", b"", Err(())),
        ("200 OK\r\nContent-Length: 5", b"large", Err(())),
        ("200 OK", b"large", Err(())),
    ] {
        let (http, server) = response(head, content);
        assert_eq!(
            http.fetch_metadata(http.root.clone(), 3).map_err(|_| ()),
            expected
        );
        server.join().unwrap();
    }
    let mut http = Http::new("https://example.com/tuf/").unwrap();
    http.deadline = Instant::now();
    assert!(http.metadata("metadata/timestamp.json", 5).is_err());
}

#[test]
fn archive_keeps_only_the_exact_signed_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let destination = temp.path().join("archive");
    let expected = FileIdentity {
        sha256: digest(b"yes"),
        size_bytes: 3,
    };
    for (head, content, accepted) in [
        ("200 OK", &b"no!"[..], false),
        ("200 OK", b"ye", false),
        ("200 OK", b"longer", false),
        ("200 OK\r\nContent-Length: 6", b"longer", false),
        ("503 Unavailable", b"", false),
        ("200 OK", b"yes", true),
    ] {
        let (http, server) = response(head, content);
        let result = http
            .fetch_archive(http.root.clone(), expected.size_bytes)
            .and_then(|body| write_download(body, &destination, &expected));
        assert_eq!(result.is_ok(), accepted);
        assert_eq!(destination.exists(), accepted);
        server.join().unwrap();
    }
    assert_eq!(std::fs::read(destination).unwrap(), b"yes");
}

#[test]
fn outages_name_the_source_that_did_not_answer() {
    for (fixture, expected) in [
        (unanswered(), Some(Source::Catalog)),
        (
            response("503 Service Unavailable", b""),
            Some(Source::Catalog),
        ),
        (response("302 Found", b""), None),
    ] {
        let (http, server) = fixture;
        let error = http.fetch_metadata(http.root.clone(), 3).unwrap_err();
        assert_eq!(unreachable_source(&error), expected, "{error}");
        server.join().unwrap();
    }
    for (fixture, expected) in [
        (unanswered(), Some(Source::Package)),
        (response("502 Bad Gateway", b""), Some(Source::Package)),
        (response("404 Not Found", b""), None),
    ] {
        let (http, server) = fixture;
        let error = http.fetch_archive(http.root.clone(), 3).unwrap_err();
        assert_eq!(unreachable_source(&error), expected, "{error}");
        server.join().unwrap();
    }
    for (fixture, answers) in [
        (
            response("206 Partial Content\r\nContent-Length: 1", b"y"),
            true,
        ),
        (response("404 Not Found", b""), true),
        (response("503 Service Unavailable", b""), false),
        (unanswered(), false),
    ] {
        let (http, server) = fixture;
        assert_eq!(http.probe_package_source(http.root.clone()), Some(answers));
        server.join().unwrap();
    }
}
