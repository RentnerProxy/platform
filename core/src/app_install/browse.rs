use std::{collections::BTreeSet, fs, io};

use rentnerproxy_app_catalog::TrustedPackageCatalog;
use rentnerproxy_artifacts::{invalid, parse_json};
use serde::Serialize;
use serde_json::Value;
use time::OffsetDateTime;

use super::{
    Installer, StagedPackage,
    grants::{self, RequestedGrant},
    invalid_contract, maintainer_withdrawals, transport,
};

#[derive(Default)]
pub(crate) struct CatalogListing {
    pub(crate) entries: Vec<CatalogEntry>,
    pub(crate) withdrawn_apps: BTreeSet<String>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogEntry {
    pub(crate) app_id: String,
    pub(crate) version: String,
    pub(crate) archive_sha256: String,
    /// Display name from the signed manifest.
    pub(crate) name: String,
    summary: String,
    publisher: String,
    has_ui: bool,
    /// Provider profiles from the signed manifest.
    #[cfg_attr(test, serde(default))]
    pub(crate) providers: Vec<String>,
    /// The grants the signed manifest requests, for the Owner to approve.
    #[cfg_attr(test, serde(default))]
    pub(crate) grants: Vec<RequestedGrant>,
    /// The app-owned permission keys an approved grant may name.
    #[cfg_attr(test, serde(default))]
    pub(crate) permission_keys: Vec<String>,
    availability: Availability,
    /// Whether the package store already holds this archive, so installing it needs fresh
    /// signed metadata but no download from the package source.
    #[cfg_attr(test, serde(default))]
    cached: bool,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(serde::Deserialize))]
#[serde(rename_all = "camelCase")]
enum Availability {
    Available,
    Incompatible,
    /// The release requests a capability that this appliance cannot grant.
    GrantsRequired,
}

impl CatalogEntry {
    pub(crate) fn is_available(&self) -> bool {
        matches!(self.availability, Availability::Available)
    }
}

impl Installer {
    pub(crate) fn browse_cached(&self) -> io::Result<Option<CatalogListing>> {
        self.checkpoint()?
            .map(|(_, catalog)| self.catalog_listing(&catalog))
            .transpose()
    }

    pub(crate) fn browse_latest(&self) -> io::Result<CatalogListing> {
        let http = transport::Http::new(&self.config.repository_url)?;
        let catalog = self.refresh_in_background(
            |path, limit| http.metadata(path, limit),
            OffsetDateTime::now_utc,
        )?;
        self.catalog_listing(&catalog)
    }

    /// Stage the exact listed release. `gate` decides from the freshly signed manifest whether
    /// the release may be staged, before anything is downloaded.
    pub(crate) fn stage_selected(
        &self,
        app_id: &str,
        version: &str,
        archive_sha256: &str,
        gate: impl FnOnce(&Value) -> io::Result<()>,
    ) -> io::Result<StagedPackage> {
        self.stage_catalog(app_id, version, Some(archive_sha256), gate)
    }

    pub(super) fn catalog_listing(
        &self,
        trusted: &TrustedPackageCatalog,
    ) -> io::Result<CatalogListing> {
        let document = parse_json(trusted.catalog_bytes())?;
        let catalog = self
            .contracts
            .validate_catalog(&document)
            .map_err(invalid_contract)?;
        let releases = catalog.releases();
        let mut entries = Vec::with_capacity(releases.len());
        for release in releases {
            let Some(package) = release["packages"].as_array().and_then(|packages| {
                packages
                    .iter()
                    .find(|package| package["manifest"]["target"] == self.target)
            }) else {
                continue;
            };
            let manifest = &package["manifest"];
            let requested = grants::requested(manifest);
            let availability = if self.check_compatibility(manifest).is_err() {
                Availability::Incompatible
            } else if requested.is_err() {
                Availability::GrantsRequired
            } else {
                Availability::Available
            };
            let archive_sha256 = field(&package["archive"], "sha256")?;
            entries.push(CatalogEntry {
                app_id: field(release, "appId")?.to_owned(),
                version: field(release, "version")?.to_owned(),
                archive_sha256: archive_sha256.to_owned(),
                name: field(&manifest["display"], "name")?.to_owned(),
                summary: field(&manifest["display"], "summary")?.to_owned(),
                publisher: field(&release["publisher"], "name")?.to_owned(),
                has_ui: manifest["ui"].is_object(),
                providers: super::target::providers(manifest),
                grants: requested.unwrap_or_default(),
                permission_keys: grants::permission_keys(manifest),
                availability,
                cached: self
                    .archive_cached(archive_sha256, package["archive"]["sizeBytes"].as_u64()),
            });
        }
        Ok(CatalogListing {
            entries,
            withdrawn_apps: maintainer_withdrawals(&document)
                .map(str::to_owned)
                .collect(),
        })
    }
}

impl Installer {
    /// The signed catalog validated `sha256` as a lowercase digest, so it names one store entry.
    /// Staging still verifies the archive bytes before it uses a cached copy.
    fn archive_cached(&self, sha256: &str, size_bytes: Option<u64>) -> bool {
        size_bytes.is_some_and(|size_bytes| {
            fs::symlink_metadata(self.config.store_directory.join("archives").join(sha256))
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() == size_bytes)
        })
    }
}

fn field<'a>(value: &'a Value, name: &'static str) -> io::Result<&'a str> {
    value[name]
        .as_str()
        .ok_or_else(|| invalid("Missing signed catalog display field"))
}
