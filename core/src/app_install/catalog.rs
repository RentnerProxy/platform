use std::{borrow::Cow, collections::BTreeMap, io, path::Path};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use rentnerproxy_app_catalog::{CatalogError, TrustedPackageCatalog, read_package_catalog};
use rentnerproxy_artifacts::{digest, invalid, parse_json, read_file};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;

use super::{Installer, filesystem, transport};

#[cfg(any(
    test,
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
use super::catalog_revision;

const METADATA_BUDGET: usize = 64 * 1024 * 1024;
const MAX_FILES: usize = 5300;
pub(super) const ROOT_LIMIT: usize = 512 * 1024;
pub(super) const CHECKPOINT: &str = "catalog-checkpoint.json";
pub(super) const CHECKPOINT_LIMIT: u64 = 96 * 1024 * 1024;
const UNVERIFIED_ROOT: &str =
    "Configured catalog trust root is not a verified successor of the stored root";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Checkpoint {
    accepted_at: i64,
    pin_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chain_start_sha256: Option<String>,
    files: BTreeMap<String, String>,
}

struct CatalogFloor<'a> {
    catalog: TrustedPackageCatalog,
    pins: RootPins<'a>,
    roots: BTreeMap<String, String>,
    #[cfg(any(
        test,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    configured_seen: bool,
}

struct RootPins<'a> {
    configured: &'a [u8],
    accepted: Cow<'a, [u8]>,
    chain_start: Option<Vec<u8>>,
}

impl<'a> RootPins<'a> {
    fn new(configured: &'a [u8]) -> Self {
        Self {
            configured,
            accepted: Cow::Borrowed(configured),
            chain_start: None,
        }
    }

    fn start(&self) -> &[u8] {
        self.chain_start.as_deref().unwrap_or(&self.accepted)
    }

    fn history_digest(&self) -> Option<String> {
        (self.start() != self.configured).then(|| digest(self.start()))
    }
}

struct VerifiedCatalog {
    catalog: TrustedPackageCatalog,
    files: Vec<String>,
    configured_seen: bool,
}

impl VerifiedCatalog {
    fn current(self) -> io::Result<TrustedPackageCatalog> {
        if !self.configured_seen {
            return Err(invalid(UNVERIFIED_ROOT));
        }
        Ok(self.catalog)
    }
}

fn read(
    mut fetch: impl FnMut(&str, usize) -> io::Result<Option<Vec<u8>>>,
    pins: &RootPins<'_>,
    now: OffsetDateTime,
    previous: Option<&TrustedPackageCatalog>,
) -> io::Result<VerifiedCatalog> {
    let mut remaining = METADATA_BUDGET;
    let mut requests = 0;
    let mut files = Vec::new();
    let mut accepted_seen = false;
    let mut configured_seen = false;
    let mut configured_verified = false;
    // The catalog reader keeps only messages. Keep the first outage so callers can tell it apart.
    let mut unreachable = None;
    let result = read_package_catalog(
        |name, limit| {
            // The reader asks for another entry only after validating the preceding root.
            configured_verified = configured_seen;
            requests += 1;
            if requests > MAX_FILES {
                return Err(CatalogError::new("Catalog exceeds its file budget"));
            }
            let bytes = fetch(name, limit.min(remaining)).map_err(|error| {
                let message = CatalogError::new(error.to_string());
                if transport::unreachable_source(&error).is_some() {
                    unreachable.get_or_insert(error);
                }
                message
            })?;
            if let Some(bytes) = &bytes {
                if bytes.len() > limit.min(remaining) {
                    return Err(CatalogError::new("Catalog exceeds its byte budget"));
                }
                remaining -= bytes.len();
                files.push(name.to_owned());
                if root_version(name).is_some() {
                    accepted_seen |= bytes.as_slice() == pins.accepted.as_ref();
                    // A bundled root earlier than the already accepted pin is a downgrade.
                    configured_seen |= accepted_seen && bytes.as_slice() == pins.configured;
                }
            }
            Ok(bytes)
        },
        pins.start(),
        now,
        previous,
    );
    let catalog = result.map_err(|error| {
        unreachable.unwrap_or_else(|| {
            if configured_verified || pins.accepted.as_ref() == pins.configured {
                invalid(error.to_string())
            } else {
                invalid(format!("{UNVERIFIED_ROOT}: {error}"))
            }
        })
    })?;
    if !accepted_seen {
        return Err(invalid(
            "Stored catalog trust root is outside its verified chain",
        ));
    }
    if let Some(previous) =
        previous.filter(|prior| prior.catalog_bytes() != catalog.catalog_bytes())
    {
        preserve_revocations(
            &parse_json(previous.catalog_bytes())?,
            &parse_json(catalog.catalog_bytes())?,
        )?;
    }
    Ok(VerifiedCatalog {
        catalog,
        files,
        configured_seen,
    })
}

impl Installer {
    pub(super) fn checkpoint(&self) -> io::Result<Option<(i64, TrustedPackageCatalog)>> {
        let Some(checkpoint) = self.read_checkpoint()? else {
            return Ok(None);
        };
        let pins = checkpoint.pins(&self.pinned_root)?;
        let catalog = checkpoint
            .verify(&pins, checkpoint.accepted_time()?, None)?
            .current()?;
        Ok(Some((checkpoint.accepted_at, catalog)))
    }

    fn read_checkpoint(&self) -> io::Result<Option<Checkpoint>> {
        let bytes = match read_file(
            &self.config.store_directory.join(CHECKPOINT),
            CHECKPOINT_LIMIT,
        ) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let checkpoint: Checkpoint = serde_json::from_slice(&bytes)?;
        if checkpoint.files.len() > MAX_FILES {
            return Err(invalid("Stored catalog exceeds its file budget"));
        }
        Ok(Some(checkpoint))
    }

    #[cfg(any(
        test,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    pub(super) fn select_recovery_catalog(
        &self,
        archived: TrustedPackageCatalog,
        destination: &Installer,
    ) -> io::Result<(TrustedPackageCatalog, Option<Value>)> {
        // The archive has already authenticated the configured pin. The local floor may
        // still be anchored to the pin from before the upgrade.
        let (_, destination_floor) = destination.previous(OffsetDateTime::now_utc)?;
        let Some(floor) = destination_floor else {
            return Ok((self.reanchor_recovery_checkpoint(None)?, None));
        };
        let archived_document = parse_json(archived.catalog_bytes())?;
        let destination_document = parse_json(floor.catalog.catalog_bytes())?;
        let archived_revision = catalog_revision(&archived_document)?;
        let destination_revision = catalog_revision(&destination_document)?;
        if archived_revision == destination_revision
            && archived.catalog_bytes() != floor.catalog.catalog_bytes()
        {
            return Err(invalid(
                "Recovery catalog reuses a different accepted revision",
            ));
        }
        if archived_revision <= destination_revision {
            if !floor.configured_seen {
                return Err(invalid(UNVERIFIED_ROOT));
            }
            return Ok((archived, Some(destination_document)));
        }

        // A newer archive must extend the local root and online role floors and
        // carry every already accepted revocation.
        let authenticated = self.reanchor_recovery_checkpoint(Some(&floor))?;
        Ok((authenticated, None))
    }

    #[cfg(any(
        test,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn reanchor_recovery_checkpoint(
        &self,
        destination: Option<&CatalogFloor<'_>>,
    ) -> io::Result<TrustedPackageCatalog> {
        let mut checkpoint = self
            .read_checkpoint()?
            .ok_or_else(|| invalid("Missing archived catalog checkpoint"))?;
        let pins = checkpoint.pins(&self.pinned_root)?;
        let at = checkpoint.accepted_time()?;
        let floor = destination.map(|floor| &floor.catalog);
        let verified = checkpoint.verify(&pins, at, floor)?;
        if !verified.configured_seen {
            return Err(invalid(UNVERIFIED_ROOT));
        }
        let mut files: BTreeMap<_, _> = verified
            .files
            .into_iter()
            .filter_map(|path| checkpoint.files.remove(&path).map(|bytes| (path, bytes)))
            .collect();
        let mut start = pins.start();
        if let Some(destination) = destination {
            if signed_root_version(destination.pins.start())? < signed_root_version(start)? {
                start = destination.pins.start();
            }
            for (name, root) in &destination.roots {
                match files.get(name) {
                    Some(archived) if archived != root => {
                        return Err(invalid(
                            "Archived root history conflicts with the local checkpoint",
                        ));
                    }
                    Some(_) => {}
                    None => {
                        files.insert(name.clone(), root.clone());
                    }
                }
            }
        }
        checkpoint.pin_sha256 = digest(&self.pinned_root);
        checkpoint.chain_start_sha256 =
            (start != self.pinned_root.as_slice()).then(|| digest(start));
        checkpoint.files = files;
        let pins = checkpoint.pins(&self.pinned_root)?;
        let catalog = checkpoint.verify(&pins, at, floor)?.current()?;
        write_checkpoint(&self.config.store_directory, &checkpoint)?;
        Ok(catalog)
    }

    pub(super) fn refresh(
        &self,
        fetch: impl FnMut(&str, usize) -> io::Result<Option<Vec<u8>>>,
        now: OffsetDateTime,
    ) -> io::Result<TrustedPackageCatalog> {
        let (next, catalog) = self.fetch_checkpoint(fetch, || now)?;
        write_checkpoint(&self.config.store_directory, &next)?;
        Ok(catalog)
    }

    #[cfg(any(
        test,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    pub(super) fn refresh_in_background(
        &self,
        fetch: impl FnMut(&str, usize) -> io::Result<Option<Vec<u8>>>,
        clock: impl Fn() -> OffsetDateTime,
    ) -> io::Result<TrustedPackageCatalog> {
        let (mut next, _) = self.fetch_checkpoint(fetch, &clock)?;
        let _lock = self.lock()?;
        // Stage may have committed newer metadata while this refresh was fetching.
        let (now, previous) = self.previous(clock)?;
        let initial = RootPins::new(&self.pinned_root);
        let pins = previous.as_ref().map_or(&initial, |floor| &floor.pins);
        let floor = previous.as_ref().map(|floor| &floor.catalog);
        let catalog = next.verify(pins, now, floor)?.current()?;
        if let Some(previous) = &previous {
            next.preserve_root_history(&previous.roots)?;
        }
        next.chain_start_sha256 = pins.history_digest();
        next.accepted_at = now.unix_timestamp();
        write_checkpoint(&self.config.store_directory, &next)?;
        Ok(catalog)
    }

    fn previous(
        &self,
        clock: impl FnOnce() -> OffsetDateTime,
    ) -> io::Result<(OffsetDateTime, Option<CatalogFloor<'_>>)> {
        let previous = self.read_checkpoint()?;
        let now = clock();
        let Some(mut previous) = previous else {
            return Ok((now, None));
        };
        if previous.accepted_at > now.unix_timestamp() {
            return Err(invalid("Local time is earlier than the accepted catalog"));
        }
        // A refresh can retain the trusted local floor even if the device has yet to see
        // the successor. The fetched chain must authenticate it before writing anything.
        let pins = previous.pins(&self.pinned_root)?;
        let verified = previous.verify(&pins, previous.accepted_time()?, None)?;
        let roots = verified
            .files
            .into_iter()
            .filter(|path| root_version(path).is_some())
            .filter_map(|path| previous.files.remove(&path).map(|bytes| (path, bytes)))
            .collect();
        Ok((
            now,
            Some(CatalogFloor {
                catalog: verified.catalog,
                pins,
                roots,
                #[cfg(any(
                    test,
                    all(
                        target_os = "linux",
                        any(target_arch = "x86_64", target_arch = "aarch64")
                    )
                ))]
                configured_seen: verified.configured_seen,
            }),
        ))
    }

    fn fetch_checkpoint(
        &self,
        mut fetch: impl FnMut(&str, usize) -> io::Result<Option<Vec<u8>>>,
        clock: impl FnOnce() -> OffsetDateTime,
    ) -> io::Result<(Checkpoint, TrustedPackageCatalog)> {
        let (now, previous) = self.previous(clock)?;
        let initial = RootPins::new(&self.pinned_root);
        let pins = previous.as_ref().map_or(&initial, |floor| &floor.pins);
        let history = pins.history_digest();
        let replay_before = history
            .as_ref()
            .map(|_| signed_root_version(pins.configured))
            .transpose()?;
        let mut next = Checkpoint {
            accepted_at: now.unix_timestamp(),
            pin_sha256: digest(&self.pinned_root),
            chain_start_sha256: history,
            files: BTreeMap::new(),
        };
        let catalog = read(
            |name, limit| {
                // Replay only historical predecessors. The configured root and later files
                // still have to match the verified repository history.
                let cached = previous
                    .as_ref()
                    .filter(|_| {
                        replay_before
                            .zip(root_version(name))
                            .is_some_and(|(pin, version)| version < pin)
                    })
                    .and_then(|floor| floor.roots.get(name));
                let bytes = match cached {
                    Some(root) => Some(decode_entry(root, limit)?),
                    None => fetch(name, limit)?,
                };
                if let Some(bytes) = &bytes {
                    if bytes.len() > limit {
                        return Err(invalid("Oversized catalog entry"));
                    }
                    next.files.insert(name.to_owned(), STANDARD.encode(bytes));
                }
                Ok(bytes)
            },
            pins,
            now,
            previous.as_ref().map(|floor| &floor.catalog),
        )?
        .current()?;
        if let Some(previous) = &previous {
            next.preserve_root_history(&previous.roots)?;
        }
        Ok((next, catalog))
    }
}

impl Checkpoint {
    fn preserve_root_history(&self, roots: &BTreeMap<String, String>) -> io::Result<()> {
        // Checkpoint entries use canonical base64, so equality preserves the original bytes.
        if roots
            .iter()
            .any(|(path, entry)| self.files.get(path) != Some(entry))
        {
            return Err(invalid("Root history differs from trusted checkpoint"));
        }
        Ok(())
    }

    fn accepted_time(&self) -> io::Result<OffsetDateTime> {
        OffsetDateTime::from_unix_timestamp(self.accepted_at).map_err(io::Error::other)
    }

    fn pins<'a>(&self, configured: &'a [u8]) -> io::Result<RootPins<'a>> {
        let mut pins = RootPins::new(configured);
        if self.pin_sha256 != digest(configured) {
            pins.accepted = Cow::Owned(self.root(&self.pin_sha256)?);
        }
        if let Some(start) = &self.chain_start_sha256 {
            pins.chain_start = Some(self.root(start)?);
        }
        Ok(pins)
    }

    fn root(&self, sha256: &str) -> io::Result<Vec<u8>> {
        for (path, entry) in &self.files {
            if root_version(path).is_some() {
                let bytes = decode_entry(entry, ROOT_LIMIT)?;
                if digest(&bytes) == sha256 {
                    return Ok(bytes);
                }
            }
        }
        Err(invalid(
            "Stored catalog checkpoint has no matching trust root",
        ))
    }

    fn verify(
        &self,
        pins: &RootPins<'_>,
        at: OffsetDateTime,
        previous: Option<&TrustedPackageCatalog>,
    ) -> io::Result<VerifiedCatalog> {
        read(
            |name, limit| {
                self.files
                    .get(name)
                    .map(|raw| decode_entry(raw, limit))
                    .transpose()
            },
            pins,
            at,
            previous,
        )
    }
}

fn root_version(path: &str) -> Option<u64> {
    path.strip_prefix("metadata/")
        .and_then(|path| path.strip_suffix(".root.json"))
        .filter(|version| {
            !version.is_empty()
                && !version.starts_with('0')
                && version.bytes().all(|byte| byte.is_ascii_digit())
        })
        .and_then(|version| version.parse().ok())
}

fn signed_root_version(root: &[u8]) -> io::Result<u64> {
    parse_json(root)?["signed"]["version"]
        .as_u64()
        .ok_or_else(|| invalid("Invalid catalog trust root version"))
}

fn decode_entry(raw: &str, limit: usize) -> io::Result<Vec<u8>> {
    if raw.len() > limit.div_ceil(3) * 4 {
        return Err(invalid("Oversized checkpoint entry"));
    }
    let bytes = STANDARD.decode(raw).map_err(io::Error::other)?;
    if bytes.len() > limit {
        return Err(invalid("Oversized checkpoint entry"));
    }
    Ok(bytes)
}

pub(super) fn preserve_revocations(previous: &Value, next: &Value) -> io::Result<()> {
    fn key(entry: &Value) -> (Option<&str>, Option<&str>) {
        (entry["appId"].as_str(), entry["version"].as_str())
    }
    let previous = previous["revocations"]
        .as_array()
        .ok_or_else(|| invalid("Missing previous catalog revocations"))?;
    let next = next["revocations"]
        .as_array()
        .ok_or_else(|| invalid("Missing current catalog revocations"))?;
    let next: BTreeMap<_, _> = next.iter().map(|entry| (key(entry), entry)).collect();
    if previous
        .iter()
        .any(|entry| next.get(&key(entry)) != Some(&entry))
    {
        return Err(invalid("Catalog removes or changes an accepted revocation"));
    }
    Ok(())
}

fn write_checkpoint(directory: &Path, checkpoint: &Checkpoint) -> io::Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(file.as_file_mut(), checkpoint)?;
    file.as_file().sync_all()?;
    file.persist(directory.join(CHECKPOINT))
        .map_err(|error| error.error)?;
    filesystem::sync_directory(directory)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_preserves_each_accepted_root_entry() {
        let intermediate = "metadata/2.root.json";
        let roots = BTreeMap::from([
            ("metadata/1.root.json".to_owned(), STANDARD.encode(b"one")),
            (intermediate.to_owned(), STANDARD.encode(b"two")),
            ("metadata/3.root.json".to_owned(), STANDARD.encode(b"three")),
        ]);
        let mut next = Checkpoint {
            accepted_at: 0,
            pin_sha256: String::new(),
            chain_start_sha256: None,
            files: roots.clone(),
        };
        next.files
            .insert("metadata/4.root.json".to_owned(), STANDARD.encode(b"four"));
        next.preserve_root_history(&roots).unwrap();

        next.files
            .insert(intermediate.to_owned(), STANDARD.encode(b"two\n"));
        assert!(next.preserve_root_history(&roots).is_err());

        next.files.remove(intermediate);
        assert!(next.preserve_root_history(&roots).is_err());
    }
}
