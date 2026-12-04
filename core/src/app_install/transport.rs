use std::{
    error::Error,
    fmt,
    io::{self, Read},
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use rentnerproxy_app_contracts::DownloadAsset;
use rentnerproxy_artifacts::invalid;
use reqwest::{
    StatusCode, Url,
    blocking::{Client, Response},
    dns::{Addrs, Name, Resolve, Resolving},
    header::RANGE,
    redirect::Policy,
};

#[cfg(test)]
#[path = "../../tests/private/app_install_transport.rs"]
mod tests;

const RELEASE_DIRECTORY: &str = "/RentnerProxy/app-catalog/releases/download/";

/// A remote source the installer could not reach.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Source {
    /// The signed catalog metadata.
    Catalog,
    /// The release assets of approved packages.
    Package,
    /// Neither the catalog nor the package source.
    Network,
}

/// No response arrived from a source, or it answered with a server error.
#[derive(Debug)]
pub(crate) struct SourceUnavailable {
    unreachable: Source,
    detail: String,
}

impl SourceUnavailable {
    pub(crate) fn error(unreachable: Source, detail: impl fmt::Display) -> io::Error {
        io::Error::new(
            io::ErrorKind::NotConnected,
            Self {
                unreachable,
                detail: detail.to_string(),
            },
        )
    }
}

impl fmt::Display for SourceUnavailable {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let source = match self.unreachable {
            Source::Catalog => "Catalog source",
            Source::Package => "Package source",
            Source::Network => "Catalog and package sources",
        };
        write!(formatter, "{source} unreachable: {}", self.detail)
    }
}

impl Error for SourceUnavailable {}

/// The source an installer error could not reach, if that caused it.
pub(crate) fn unreachable_source(error: &io::Error) -> Option<Source> {
    error
        .get_ref()?
        .downcast_ref::<SourceUnavailable>()
        .map(|cause| cause.unreachable)
}

pub(super) fn repository_url(value: &str) -> io::Result<Url> {
    let url = Url::parse(value).map_err(|_| invalid("Invalid app catalog URL"))?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with('/')
    {
        return Err(invalid("Expected an HTTPS catalog directory URL"));
    }
    Ok(url)
}

fn relative_path(path: &str) -> bool {
    path.split('/').all(|segment| {
        !matches!(segment, "" | "." | "..")
            && segment.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'+')
            })
    })
}

fn metadata_url(root: &Url, path: &str) -> io::Result<Url> {
    if !relative_path(path) {
        return Err(invalid("Invalid signed metadata path"));
    }
    let url = root
        .join(path)
        .map_err(|_| invalid("Invalid signed metadata path"))?;
    if url.origin() != root.origin() || !url.path().starts_with(root.path()) {
        return Err(invalid(
            "Signed metadata path is outside the catalog directory",
        ));
    }
    require_public_literal(&url)?;
    Ok(url)
}

fn release_url(value: &str) -> io::Result<Url> {
    let url = Url::parse(value).map_err(|_| invalid("Invalid signed package release URL"))?;
    if !release_redirect_allowed(&url, 0)
        || url.host_str() != Some("github.com")
        || url.query().is_some()
        || url.fragment().is_some()
        || !url
            .path()
            .strip_prefix(RELEASE_DIRECTORY)
            .is_some_and(|path| {
                path.split_once('/').is_some_and(|(_, filename)| {
                    !filename.contains('/') && filename.ends_with(".tar.zst")
                }) && relative_path(path)
            })
    {
        return Err(invalid("Invalid signed package release URL"));
    }
    Ok(url)
}

pub(super) struct Http {
    root: Url,
    metadata_client: Client,
    package_client: Client,
    deadline: Instant,
}

impl Http {
    pub(super) fn new(root: &str) -> io::Result<Self> {
        let root = repository_url(root)?;
        require_public_literal(&root)?;
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let resolver = Arc::new(PublicDns);
        let builder = || {
            Client::builder()
                .https_only(true)
                .no_proxy()
                .dns_resolver(Arc::clone(&resolver))
                .connect_timeout(Duration::from_secs(8))
                .user_agent("RentnerProxy-app-installer")
        };
        let metadata_client = builder()
            .redirect(Policy::none())
            .build()
            .map_err(network)?;
        let package_client = builder()
            .redirect(Policy::custom(|attempt| {
                if release_redirect_allowed(attempt.url(), attempt.previous().len()) {
                    attempt.follow()
                } else {
                    attempt.error("Unexpected release redirect")
                }
            }))
            .build()
            .map_err(network)?;
        Ok(Self {
            root,
            metadata_client,
            package_client,
            deadline: Instant::now() + Duration::from_secs(120),
        })
    }

    pub(super) fn metadata(&self, path: &str, limit: usize) -> io::Result<Option<Vec<u8>>> {
        self.fetch_metadata(metadata_url(&self.root, path)?, limit)
    }

    fn fetch_metadata(&self, url: Url, limit: usize) -> io::Result<Option<Vec<u8>>> {
        let remaining = self
            .deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "Catalog refresh timed out"))?;
        let response = self
            .metadata_client
            .get(url)
            .timeout(remaining.min(Duration::from_secs(20)))
            .send()
            .map_err(|error| unreachable(Source::Catalog, error))?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if response.status().is_server_error() {
            return Err(SourceUnavailable::error(Source::Catalog, response.status()));
        }
        if response.status() != StatusCode::OK
            || response
                .content_length()
                .is_some_and(|size| size > limit as u64)
        {
            return Err(invalid("Catalog server returned an invalid response"));
        }
        let mut bytes = Vec::new();
        response.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            return Err(invalid("Catalog file exceeds its byte limit"));
        }
        Ok(Some(bytes))
    }

    pub(super) fn archive(&self, asset: &DownloadAsset<'_>) -> io::Result<Response> {
        self.fetch_archive(release_url(&asset.url)?, asset.size_bytes)
    }

    fn fetch_archive(&self, url: Url, size_bytes: u64) -> io::Result<Response> {
        let response = self
            .package_client
            .get(url)
            .timeout(Duration::from_secs(180))
            .send()
            .map_err(|error| unreachable(Source::Package, error))?;
        if response.status().is_server_error() {
            return Err(SourceUnavailable::error(Source::Package, response.status()));
        }
        if response.status() != StatusCode::OK
            || response.content_length().is_some_and(|n| n != size_bytes)
        {
            return Err(invalid("Package server returned an invalid response"));
        }
        Ok(response)
    }

    /// Whether the package source answers a request for `asset`. Only the response head is
    /// read. A locally denied request gives no evidence about the package source.
    pub(super) fn package_source_answers(&self, asset: &DownloadAsset<'_>) -> Option<bool> {
        self.probe_package_source(release_url(&asset.url).ok()?)
    }

    fn probe_package_source(&self, url: Url) -> Option<bool> {
        let result = self
            .package_client
            .get(url)
            .header(RANGE, "bytes=0-0")
            .timeout(Duration::from_secs(20))
            .send();
        match result {
            Ok(response) => Some(!response.status().is_server_error()),
            Err(error) => unreachable_source(&unreachable(Source::Package, error)).map(|_| false),
        }
    }
}

fn release_redirect_allowed(url: &Url, previous_requests: usize) -> bool {
    previous_requests <= 3
        && url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "objects.githubusercontent.com"
                    | "release-assets.githubusercontent.com"
            )
        )
}

#[derive(Debug)]
struct NonPublicAddress;

impl fmt::Display for NonPublicAddress {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Installer destination has a non-public address")
    }
}

impl Error for NonPublicAddress {}

fn require_public_literal(url: &Url) -> io::Result<()> {
    let address = url
        .host_str()
        .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok());
    if address.is_some_and(|address| !public_address(address)) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, NonPublicAddress));
    }
    Ok(())
}

// Require native public unicast. Do not rely on the DNS resolver for numeric URLs,
// which the HTTP connector handles without a DNS lookup.
fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && a != 0
                && a < 224
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 192 && b == 0 && c == 0)
                && !(a == 192 && b == 88 && c == 99)
                && !(a == 198 && matches!(b, 18 | 19))
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            s[0] & 0xe000 == 0x2000
                && !(s[0] == 0x2001 && s[1] < 0x200)
                && !(s[0] == 0x2001 && s[1] == 0xdb8)
                && s[0] != 0x2002
                && s[0] != 0x3ffe
                && !(s[0] == 0x3fff && s[1] < 0x1000)
        }
    }
}

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((name.as_str(), 0)).await?;
            Ok(public_dns_addresses(addresses)?)
        })
    }
}

fn public_dns_addresses(
    addresses: impl Iterator<Item = SocketAddr>,
) -> Result<Addrs, NonPublicAddress> {
    // Validate the full answer before handing those same addresses to the connector.
    let addresses: Vec<_> = addresses.collect();
    if addresses
        .iter()
        .any(|address| !public_address(address.ip()))
    {
        return Err(NonPublicAddress);
    }
    Ok(Box::new(addresses.into_iter()))
}

fn network(error: reqwest::Error) -> io::Error {
    io::Error::other(error.without_url())
}

/// A request that got no response did not reach `source`. A refused redirect or an invalid
/// request is a local decision, not an outage.
fn unreachable(source: Source, error: reqwest::Error) -> io::Error {
    let mut cause = error.source();
    while let Some(error) = cause {
        if error.is::<NonPublicAddress>() {
            return io::Error::new(io::ErrorKind::InvalidData, NonPublicAddress);
        }
        cause = error.source();
    }
    if error.is_redirect() || error.is_builder() {
        return network(error);
    }
    SourceUnavailable::error(source, error.without_url())
}
