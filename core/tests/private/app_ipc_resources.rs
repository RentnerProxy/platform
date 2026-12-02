use super::*;

fn process_stat(pid: u32, group: u32, pages: u64) -> String {
    format!(
        "{pid} (fixture) worker) S 1 {group}{} 65536 {pages}",
        " 0".repeat(17)
    )
}

#[test]
fn memory_samples_only_charge_the_current_process_group() {
    let stat = process_stat(32, 25, 4);
    assert_eq!(resident_pages(stat.as_bytes(), 25), Some(4));
    assert_eq!(resident_pages(stat.as_bytes(), 26), None);
    assert_eq!(resident_pages(b"32 (incomplete", 25), None);
    assert_eq!(resident_pages(b"32 (worker) \xff", 25), None);
}

#[test]
fn resident_scan_enforces_the_group_budget_and_deadline() {
    let proc = tempfile::tempdir().unwrap();
    for (pid, group, pages) in [(31, 25, 3), (32, 25, 4), (33, 26, 900)] {
        let entry = proc.path().join(pid.to_string());
        fs::create_dir(&entry).unwrap();
        fs::write(entry.join("stat"), process_stat(pid, group, pages)).unwrap();
    }
    fs::create_dir(proc.path().join("34")).unwrap(); // Process exited before opening stat.
    fs::write(proc.path().join("version"), "fixture").unwrap();
    let deadline = Instant::now() + SCAN_BUDGET;

    assert!(scan_resident_memory(proc.path(), 25, 7, deadline).is_ok());
    assert_eq!(
        scan_resident_memory(proc.path(), 25, 6, deadline)
            .unwrap_err()
            .to_string(),
        "App memory budget exceeded"
    );
    assert_eq!(
        scan_resident_memory(proc.path(), 25, 7, Instant::now())
            .unwrap_err()
            .to_string(),
        "App resource usage scan timed out"
    );
}

#[test]
fn resident_scan_propagates_unexpected_proc_errors() {
    let proc = tempfile::tempdir().unwrap();
    fs::write(proc.path().join("31"), []).unwrap();
    let deadline = Instant::now() + SCAN_BUDGET;
    assert_eq!(
        scan_resident_memory(proc.path(), 25, 7, deadline)
            .unwrap_err()
            .raw_os_error(),
        Some(libc::ENOTDIR)
    );

    fs::remove_file(proc.path().join("31")).unwrap();
    fs::create_dir_all(proc.path().join("31/stat")).unwrap();
    assert_eq!(
        scan_resident_memory(proc.path(), 25, 7, deadline)
            .unwrap_err()
            .raw_os_error(),
        Some(libc::EISDIR)
    );
    assert!(process_disappeared(&io::Error::from_raw_os_error(
        libc::ESRCH
    )));
}

#[test]
fn memory_cgroup_configures_only_its_controls_and_cleans_up_on_failure() {
    let fixture = tempfile::tempdir().unwrap();
    let parent = File::open(fixture.path()).unwrap();
    let failed = MemoryCgroup::create_below(&parent, "generation".to_owned(), MIB);
    assert!(matches!(failed, Err(error) if error.kind() == io::ErrorKind::NotFound));
    let generation = fixture.path().join("generation");
    assert!(!generation.exists());

    fs::create_dir(&generation).unwrap();
    for name in ["memory.max", "memory.oom.group", "cgroup.procs"] {
        fs::write(generation.join(name), []).unwrap();
    }
    let directory = File::open(&generation).unwrap();
    configure_memory_cgroup(&directory, MIB).unwrap();
    assert_eq!(
        fs::read_to_string(generation.join("memory.max")).unwrap(),
        MIB.to_string()
    );
    assert_eq!(
        fs::read_to_string(generation.join("memory.oom.group")).unwrap(),
        "1"
    );

    let swap = generation.join("memory.swap.max");
    fs::write(&swap, []).unwrap();
    configure_memory_cgroup(&directory, MIB).unwrap();
    assert_eq!(fs::read_to_string(&swap).unwrap(), "0");
    fs::remove_file(&swap).unwrap();
    fs::create_dir(&swap).unwrap();
    assert_eq!(
        configure_memory_cgroup(&directory, MIB)
            .unwrap_err()
            .raw_os_error(),
        Some(libc::EISDIR)
    );
}

#[test]
fn cgroup_attach_only_falls_back_after_a_refusal() {
    let fixture = tempfile::tempdir().unwrap();
    let parent = Dir::open_ambient_dir(fixture.path(), cap_std::ambient_authority()).unwrap();
    parent.create_dir("generation").unwrap();
    let membership = fixture.path().join("membership");
    fs::write(&membership, []).unwrap();
    let mut resources = Resources {
        memory: MIB,
        data: Arc::new(parent.try_clone().unwrap()),
        cgroup: Some(MemoryCgroup {
            parent,
            name: "generation".to_owned(),
            procs: File::open(&membership).unwrap(),
        }),
        socket_scope: None,
    };
    assert!(!resources.fall_back_from_attach(&io::Error::from_raw_os_error(libc::EIO)));
    let refusal = resources.child().place().unwrap_err();
    assert_eq!(refusal.raw_os_error(), Some(CGROUP_ATTACH_FAILED));
    let group = resources.cgroup.as_mut().unwrap();
    group.procs = OpenOptions::new().write(true).open(&membership).unwrap();
    resources.child().place().unwrap();
    resources.child().scope_sockets().unwrap();
    assert_eq!(fs::read(&membership).unwrap(), b"0");

    assert!(resources.fall_back_from_attach(&refusal));
    assert!(!fixture.path().join("generation").exists());
    assert!(resources.child().cgroup.is_none());
    assert!(!resources.fall_back_from_attach(&refusal));
}

#[test]
fn data_budget_rejects_excessive_depth_and_expired_scans() {
    let data = tempfile::tempdir().unwrap();
    let directory = Dir::open_ambient_dir(data.path(), cap_std::ambient_authority()).unwrap();
    directory.create_dir("nested").unwrap();
    let mut budget = DiskBudget::new(Instant::now() + SCAN_BUDGET);
    assert_eq!(
        budget.scan(&directory, DATA_DEPTH).unwrap_err().to_string(),
        "App data directory budget exceeded"
    );
    let mut budget = DiskBudget::new(Instant::now());
    assert_eq!(
        budget.scan(&directory, 0).unwrap_err().to_string(),
        "App resource usage scan timed out"
    );
}
