use std::{fs::FileTimes, os::unix::fs::symlink, time::Duration};

use super::*;

fn store() -> tempfile::TempDir {
    let store = tempfile::tempdir().unwrap();
    filesystem::directory(&store.path().join("archives"), 0o700).unwrap();
    filesystem::directory(&store.path().join("packages"), 0o711).unwrap();
    store
}

fn package(store: &Path, digest: &str) -> [PathBuf; 4] {
    let archives = store.join("archives");
    let packages = store.join("packages");
    let tree = packages.join(digest);
    fs::create_dir(&tree).unwrap();
    fs::write(tree.join("app.json"), b"{}").unwrap();
    let paths = [
        archives.join(digest),
        packages.join(format!(".verified-v1-{digest}.json")),
        packages.join(format!(".verified-v2-{digest}.json")),
    ];
    for path in &paths {
        fs::write(path, b"fixture").unwrap();
    }
    [paths[0].clone(), paths[1].clone(), paths[2].clone(), tree]
}

#[test]
fn removes_retired_artifacts_and_preserves_every_retained_digest() {
    let store = store();
    let old = "a".repeat(64);
    let active = "b".repeat(64);
    let shared = "c".repeat(64);
    let removed = package(store.path(), &old);
    let active_files = package(store.path(), &active);
    let shared_files = package(store.path(), &shared);
    prune(
        store.path(),
        &BTreeSet::from([active, shared.clone()]),
        &BTreeSet::from([old, shared]),
        None,
    )
    .unwrap();
    assert!(removed.iter().all(|path| !path.exists()));
    assert!(
        active_files
            .iter()
            .chain(&shared_files)
            .all(|path| path.exists())
    );
}

#[test]
fn sweeps_aged_orphans_without_touching_recent_artifacts_or_unknown_names() {
    let store = store();
    let aged = package(store.path(), &"a".repeat(64));
    let recent = package(store.path(), &"b".repeat(64));
    let unknown = store.path().join("packages/.verified-v3-fixture.json");
    fs::write(&unknown, b"fixture").unwrap();
    let cutoff = SystemTime::now() - Duration::from_secs(60);
    for path in &aged {
        fs::File::open(path)
            .unwrap()
            .set_times(FileTimes::new().set_modified(cutoff - Duration::from_secs(1)))
            .unwrap();
    }
    prune(
        store.path(),
        &BTreeSet::new(),
        &BTreeSet::new(),
        Some(cutoff),
    )
    .unwrap();
    assert!(aged.iter().all(|path| !path.exists()));
    assert!(recent.iter().all(|path| path.exists()));
    assert!(unknown.exists());
}

#[test]
fn an_unsafe_cache_entry_does_not_remove_its_siblings_or_follow_the_link() {
    let store = store();
    let outside = tempfile::tempdir().unwrap();
    let guard = outside.path().join("untouched");
    fs::write(&guard, b"fixture").unwrap();
    let digest = "a".repeat(64);
    let archive = store.path().join("archives").join(&digest);
    fs::write(&archive, b"fixture").unwrap();
    let tree = store.path().join("packages").join(&digest);
    symlink(outside.path(), &tree).unwrap();
    let collectable = package(store.path(), &"b".repeat(64));
    let error = prune(
        store.path(),
        &BTreeSet::new(),
        &BTreeSet::new(),
        Some(SystemTime::now()),
    )
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert!(archive.is_file());
    assert!(tree.is_symlink());
    assert!(guard.is_file());
    assert!(collectable.iter().all(|path| !path.exists()));
}
