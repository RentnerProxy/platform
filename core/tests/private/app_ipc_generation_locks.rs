use super::*;
use std::time::{Duration, Instant};

fn retry_lock<T>(mut check: impl FnMut() -> io::Result<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match check() {
            Ok(value) => return value,
            // A parallel test can briefly inherit an open descriptor before exec closes it.
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                std::thread::yield_now();
            }
            Err(error) => panic!("generation fixture lock: {error}"),
        }
    }
}

#[test]
fn retirement_keeps_inherited_generation_locks_and_retries_older_artifacts() {
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    let scratch = tempfile::tempdir_in("/run").unwrap();
    let app_root = scratch.path();
    let uid = 20_016;
    let parent = app_root.join(uid.to_string());
    retry_lock(|| create_checked_directory(&parent, uid, 0o710));
    let generation_dir = parent.join("1");
    let lock = retry_lock(|| lock_generation(&parent, &generation_dir, uid, 1));
    let inherited = lock.try_clone().unwrap();
    drop(lock);
    fs::create_dir(&generation_dir).unwrap();
    fs::set_permissions(&generation_dir, fs::Permissions::from_mode(0o700)).unwrap();
    let external = app_root.join("external");
    fs::write(&external, b"fixture").unwrap();
    unix_fs::symlink(&external, generation_dir.join("link")).unwrap();
    let identity = parent.join("identity");
    fs::write(&identity, b"fixture.hello\ninstallation\n").unwrap();
    let future = retry_lock(|| lock_generation(&parent, &parent.join("3"), uid, 3));
    drop(future);

    retire_generation_locks(app_root, uid, 1).unwrap();
    assert!(parent.join(".1.lock").exists());
    assert!(generation_dir.is_dir());

    let uid_lock = retry_lock(|| lock_uid_directory(&parent, uid));
    assert_eq!(
        lock_generation(&parent, &parent.join("2"), uid, 2)
            .unwrap_err()
            .kind(),
        io::ErrorKind::WouldBlock
    );
    drop(inherited);
    retire_generation_locks(app_root, uid, 2).unwrap();
    assert!(generation_dir.is_dir());
    drop(uid_lock);

    retry_lock(|| {
        retire_generation_locks(app_root, uid, 2)?;
        if parent.join(".1.lock").exists() {
            Err(io::Error::from(io::ErrorKind::WouldBlock))
        } else {
            Ok(())
        }
    });
    assert!(!generation_dir.exists());
    assert!(!parent.join(".1.lock").exists());
    assert!(parent.join(".3.lock").exists());
    assert!(identity.is_file());
    assert!(external.is_file());
}

#[test]
fn retirement_preserves_unmarked_generations_and_rejects_linked_locks() {
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    let scratch = tempfile::tempdir_in("/run").unwrap();
    let app_root = scratch.path();
    let uid = 20_017;
    let parent = app_root.join(uid.to_string());
    retry_lock(|| create_checked_directory(&parent, uid, 0o710));

    let dir = parent.join("1");
    DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let unmarked = parent.join(".1.lock");
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&unmarked)
        .unwrap();
    retire_generation_locks(app_root, uid, 1).unwrap();
    assert!(dir.is_dir());
    assert!(unmarked.is_file());

    fs::remove_dir(&dir).unwrap();
    retire_generation_locks(app_root, uid, 1).unwrap();
    assert!(!unmarked.exists());

    let guard = app_root.join("unrelated");
    fs::write(&guard, b"preserve").unwrap();
    let linked = parent.join(".2.lock");
    unix_fs::symlink(&guard, &linked).unwrap();
    assert!(retire_generation_locks(app_root, uid, 2).is_err());
    assert!(linked.is_symlink());
    assert_eq!(fs::read(guard).unwrap(), b"preserve");
}

#[test]
fn retirement_advances_past_a_full_batch_of_preserved_generations() {
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    let scratch = tempfile::tempdir_in("/run").unwrap();
    let app_root = scratch.path();
    let uid = 20_018;
    let parent = app_root.join(uid.to_string());
    retry_lock(|| create_checked_directory(&parent, uid, 0o710));

    let generation = MAX_OLDER_GENERATION_LOCKS_PER_STOP + 8;
    for existing in 8..generation {
        DirBuilder::new()
            .mode(0o700)
            .create(parent.join(existing.to_string()))
            .unwrap();
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(parent.join(format!(".{existing}.lock")))
            .unwrap();
        fs::write(parent.join(format!("unrelated-{existing}")), b"preserve").unwrap();
    }
    let older = parent.join(".1.lock");
    drop(retry_lock(|| {
        lock_generation(&parent, &parent.join("1"), uid, 1)
    }));
    let unrelated = parent.join("unrelated-8");
    let linked = parent.join(".4.lock");
    unix_fs::symlink(&unrelated, &linked).unwrap();
    let future = parent.join(format!(".{}.lock", generation + 1));
    drop(retry_lock(|| {
        lock_generation(
            &parent,
            &parent.join((generation + 1).to_string()),
            uid,
            generation + 1,
        )
    }));

    retire_generation_locks(app_root, uid, generation).unwrap();
    assert!(
        older.is_file(),
        "the first pass must stop at its scan budget"
    );
    assert!(
        retire_generation_locks(app_root, uid, generation).is_err(),
        "the second pass must reach and report the unsafe older lock"
    );
    assert!(
        !older.exists(),
        "an unsafe entry must not stall older cleanup"
    );
    for existing in 8..generation {
        assert!(parent.join(existing.to_string()).is_dir());
        assert!(parent.join(format!(".{existing}.lock")).is_file());
    }
    assert!(linked.is_symlink());
    assert!(future.is_file());
    assert_eq!(fs::read(unrelated).unwrap(), b"preserve");
}
