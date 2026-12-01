mod files;
mod portable;

use crate::{app_install::Installer, app_manager, appliance_process};
use rentnerproxy_artifacts::{digest, invalid, read_file};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::ExitCode,
};

const APPS: &str = "/var/lib/rentnerproxy/apps";
// Base64 for 32 MiB plus per-file padding, 8192 escaped 1-KiB paths, JSON framing,
// and the manager's 4-MiB journal all fit in a 64-MiB encoded member.
const MAX_ARCHIVE: usize = 64 * 1024 * 1024;
const MAX_DATA: usize = 32 * 1024 * 1024;
const MAX_NODES: usize = 8192;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Snapshot {
    format_version: u8,
    installations: Value,
    data: BTreeMap<u32, Vec<files::Entry>>,
}

// None preserves the legacy generation-zero case: it may already own storage.
// Explicit journal evidence distinguishes a failed activation before its first claim.
fn storage_requirement(slot: &Value) -> io::Result<Option<bool>> {
    let generation = slot["generation"]
        .as_u64()
        .ok_or_else(|| invalid("Missing generation"))?;
    let claimed = slot
        .get("storageClaimed")
        .map(|v| v.as_bool().ok_or_else(|| invalid("Invalid storage claim")))
        .transpose()?;
    match slot["removal"].as_str() {
        Some("purged") if claimed != Some(true) => Ok(Some(false)),
        Some("installed" | "removed") => Ok(claimed.or((generation != 0).then_some(true))),
        _ => Err(invalid("Invalid application storage state")),
    }
}

fn app_roots(
    root: &Path,
    installations: &Value,
    pending: Option<&str>,
) -> io::Result<BTreeMap<u32, PathBuf>> {
    checked_app_roots(root, installations, pending, false)
}

fn checked_app_roots(
    root: &Path,
    installations: &Value,
    pending: Option<&str>,
    portable: bool,
) -> io::Result<BTreeMap<u32, PathBuf>> {
    let mut slots = BTreeMap::new();
    for (id, slot) in installations
        .as_object()
        .ok_or_else(|| invalid("Invalid backup inventory"))?
    {
        let uid = slot["uid"]
            .as_u64()
            .filter(|u| (20000..=59999).contains(u))
            .ok_or_else(|| invalid("Invalid backup UID"))? as u32;
        if !portable && (slot["databaseProvisioned"] != false || !slot["written"].is_null()) {
            return Err(invalid("Application database recovery is unavailable"));
        }
        if slots
            .insert(uid, (storage_requirement(slot)?, id, slot))
            .is_some()
        {
            return Err(invalid("Duplicate installation UID"));
        }
    }
    let mut roots = BTreeMap::new();
    let entries = match fs::symlink_metadata(root) {
        Ok(m) if m.is_dir() && m.uid() == 0 && m.mode() & 0o7022 == 0 => Some(fs::read_dir(root)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        _ => return Err(invalid("Unsafe apps directory")),
    };
    for entry in entries.into_iter().flatten() {
        let entry = entry?;
        let name = entry.file_name();
        let uid = name
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|u| {
                u.to_string().as_str() == name
                    && slots
                        .get(u)
                        .is_some_and(|(claim, _, _)| *claim != Some(false))
            })
            .ok_or_else(|| invalid("Untracked installation data"))?;
        let root = entry.path();
        let (_, id, slot) = slots[&uid];
        let meta = fs::symlink_metadata(&root)?;
        if !meta.is_dir() || meta.uid() != 0 || meta.gid() != uid || meta.mode() & 0o7777 != 0o710 {
            return Err(invalid("Unsafe installation directory"));
        }
        for member in fs::read_dir(&root)? {
            let member = member?;
            if pending.is_some_and(|name| member.file_name() == name) {
                files::check_staging(&member.path())?;
                continue;
            }
            if portable && slot["databaseProvisioned"] == true {
                if member.file_name() == "database-password" {
                    let info = fs::symlink_metadata(member.path())?;
                    if !info.is_file()
                        || info.uid() != 0
                        || info.gid() != 0
                        || info.nlink() != 1
                        || !matches!(info.mode() & 0o7777, 0o400 | 0o600)
                    {
                        return Err(invalid("Unsafe application database password file"));
                    }
                    continue;
                }
                if pending.is_some() && portable::abandoned_credential(&member, uid)? {
                    continue;
                }
            }
            if member.file_name() != "data"
                && member.file_name() != ".provision.lock"
                && member.file_name() != ".manager-owner"
            {
                return Err(invalid("Unsupported installation storage"));
            }
        }
        let owner = root.join(".manager-owner");
        let owner_meta = fs::symlink_metadata(&owner)?;
        let app = slot["appId"]
            .as_str()
            .ok_or_else(|| invalid("Missing application identity"))?;
        if !owner_meta.is_file()
            || owner_meta.uid() != 0
            || owner_meta.nlink() != 1
            || owner_meta.mode() & 0o7777 != 0o400
            || read_file(&owner, 256)? != format!("{app}\n{id}\n").as_bytes()
        {
            return Err(invalid("Unverified application storage owner"));
        }
        let data = root.join("data");
        match fs::symlink_metadata(&data) {
            Ok(meta)
                if meta.is_dir()
                    && meta.uid() == uid
                    && meta.gid() == uid
                    && meta.mode() & 0o7777 == 0o700 => {}
            Err(error) if pending.is_some() && error.kind() == io::ErrorKind::NotFound => (),
            Ok(_) => return Err(invalid("Unsafe installation data directory")),
            Err(error) => return Err(error),
        }
        roots.insert(uid, data);
    }
    if !(portable && pending.is_some())
        && slots
            .iter()
            .any(|(uid, (claim, _, _))| *claim == Some(true) && !roots.contains_key(uid))
    {
        return Err(invalid("Provisioned application data is missing"));
    }
    Ok(roots)
}

pub(crate) fn valid_portable_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn validate_snapshot(snapshot: &Snapshot) -> io::Result<()> {
    let slots = snapshot
        .installations
        .as_object()
        .ok_or_else(|| invalid("Missing app inventory"))?;
    if snapshot.format_version != 1 || slots.is_empty() || slots.len() > 256 {
        return Err(invalid("Invalid app snapshot"));
    }
    let mut uids = BTreeSet::new();
    for slot in slots.values() {
        let uid = slot["uid"]
            .as_u64()
            .filter(|uid| (20000..=59999).contains(uid))
            .ok_or_else(|| invalid("Invalid app snapshot UID"))? as u32;
        let claimed = storage_requirement(slot)?;
        if !uids.insert(uid)
            || slot
                .get("authorityRecorded")
                .is_some_and(|v| !v.is_boolean())
            || slot
                .get("providerDependenciesUnknown")
                .is_some_and(|v| !v.is_boolean())
            || slot.get("desiredRunning").is_some_and(|v| !v.is_boolean())
            || slot["databaseProvisioned"] != false
            || !slot["written"].is_null()
            || claimed.is_some_and(|was_claimed| was_claimed != snapshot.data.contains_key(&uid))
        {
            return Err(invalid("Invalid app snapshot storage"));
        }
    }
    let mut budget = files::Budget::default();
    for (uid, entries) in &snapshot.data {
        if !uids.contains(uid) {
            return Err(invalid("Unexpected app snapshot UID"));
        }
        files::validate(entries, &mut budget)?;
    }
    Ok(())
}

fn compatible_inventory(snapshot: &mut Snapshot, inventory: &Value) -> io::Result<bool> {
    for (id, slot) in snapshot
        .installations
        .as_object_mut()
        .ok_or_else(|| invalid("Missing snapshot inventory"))?
    {
        slot.as_object_mut()
            .ok_or_else(|| invalid("Invalid snapshot installation"))?
            .remove("providerDependenciesUnknown");
        if slot.get("authorityRecorded").is_none()
            && inventory[id].get("authorityRecorded").is_some()
        {
            slot["authorityRecorded"] =
                Value::Bool(slot["generation"].as_u64().is_some_and(|n| n > 0));
        }
        if slot.get("storageClaimed").is_none() && inventory[id].get("storageClaimed").is_some() {
            let uid = slot["uid"]
                .as_u64()
                .ok_or_else(|| invalid("Missing snapshot UID"))? as u32;
            slot["storageClaimed"] = Value::Bool(snapshot.data.contains_key(&uid));
        }
        // An operator may have started or stopped the same release since capture.
        if slot["desiredRunning"].is_boolean() && inventory[id]["desiredRunning"].is_boolean() {
            slot["desiredRunning"] = inventory[id]["desiredRunning"].clone();
        }
        let current = &inventory[id]["generation"];
        if slot["generation"]
            .as_u64()
            .zip(current.as_u64())
            .is_some_and(|(old, new)| new >= old && (old == 0) == (new == 0))
        {
            slot["generation"] = current.clone();
        }
    }
    Ok(snapshot.installations == *inventory)
}

fn process(args: &[String]) -> io::Result<()> {
    if let [action, path] = args {
        match action.as_str() {
            "inspect" => {
                return validate_snapshot(&serde_json::from_slice(&read_file(
                    Path::new(path),
                    MAX_ARCHIVE as u64,
                )?)?);
            }
            "inspect-portable" => return portable::inspect(Path::new(path)),
            _ => {}
        }
    }
    if unsafe { libc::geteuid() } != 0 {
        return Err(invalid("Application backup requires maintenance ownership"));
    }
    match args {
        [action] if action == "capture-portable" => return portable::capture(),
        [action, path] if matches!(action.as_str(), "verify-portable" | "restore-portable") => {
            return portable::recover(Path::new(path), action == "restore-portable");
        }
        _ => {}
    }
    let mut snapshot_input = match args {
        [action, path] if matches!(action.as_str(), "verify" | "restore") => {
            let bytes = read_file(Path::new(path), MAX_ARCHIVE as u64)?;
            let stage = format!(".app-restore-{}", digest(&bytes));
            let snapshot: Snapshot = serde_json::from_slice(&bytes)?;
            validate_snapshot(&snapshot)?;
            Some((stage, snapshot))
        }
        _ => None,
    };
    let config = Installer::appliance_override();
    let (_guard, inventory) = app_manager::backup_inventory(
        config.as_deref(),
        snapshot_input
            .as_mut()
            .map(|(_, snapshot)| &mut snapshot.installations),
    )?;
    let roots = app_roots(
        Path::new(APPS),
        &inventory,
        snapshot_input.as_ref().map(|(name, _)| name.as_str()),
    )?;
    let empty = inventory.as_object().is_some_and(|map| map.is_empty());
    for uid in roots.keys() {
        appliance_process::verify_uid_stopped(*uid)?;
    }
    match args {
        [action] if action == "empty" && empty => Ok(()),
        [action] if action == "capture" => {
            if empty {
                return Ok(());
            }
            let mut data = BTreeMap::new();
            let mut budget = files::Budget::default();
            for (uid, path) in roots {
                data.insert(uid, files::capture(&path, uid, &mut budget)?);
            }
            let bytes = serde_json::to_vec(&Snapshot {
                format_version: 1,
                installations: inventory,
                data,
            })?;
            if bytes.len() > MAX_ARCHIVE {
                return Err(invalid("Application snapshot is too large"));
            }
            io::stdout().lock().write_all(&bytes)
        }
        [action, _] if matches!(action.as_str(), "verify" | "restore") => {
            let (stage, mut snapshot) =
                snapshot_input.ok_or_else(|| invalid("Missing app snapshot"))?;
            if empty
                || snapshot.format_version != 1
                || !compatible_inventory(&mut snapshot, &inventory)?
                || snapshot.data.keys().collect::<BTreeSet<_>>() != roots.keys().collect()
            {
                return Err(invalid(
                    "Snapshot requires the same installed applications and releases",
                ));
            }
            let plan = files::inspect_targets(&roots, &snapshot.data, &mut 0)?;
            if action == "restore" {
                for (uid, target) in plan {
                    files::restore(&roots[&uid], uid, &snapshot.data[&uid], &stage, target)?;
                }
            }
            Ok(())
        }
        _ => Err(invalid(
            "Backup format cannot represent the installed applications",
        )),
    }
}

pub fn run(args: impl Iterator<Item = String>) -> ExitCode {
    match process(&args.take(3).collect::<Vec<_>>()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("Application backup inventory, storage or release verification failed");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
#[path = "../tests/private/app_backup.rs"]
mod tests;
