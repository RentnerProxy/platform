use super::{
    Files, ID, PIN, VERSION, bootstrap_catalog, digest, keys, manager, now, package,
    package_rejection::relink, refresh, update,
};
use crate::app_install::{Installer, PackageSource, catalog::CHECKPOINT};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use ed25519_dalek::{Signer, SigningKey, pkcs8::EncodePrivateKey};
use rentnerproxy_app_catalog::{
    ReadOptions, SigningKeys, UpdateOptions, read_catalog, update_catalog,
};
use serde_json::{Value, json};
use std::{fs, path::Path};
use time::Duration;

const ROOT_TWO: &str = "metadata/2.root.json";

fn signed_successor(expires: &str) -> Vec<u8> {
    let mut root: Value = serde_json::from_slice(PIN).unwrap();
    root["signed"]["version"] = 2.into();
    root["signed"]["expires"] = expires.into();
    sign_root(root)
}

fn sign_root(mut root: Value) -> Vec<u8> {
    // The test root's fields contain only ASCII and its compact JSON keys are sorted.
    let signed = serde_json::to_vec(&root["signed"]).unwrap();
    for (signature, seed) in root["signatures"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .zip([1, 2])
    {
        let key = SigningKey::from_bytes(&[seed; 32]);
        signature["sig"] = format!("{:x}", key.sign(&signed)).into();
    }
    serde_json::to_vec(&root).unwrap()
}

fn replace_online_key(root: &mut Value, role: &str, seed: u8) {
    let key_id = root["signed"]["roles"][role]["keyids"][0]
        .as_str()
        .unwrap()
        .to_owned();
    let public: String = SigningKey::from_bytes(&[seed; 32])
        .verifying_key()
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let descriptor =
        json!({"keytype": "ed25519", "scheme": "ed25519", "keyval": {"public": public}});
    let replacement = digest(&serde_json::to_vec(&descriptor).unwrap());
    let keys = root["signed"]["keys"].as_object_mut().unwrap();
    keys.remove(&key_id).unwrap();
    keys.insert(replacement.clone(), descriptor);
    root["signed"]["roles"][role]["keyids"] = json!([replacement]);
}

fn with_pin(directory: &Path, root: &[u8]) -> Installer {
    let mut installer = manager(directory);
    installer.pinned_root = root.to_vec();
    installer
}

fn document(release: Value) -> Value {
    json!({"formatVersion": 1, "revision": 2, "releases": [release], "revocations": [{
        "appId": ID, "version": "0.9.0", "revokedAt": "2026-11-01T12:00:00.000Z",
        "reason": "withdrawn"
    }]})
}

fn rotation(previous: &Files, successor: &[u8]) -> Files {
    rotate_with_keys(previous, successor, &keys())
}

fn rotate_with_keys(previous: &Files, successor: &[u8], keys: &SigningKeys) -> Files {
    let current = read_catalog(
        |name, _| Ok(previous.get(name).cloned()),
        PIN,
        ReadOptions {
            now: now(),
            allow_expired_roles: false,
            next_root: None,
            previous: None,
        },
    )
    .unwrap();
    let mut files = previous.clone();
    files.extend(
        update_catalog(
            &current,
            current.catalog_bytes(),
            keys,
            UpdateOptions {
                now: now(),
                next_root: Some(successor),
                icons: &Files::new(),
            },
        )
        .unwrap(),
    );
    files
}

#[test]
fn stored_successor_supports_staging_and_backup_across_a_bundled_root_change() {
    let store = tempfile::tempdir().unwrap();
    let fixture = tempfile::tempdir().unwrap();
    let (release, archive) = package(fixture.path());
    let archive_hash = digest(&archive);
    let mut files = bootstrap_catalog(PIN, &keys(), now()).unwrap();
    files.extend(update(&files, document(release), &Files::new()));
    let root = signed_successor("2028-11-01T00:00:00Z");
    let mut files = rotation(&files, &root);
    let previous = refresh(&manager(store.path()), &files, now()).unwrap();
    files.remove("metadata/1.root.json").unwrap();

    let installer = with_pin(store.path(), &root);
    let (_, retained) = installer.checkpoint().unwrap().unwrap();
    assert_eq!(retained.catalog_bytes(), previous.catalog_bytes());
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    assert!(installer.recovery_source().is_ok());

    let current = installer
        .refresh_in_background(|name, _| Ok(files.get(name).cloned()), now)
        .unwrap();
    let package = installer
        .prepare(&current, ID, VERSION, PackageSource::Catalog(None), |_| {
            Ok(archive.as_slice())
        })
        .unwrap();
    assert_eq!(package.catalog_revision, 2);
    let checkpoint = fs::read(store.path().join(CHECKPOINT)).unwrap();
    let saved: Value = serde_json::from_slice(&checkpoint).unwrap();
    assert_eq!(saved["pinSha256"], digest(&root));
    assert_eq!(saved["chainStartSha256"], digest(PIN));
    assert!(manager(store.path()).checkpoint().is_err());

    let mut different_mirror = files.clone();
    different_mirror.insert(ROOT_TWO.into(), signed_successor("2028-12-01T00:00:00Z"));
    assert!(refresh(&installer, &different_mirror, now()).is_err());
    assert_eq!(fs::read(store.path().join(CHECKPOINT)).unwrap(), checkpoint);

    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    {
        let source = installer.recovery_source().unwrap();
        assert_eq!(fs::read(source.checkpoint_path()).unwrap(), checkpoint);
        assert!(!source.listing().unwrap().omits(ID, VERSION, 2));
        assert!(source.listing().unwrap().omits(ID, "0.9.0", 2));
        assert_eq!(
            source
                .recover(ID, VERSION, &archive_hash)
                .unwrap()
                .catalog_revision,
            2
        );
    }
    #[cfg(not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )))]
    assert_eq!(
        installer
            .recover(ID, VERSION, &archive_hash)
            .unwrap()
            .catalog_revision,
        2
    );
}

#[test]
fn recovery_of_a_newer_v2_archive_retains_the_destinations_root_history() {
    let store = tempfile::tempdir().unwrap();
    let source_store = tempfile::tempdir().unwrap();
    let source_fixture = tempfile::tempdir().unwrap();
    let (release, _) = package(source_fixture.path());
    let former = bootstrap_catalog(PIN, &keys(), now()).unwrap();
    refresh(&manager(store.path()), &former, now()).unwrap();
    let root = signed_successor("2028-11-01T00:00:00Z");
    let mut rotated = rotation(&former, &root);
    let next = update(&rotated, document(release), &Files::new());
    rotated.remove("metadata/1.root.json").unwrap();
    let destination = with_pin(store.path(), &root);
    refresh(&destination, &rotated, now()).unwrap();

    rotated.extend(next);
    let source = with_pin(source_store.path(), &root);
    let expected = refresh(&source, &rotated, now()).unwrap();
    let archive_path = source_store.path().join(CHECKPOINT);
    let archive: Value = serde_json::from_slice(&fs::read(&archive_path).unwrap()).unwrap();
    assert!(archive.get("chainStartSha256").is_none());

    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    let restored = {
        let target = destination.prepare_recovery(&archive_path).unwrap();
        let listings = target.listings().unwrap();
        assert_eq!(listings.len(), 1);
        assert_eq!(listings[0].revision(), 2);
        assert!(!listings[0].omits(ID, VERSION, 2));
        target.publish().unwrap();
        store.path()
    };
    #[cfg(not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )))]
    let restored = {
        let (_, archived) = source.checkpoint().unwrap().unwrap();
        let (_, retained) = source
            .select_recovery_catalog(archived, &destination)
            .unwrap();
        assert!(retained.is_none());
        source_store.path()
    };
    let saved: Value =
        serde_json::from_slice(&fs::read(restored.join(CHECKPOINT)).unwrap()).unwrap();
    assert_eq!(saved["pinSha256"], digest(&root));
    assert_eq!(saved["chainStartSha256"], digest(PIN));
    let reopened = with_pin(restored, &root);
    let (_, catalog) = reopened.checkpoint().unwrap().unwrap();
    assert_eq!(catalog.catalog_bytes(), expected.catalog_bytes());
    assert!(manager(restored).checkpoint().is_err());
}

#[test]
fn recovery_advances_a_local_checkpoint_to_the_new_bundled_root() {
    let store = tempfile::tempdir().unwrap();
    let source_store = tempfile::tempdir().unwrap();
    let fixture = tempfile::tempdir().unwrap();
    let (release, _) = package(fixture.path());
    let initial = bootstrap_catalog(PIN, &keys(), now()).unwrap();
    refresh(&manager(store.path()), &initial, now()).unwrap();
    let path = store.path().join(CHECKPOINT);
    let local = fs::read(&path).unwrap();

    let root = signed_successor("2028-11-01T00:00:00Z");
    let destination = with_pin(store.path(), &root);
    let source = with_pin(source_store.path(), &root);
    let archive_path = source_store.path().join(CHECKPOINT);
    let mut files = rotation(&initial, &root);
    refresh(&manager(source_store.path()), &files, now()).unwrap();
    assert!(destination.checkpoint().is_err());
    let (_, archived) = source.checkpoint().unwrap().unwrap();
    assert!(
        source
            .select_recovery_catalog(archived, &destination)
            .is_err()
    );
    assert_eq!(fs::read(path).unwrap(), local);

    files.extend(update(&files, document(release), &Files::new()));
    refresh(&manager(source_store.path()), &files, now()).unwrap();
    let archived: Value = serde_json::from_slice(&fs::read(&archive_path).unwrap()).unwrap();
    assert_eq!(
        archived["files"]["metadata/1.root.json"],
        STANDARD.encode(PIN)
    );
    assert_eq!(archived["files"][ROOT_TWO], STANDARD.encode(&root));

    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    let restored = {
        let target = destination.prepare_recovery(&archive_path).unwrap();
        let listings = target.listings().unwrap();
        assert_eq!(listings.len(), 1);
        assert_eq!(listings[0].revision(), 2);
        assert!(!listings[0].omits(ID, VERSION, 2));
        target.publish().unwrap();
        store.path()
    };
    #[cfg(not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )))]
    let restored = {
        let (_, archived) = source.checkpoint().unwrap().unwrap();
        let (catalog, retained) = source
            .select_recovery_catalog(archived, &destination)
            .unwrap();
        assert!(retained.is_none());
        let current: Value = serde_json::from_slice(catalog.catalog_bytes()).unwrap();
        assert_eq!(current["revision"], 2);
        source_store.path()
    };
    let saved: Value =
        serde_json::from_slice(&fs::read(restored.join(CHECKPOINT)).unwrap()).unwrap();
    assert_eq!(saved["pinSha256"], digest(&root));
    assert_eq!(saved["chainStartSha256"], digest(PIN));
    assert!(with_pin(restored, &root).checkpoint().unwrap().is_some());
}

#[test]
fn refresh_proves_a_successor_online_and_rejects_loss_of_the_prior_floor() {
    let store = tempfile::tempdir().unwrap();
    let fixture = tempfile::tempdir().unwrap();
    let (release, _) = package(fixture.path());
    let document = document(release);
    let initial = bootstrap_catalog(PIN, &keys(), now()).unwrap();
    let mut former = initial.clone();
    former.extend(update(&initial, document.clone(), &Files::new()));
    refresh(&manager(store.path()), &former, now()).unwrap();
    let checkpoint = store.path().join(CHECKPOINT);
    let previous = fs::read(&checkpoint).unwrap();

    let root = signed_successor("2028-11-01T00:00:00Z");
    let installer = with_pin(store.path(), &root);
    assert!(installer.checkpoint().is_err());
    let rollback = rotation(&initial, &root);
    assert!(refresh(&installer, &rollback, now()).is_err());
    let rotated = rotation(&former, &root);
    let mut advanced = document;
    advanced["revision"] = 3.into();
    let write = update(&rotated, advanced.clone(), &Files::new());
    advanced["revocations"] = json!([]);
    let mut missing_revocation = rotated.clone();
    missing_revocation.extend(relink(
        &write,
        &serde_json::to_vec(&advanced).unwrap(),
        None,
    ));
    let error = refresh(&installer, &missing_revocation, now())
        .err()
        .unwrap();
    assert!(error.to_string().contains("accepted revocation"), "{error}");
    assert_eq!(fs::read(&checkpoint).unwrap(), previous);

    let mut committed = false;
    let newer = now() + Duration::seconds(1);
    let mut advanced = rotated.clone();
    advanced.extend(write);
    advanced.remove("metadata/1.root.json").unwrap();
    let raced = installer.refresh_in_background(
        |name, _| {
            if !committed {
                let _lock = installer.lock()?;
                refresh(&installer, &advanced, now())?;
                committed = true;
            }
            Ok(rotated.get(name).cloned())
        },
        || newer,
    );
    assert!(committed);
    assert!(raced.is_err());
    let (_, catalog) = installer.checkpoint().unwrap().unwrap();
    let current: Value = serde_json::from_slice(catalog.catalog_bytes()).unwrap();
    assert_eq!(current["revision"], 3);
    assert_eq!(current["revocations"][0]["version"], "0.9.0");
}

#[test]
fn reopening_a_reanchored_checkpoint_preserves_retired_key_assignments() {
    let store = tempfile::tempdir().unwrap();
    let former = bootstrap_catalog(PIN, &keys(), now()).unwrap();
    refresh(&manager(store.path()), &former, now()).unwrap();
    let mut successor: Value =
        serde_json::from_slice(&signed_successor("2028-11-01T00:00:00Z")).unwrap();
    // Reuse the catalog SDK's synthetic replacement timestamp fixture.
    replace_online_key(&mut successor, "timestamp", 92);
    let root = sign_root(successor.clone());
    let [targets, snapshot, timestamp] = [3, 4, 92].map(|seed| {
        SigningKey::from_bytes(&[seed; 32])
            .to_pkcs8_pem(Default::default())
            .unwrap()
    });
    let keys = SigningKeys::from_pem(&targets, &snapshot, &timestamp).unwrap();
    let mut files = rotate_with_keys(&former, &root, &keys);
    files.remove("metadata/1.root.json").unwrap();
    refresh(&with_pin(store.path(), &root), &files, now()).unwrap();
    let saved = fs::read(store.path().join(CHECKPOINT)).unwrap();

    successor["signed"]["version"] = 3.into();
    replace_online_key(&mut successor, "targets", 5);
    files.insert("metadata/3.root.json".into(), sign_root(successor));
    let reopened = with_pin(store.path(), &root);
    let error = refresh(&reopened, &files, now()).err().unwrap();
    assert!(
        error.to_string().contains("reassigns a key across roles"),
        "{error}"
    );
    assert_eq!(fs::read(store.path().join(CHECKPOINT)).unwrap(), saved);
}

#[test]
fn other_bundled_root_requires_exact_bytes_in_the_verified_chain() {
    let store = tempfile::tempdir().unwrap();
    let initial = bootstrap_catalog(PIN, &keys(), now()).unwrap();
    let first = signed_successor("2028-11-01T00:00:00Z");
    let other = signed_successor("2028-12-01T00:00:00Z");
    let files = rotation(&initial, &first);
    refresh(&manager(store.path()), &files, now()).unwrap();
    let path = store.path().join(CHECKPOINT);
    let mut saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["files"][ROOT_TWO], STANDARD.encode(&first));
    saved["files"]["metadata/4.root.json"] = STANDARD.encode(&other).into();
    let saved = serde_json::to_vec(&saved).unwrap();
    fs::write(&path, &saved).unwrap();

    let installer = with_pin(store.path(), &other);
    for result in [
        installer.checkpoint().map(drop),
        refresh(&installer, &files, now()).map(drop),
    ] {
        let error = result.unwrap_err();
        assert!(
            error.to_string().contains("not a verified successor"),
            "{error}"
        );
    }
    assert_eq!(fs::read(&path).unwrap(), saved);
}
