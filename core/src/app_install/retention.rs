use std::{
    collections::BTreeSet,
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    time::SystemTime,
};

use rentnerproxy_artifacts::invalid;

use crate::app_backup::valid_portable_digest;

use super::{Installer, filesystem};

const MAX_PACKAGES_PER_PASS: usize = 64;
const RECEIPT_PREFIXES: [&str; 2] = [".verified-v2-", ".verified-v1-"];

#[cfg(test)]
#[path = "../../tests/private/app_package_retention.rs"]
mod tests;

impl Installer {
    pub(crate) fn prune_package_cache(
        &self,
        retained: &BTreeSet<String>,
        retired: &BTreeSet<String>,
        orphan_cutoff: Option<SystemTime>,
    ) -> io::Result<()> {
        let _lock = self.lock()?;
        prune(
            &self.config.store_directory,
            retained,
            retired,
            orphan_cutoff,
        )
    }
}

fn check_directory(path: &Path, mode: u32, owner: u32) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_dir() && info.uid() == owner && info.mode() & 0o7777 & !mode == 0 => {
            Ok(true)
        }
        Ok(_) => Err(invalid("Unsafe application package cache directory")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn receipt_digest(filename: &str) -> Option<&str> {
    let filename = filename.strip_suffix(".json")?;
    RECEIPT_PREFIXES
        .iter()
        .find_map(|prefix| filename.strip_prefix(prefix))
}

fn scan(directory: &Path, packages: bool, candidates: &mut BTreeSet<String>) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        if let Some(name) = name.to_str() {
            let digest = if packages {
                receipt_digest(name).unwrap_or(name)
            } else {
                name
            };
            if valid_portable_digest(digest) {
                candidates.insert(digest.to_owned());
            }
        }
    }
    Ok(())
}

fn check_artifact(path: &Path, directory: bool, owner: u32) -> io::Result<Option<fs::Metadata>> {
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if info.uid() != owner
        || info.mode() & 0o7022 != 0
        || if directory {
            !info.is_dir()
        } else {
            !info.is_file() || info.nlink() != 1
        }
    {
        return Err(invalid("Unsafe application package cache entry"));
    }
    Ok(Some(info))
}

fn prune(
    store: &Path,
    retained: &BTreeSet<String>,
    retired: &BTreeSet<String>,
    orphan_cutoff: Option<SystemTime>,
) -> io::Result<()> {
    let archives = store.join("archives");
    let packages = store.join("packages");
    // Installer admission requires this effective user to own both cache roots.
    let owner = unsafe { libc::geteuid() };
    let have_archives = check_directory(&archives, 0o700, owner)?;
    let have_packages = check_directory(&packages, 0o711, owner)?;
    let mut candidates = retired.clone();
    if orphan_cutoff.is_some() {
        if have_archives {
            scan(&archives, false, &mut candidates)?;
        }
        if have_packages {
            scan(&packages, true, &mut candidates)?;
        }
    }

    let mut removed = 0;
    let mut first_error = None;
    for digest in candidates
        .difference(retained)
        .filter(|digest| valid_portable_digest(digest))
    {
        let cutoff = if retired.contains(digest) {
            None
        } else {
            orphan_cutoff
        };
        match prune_digest(&packages, &archives, digest, owner, cutoff) {
            Ok(true) => removed += 1,
            Ok(false) => (),
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
        if removed >= MAX_PACKAGES_PER_PASS {
            break;
        }
    }
    // A failed filesystem operation may have removed some of that digest's artifacts.
    if removed > 0 || first_error.is_some() {
        if have_packages {
            filesystem::sync_directory(&packages)?;
        }
        if have_archives {
            filesystem::sync_directory(&archives)?;
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn prune_digest(
    packages: &Path,
    archives: &Path,
    digest: &str,
    owner: u32,
    cutoff: Option<SystemTime>,
) -> io::Result<bool> {
    let mut artifacts = Vec::<(PathBuf, bool)>::with_capacity(4);
    let paths =
        RECEIPT_PREFIXES.map(|prefix| (packages.join(format!("{prefix}{digest}.json")), false));
    let paths = paths.into_iter().chain([
        (packages.join(digest), true),
        (archives.join(digest), false),
    ]);
    let mut recent = false;
    for (path, directory) in paths {
        if let Some(info) = check_artifact(&path, directory, owner)? {
            recent |= cutoff
                .is_some_and(|cutoff| !info.modified().is_ok_and(|modified| modified <= cutoff));
            artifacts.push((path, directory));
        }
    }
    if recent || artifacts.is_empty() {
        return Ok(false);
    }

    // Drop receipts first so an interrupted cleanup cannot leave verified evidence for a deleted tree.
    for (path, directory) in artifacts {
        if directory {
            fs::remove_dir_all(&path)?;
        } else {
            fs::remove_file(&path)?;
        }
    }
    Ok(true)
}
