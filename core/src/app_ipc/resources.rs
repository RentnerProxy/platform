use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
        unix::fs::OpenOptionsExt,
    },
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use crate::cgroup_v2;
use cap_fs_ext::DirExt;
use cap_std::fs::{Dir, Metadata, MetadataExt};

const MIB: u64 = 1024 * 1024;
// JavaScriptCore can reserve a 64 GiB cage with a 64 GiB alignment window,
// plus executable and heap mappings. Linux counts writable reservations
// against RLIMIT_DATA even when their pages have not been touched.
const VIRTUAL_RESERVATION_HEADROOM: u64 = 160 * 1024 * MIB;
const FILE_MAPPING_HEADROOM: u64 = 256 * MIB;
const FILE_LIMIT: u64 = 128 * MIB;
const DESCRIPTOR_LIMIT: u64 = 128;
const DISK_LIMIT: u64 = 512 * MIB;
const DATA_ENTRIES: usize = 16_384;
const DATA_DEPTH: usize = 64;
const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const SCAN_BUDGET: Duration = Duration::from_secs(2);
const CGROUP_CONTROL_BYTES: u64 = 4096;
const CGROUP_MEMBERSHIP_BYTES: u64 = 1_048_576;
const MANAGER_CGROUP: &str = "rentnerproxy-manager";
// Distinguish a fork-time attach refusal from errors starting the executable.
const CGROUP_ATTACH_FAILED: i32 = libc::EXDEV;

pub(super) struct Resources {
    memory: u64,
    data: Arc<Dir>,
    cgroup: Option<MemoryCgroup>,
    socket_scope: Option<OwnedFd>,
}

pub(super) struct ChildResources {
    memory: u64,
    cgroup: Option<RawFd>,
    scope: Option<RawFd>,
}

impl Resources {
    pub(super) fn prepare(config: &super::LaunchConfig) -> io::Result<Self> {
        exclude_app_mappings_from_core_dumps()?;
        let memory = u64::from(config.memory_mib.unwrap_or(128)) * MIB;
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&config.data_directory)?;
        Ok(Self {
            memory,
            data: Arc::new(Dir::from_std_file(directory)),
            cgroup: MemoryCgroup::create(config.uid, config.generation, memory).ok(),
            socket_scope: socket_scope()?,
        })
    }

    pub(super) fn child(&self) -> ChildResources {
        ChildResources {
            memory: self.memory,
            cgroup: self.cgroup.as_ref().map(|group| group.procs.as_raw_fd()),
            scope: self.socket_scope.as_ref().map(AsRawFd::as_raw_fd),
        }
    }

    pub(super) fn fall_back_from_attach(&mut self, error: &io::Error) -> bool {
        error.raw_os_error() == Some(CGROUP_ATTACH_FAILED) && self.cgroup.take().is_some()
    }

    pub(super) async fn watch(&self, process_group: u32) -> io::Result<()> {
        let memory = self.cgroup.is_none().then_some(self.memory);
        loop {
            let data = Arc::clone(&self.data);
            let deadline = Instant::now() + SCAN_BUDGET;
            let scan = tokio::task::spawn_blocking(move || {
                if let Some(limit) = memory {
                    check_memory(process_group, limit, deadline)?;
                }
                DiskBudget::new(deadline).scan(&data, 0)
            });
            tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), scan).await???;
            tokio::time::sleep(SAMPLE_INTERVAL).await;
        }
    }
}

fn exclude_app_mappings_from_core_dumps() -> io::Result<()> {
    // The generation watchdog owns this process setting. The app inherits it
    // across fork and exec, including when a host uses root-only crash reporting.
    match OpenOptions::new()
        .write(true)
        .open("/proc/self/coredump_filter")
    {
        Ok(mut filter) => filter.write_all(b"0\n"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

impl ChildResources {
    pub(super) fn place(&self) -> io::Result<()> {
        if let Some(fd) = self.cgroup {
            // SAFETY: The parent retains the cgroup.procs file through spawn.
            // Writing PID zero moves only this forked process.
            if unsafe { libc::write(fd, b"0".as_ptr().cast(), 1) } != 1 {
                return Err(io::Error::from_raw_os_error(CGROUP_ATTACH_FAILED));
            }
        } else {
            // These limits bound virtual mappings. The watchdog applies the
            // signed resident budget to the entire process group.
            let data_limit = self.memory + VIRTUAL_RESERVATION_HEADROOM;
            lower_rlimits(&[
                (libc::RLIMIT_AS, data_limit + FILE_MAPPING_HEADROOM),
                (libc::RLIMIT_DATA, data_limit),
            ])?;
        }
        Ok(())
    }

    pub(super) fn scope_sockets(&self) -> io::Result<()> {
        if let Some(fd) = self.scope {
            // SAFETY: The launcher holds this Landlock ruleset descriptor.
            if unsafe { libc::syscall(libc::SYS_landlock_restrict_self, fd, 0) } != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }
}

struct MemoryCgroup {
    parent: Dir,
    name: String,
    procs: File,
}

impl MemoryCgroup {
    fn create(uid: u32, generation: u64, memory: u64) -> io::Result<Self> {
        let identity = fs::read_to_string("/proc/self/cgroup")?;
        let current = cgroup_v2::unified_path(&identity)?;
        let root = cgroup_v2::open_root()?;
        let delegation = std::env::var_os(cgroup_v2::DELEGATION_ENV);
        let parent = delegated_parent(
            &root,
            current,
            delegation.as_deref().map(Path::new),
            std::process::id(),
        )
        .ok_or_else(|| io::Error::other("No delegated app memory controller"))?;
        let parent_dir = Dir::from_std_file(parent.try_clone()?);
        let name = format!("rentnerproxy-app-{uid}-{generation}");
        parent_dir.create_dir(&name)?;
        let configure = || {
            let directory = cgroup_v2::open_directory(&parent, &Path::new("/").join(&name))?;
            cgroup_v2::open_control(&directory, "memory.max", libc::O_WRONLY)?
                .write_all(memory.to_string().as_bytes())?;
            match cgroup_v2::open_control(&directory, "memory.swap.max", libc::O_WRONLY) {
                Ok(mut swap) => swap.write_all(b"0")?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            cgroup_v2::open_control(&directory, "memory.oom.group", libc::O_WRONLY)?
                .write_all(b"1")?;
            cgroup_v2::open_control(&directory, "cgroup.procs", libc::O_WRONLY)
        };
        match configure() {
            Ok(procs) => Ok(Self {
                parent: parent_dir,
                name,
                procs,
            }),
            Err(error) => {
                let _ = parent_dir.remove_dir(&name);
                Err(error)
            }
        }
    }
}

impl Drop for MemoryCgroup {
    fn drop(&mut self) {
        let _ = self.parent.remove_dir(&self.name);
    }
}

fn delegated_parent(
    root: &File,
    current: &Path,
    delegation: Option<&Path>,
    pid: u32,
) -> Option<File> {
    let leaf = cgroup_v2::open_directory(root, current).ok()?;
    let members = cgroup_v2::read_control(&leaf, "cgroup.procs", CGROUP_MEMBERSHIP_BYTES).ok()?;
    if !control_equals(&leaf, "cgroup.type", "domain", false)
        || !members
            .split_ascii_whitespace()
            .any(|member| member.parse::<u32>() == Ok(pid))
    {
        return None;
    }
    // The launcher opts in only for a dedicated parent with all app-wide
    // policies. Verify the manager leaf has no independent controller limits.
    if let Some(delegation) = delegation
        && current
            .file_name()
            .is_some_and(|name| name == MANAGER_CGROUP)
        && current
            .parent()
            .is_some_and(|parent| parent.as_os_str() == delegation.as_os_str())
        && let Ok(parent) = cgroup_v2::open_directory(root, delegation)
        && control_equals(&parent, "cgroup.type", "domain", false)
        && control_equals(&parent, "cgroup.procs", "", false)
        && control_equals(&parent, "cgroup.subtree_control", "memory", false)
        && neutral_manager_leaf(&leaf)
    {
        return Some(parent);
    }
    // Otherwise remain below the current cgroup and all of its limits.
    let controllers =
        cgroup_v2::read_control(&leaf, "cgroup.subtree_control", CGROUP_CONTROL_BYTES).ok()?;
    controllers
        .split_ascii_whitespace()
        .any(|name| name == "memory")
        .then_some(leaf)
}

fn neutral_manager_leaf(leaf: &File) -> bool {
    [
        ("cgroup.subtree_control", "", false),
        ("cgroup.freeze", "0", false),
        ("memory.max", "max", false),
        ("memory.high", "max", false),
        ("memory.oom.group", "0", false),
        ("memory.swap.max", "max", true),
        ("memory.swap.high", "max", true),
        ("memory.zswap.max", "max", true),
        ("memory.zswap.writeback", "1", true),
    ]
    .into_iter()
    .all(|(name, expected, optional)| control_equals(leaf, name, expected, optional))
}

fn control_equals(directory: &File, name: &str, expected: &str, optional: bool) -> bool {
    match cgroup_v2::read_control(directory, name, CGROUP_CONTROL_BYTES) {
        Ok(value) => value.trim() == expected,
        Err(error) => optional && error.kind() == io::ErrorKind::NotFound,
    }
}

pub(super) fn app_rlimits() -> io::Result<()> {
    lower_rlimits(&[
        (libc::RLIMIT_NOFILE, DESCRIPTOR_LIMIT),
        (libc::RLIMIT_FSIZE, FILE_LIMIT),
        (libc::RLIMIT_CORE, 0),
    ])?;
    // SAFETY: This changes only the forked child's process attribute.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

// Linux uses different resource argument types in glibc and musl.
#[cfg(target_env = "gnu")]
type RlimitResource = libc::__rlimit_resource_t;
#[cfg(not(target_env = "gnu"))]
type RlimitResource = libc::c_int;

fn lower_rlimits(limits: &[(RlimitResource, u64)]) -> io::Result<()> {
    for &(resource, ceiling) in limits {
        let mut current = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: The syscall fills the initialized buffer.
        if unsafe { libc::getrlimit(resource, &mut current) } != 0 {
            return Err(io::Error::last_os_error());
        }
        current.rlim_max = current.rlim_max.min(ceiling);
        current.rlim_cur = current.rlim_cur.min(current.rlim_max);
        // SAFETY: Only this forked child's existing limits are reduced.
        if unsafe { libc::setrlimit(resource, &current) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[repr(C)]
struct LandlockRuleset {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

fn socket_scope() -> io::Result<Option<OwnedFd>> {
    const CREATE_RULESET_VERSION: libc::c_uint = 1;
    const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1;
    // SAFETY: The version query takes a null attribute pointer and size zero.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<LandlockRuleset>(),
            0,
            CREATE_RULESET_VERSION,
        )
    };
    if abi < 6 {
        if abi < 0 {
            let error = io::Error::last_os_error();
            if !matches!(
                error.raw_os_error(),
                Some(libc::ENOSYS | libc::EOPNOTSUPP | libc::EPERM | libc::EINVAL)
            ) {
                return Err(error);
            }
        }
        return Ok(None);
    }
    let attrs = LandlockRuleset {
        handled_access_fs: 0,
        handled_access_net: 0,
        scoped: SCOPE_ABSTRACT_UNIX_SOCKET,
    };
    // SAFETY: The ABI version supports this initialized structure.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attrs,
            std::mem::size_of_val(&attrs),
            0,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: A successful ruleset creation returns a new owned descriptor.
    Ok(Some(unsafe { OwnedFd::from_raw_fd(fd as i32) }))
}

fn check_memory(group: u32, budget: u64, deadline: Instant) -> io::Result<()> {
    // SAFETY: sysconf has no pointer arguments.
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    let page_size = u64::try_from(page_size)
        .ok()
        .filter(|size| *size > 0)
        .ok_or_else(|| io::Error::other("Invalid process memory page size"))?;
    let mut remaining = budget / page_size;
    for entry in fs::read_dir("/proc")? {
        scan_time(deadline)?;
        let entry = entry?;
        if !entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.parse::<u32>().is_ok())
        {
            continue;
        }
        let stat = match File::open(entry.path().join("stat")) {
            Ok(file) => file,
            Err(error) if process_disappeared(&error) => continue,
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        if let Err(error) = stat.take(4096).read_to_end(&mut bytes) {
            if process_disappeared(&error) {
                continue;
            }
            return Err(error);
        }
        if let Some(pages) = resident_pages(&bytes, group) {
            remaining = remaining
                .checked_sub(pages)
                .ok_or_else(|| io::Error::other("App memory budget exceeded"))?;
        }
    }
    Ok(())
}

fn process_disappeared(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH)
}

fn resident_pages(stat: &[u8], group: u32) -> Option<u64> {
    let command_end = stat.iter().rposition(|byte| *byte == b')')?;
    let fields = std::str::from_utf8(&stat[command_end + 1..])
        .ok()?
        .split_ascii_whitespace();
    let mut fields = fields.skip(2);
    if fields.next()?.parse::<u32>().ok()? != group {
        return None;
    }
    fields.nth(18)?.parse().ok()
}

fn scan_time(deadline: Instant) -> io::Result<()> {
    if Instant::now() >= deadline {
        return Err(io::Error::other("App resource usage scan timed out"));
    }
    Ok(())
}

struct DiskBudget {
    entries: usize,
    bytes: u64,
    deadline: Instant,
    seen: HashSet<(u64, u64)>,
}

impl DiskBudget {
    fn new(deadline: Instant) -> Self {
        Self {
            entries: DATA_ENTRIES,
            bytes: DISK_LIMIT,
            deadline,
            seen: HashSet::new(),
        }
    }

    fn scan(&mut self, directory: &Dir, depth: usize) -> io::Result<()> {
        if depth > DATA_DEPTH {
            return Err(data_budget_exceeded());
        }
        if !self.charge(&directory.dir_metadata()?)? {
            return Ok(());
        }
        for entry in directory.entries()? {
            scan_time(self.deadline)?;
            self.entries = self
                .entries
                .checked_sub(1)
                .ok_or_else(data_budget_exceeded)?;
            let name = entry?.file_name();
            let metadata = match directory.symlink_metadata(&name) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            if metadata.is_dir() {
                match directory.open_dir_nofollow(name) {
                    Ok(child) => self.scan(&child, depth + 1)?,
                    Err(error)
                        if matches!(
                            error.raw_os_error(),
                            Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP)
                        ) => {}
                    Err(error) => return Err(error),
                }
            } else {
                self.charge(&metadata)?;
            }
        }
        Ok(())
    }

    fn charge(&mut self, metadata: &Metadata) -> io::Result<bool> {
        if !self.seen.insert((metadata.dev(), metadata.ino())) {
            return Ok(false);
        }
        self.bytes = self
            .bytes
            .checked_sub(metadata.blocks().saturating_mul(512))
            .ok_or_else(data_budget_exceeded)?;
        Ok(true)
    }
}

fn data_budget_exceeded() -> io::Error {
    io::Error::other("App data directory budget exceeded")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::{
        linux::net::SocketAddrExt,
        unix::{
            fs::symlink,
            net::{SocketAddr, UnixListener, UnixStream},
            process::CommandExt,
        },
    };

    const SOCKET_FIXTURE: &str = "RENTNERPROXY_TEST_SCOPED_SOCKET";

    #[test]
    fn memory_samples_only_charge_the_current_process_group() {
        let fields = [
            "S", "1", "25", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0",
            "0", "0", "0", "65536", "4",
        ];
        let stat = format!("32 (fixture worker) {}", fields.join(" "));
        assert_eq!(resident_pages(stat.as_bytes(), 25), Some(4));
        assert_eq!(resident_pages(stat.as_bytes(), 26), None);
    }

    #[test]
    fn uses_only_verified_current_or_explicit_parent_domains() {
        use std::os::unix::fs::MetadataExt as _;

        let fixture = tempfile::tempdir().unwrap();
        let root = File::open(fixture.path()).unwrap();
        let parent = fixture.path().join("delegated");
        let manager = parent.join(MANAGER_CGROUP);
        fs::create_dir_all(&manager).unwrap();
        for directory in [&parent, &manager] {
            fs::write(directory.join("cgroup.type"), "domain\n").unwrap();
            fs::write(directory.join("cgroup.procs"), "42\n").unwrap();
        }
        fs::write(parent.join("cgroup.subtree_control"), "cpu memory\n").unwrap();
        for (name, value) in [
            ("cgroup.subtree_control", ""),
            ("cgroup.freeze", "0"),
            ("memory.max", "max"),
            ("memory.high", "max"),
            ("memory.oom.group", "0"),
        ] {
            fs::write(manager.join(name), value).unwrap();
        }
        let current = Path::new("/delegated/rentnerproxy-manager");
        let configured = Path::new("/delegated");
        assert!(delegated_parent(&root, current, None, 42).is_none());
        assert!(delegated_parent(&root, current, Some(configured), 42).is_none());
        assert_eq!(
            delegated_parent(&root, configured, None, 42)
                .unwrap()
                .metadata()
                .unwrap()
                .ino(),
            fs::metadata(&parent).unwrap().ino()
        );
        fs::write(parent.join("cgroup.subtree_control"), "memory\n").unwrap();
        assert!(delegated_parent(&root, current, Some(configured), 42).is_none());
        fs::write(parent.join("cgroup.procs"), "").unwrap();
        assert_eq!(
            delegated_parent(&root, current, Some(configured), 42)
                .unwrap()
                .metadata()
                .unwrap()
                .ino(),
            fs::metadata(&parent).unwrap().ino()
        );
        assert!(delegated_parent(&root, current, Some(configured), 43).is_none());
        for path in [
            "/",
            "/missing",
            "delegated",
            "/delegated/.",
            "/delegated/..",
            "//delegated",
        ] {
            assert!(delegated_parent(&root, current, Some(Path::new(path)), 42).is_none());
        }
        for control in [
            "memory.max",
            "memory.high",
            "memory.swap.max",
            "memory.zswap.max",
        ] {
            fs::write(manager.join(control), "4096\n").unwrap();
            assert!(delegated_parent(&root, current, Some(configured), 42).is_none());
            fs::write(manager.join(control), "max\n").unwrap();
        }
        let moved = parent.join("real-manager");
        fs::rename(&manager, &moved).unwrap();
        symlink(moved, manager).unwrap();
        assert!(delegated_parent(&root, current, Some(configured), 42).is_none());
    }

    #[test]
    fn data_budget_counts_storage_without_following_symlinks() {
        let data = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        fs::write(other.path().join("outside"), [1; 8192]).unwrap();
        symlink(other.path(), data.path().join("reference")).unwrap();
        let directory = Dir::open_ambient_dir(data.path(), cap_std::ambient_authority()).unwrap();
        let deadline = Instant::now() + SCAN_BUDGET;
        let empty_tree = (directory.dir_metadata().unwrap().blocks()
            + directory.symlink_metadata("reference").unwrap().blocks())
            * 512;
        let budget = |bytes| DiskBudget {
            entries: 2,
            bytes,
            ..DiskBudget::new(deadline)
        };
        assert!(budget(empty_tree).scan(&directory, 0).is_ok());

        fs::write(data.path().join("app-data"), [2; 8192]).unwrap();
        assert!(budget(empty_tree).scan(&directory, 0).is_err());
        assert!(budget(DISK_LIMIT).scan(&directory, 0).is_ok());
        fs::write(data.path().join("extra"), []).unwrap();
        assert!(budget(DISK_LIMIT).scan(&directory, 0).is_err());
    }

    #[test]
    fn data_budget_charges_hard_links_and_moved_directories_once() {
        let data = tempfile::tempdir().unwrap();
        let original = data.path().join("original");
        let moved = data.path().join("moved");
        fs::create_dir(&original).unwrap();
        fs::write(original.join("storage"), [7; 8192]).unwrap();
        fs::hard_link(original.join("storage"), original.join("snapshot")).unwrap();
        let root = Dir::open_ambient_dir(data.path(), cap_std::ambient_authority()).unwrap();
        let original_directory = root.open_dir("original").unwrap();
        let allocated = (original_directory.dir_metadata().unwrap().blocks()
            + original_directory
                .symlink_metadata("storage")
                .unwrap()
                .blocks())
            * 512;
        let mut budget = DiskBudget {
            bytes: allocated,
            ..DiskBudget::new(Instant::now() + SCAN_BUDGET)
        };
        budget.scan(&original_directory, 0).unwrap();
        assert_eq!(budget.bytes, 0);
        assert_eq!(budget.entries, DATA_ENTRIES - 2);

        fs::rename(original, &moved).unwrap();
        budget.scan(&root.open_dir("moved").unwrap(), 0).unwrap();
        assert_eq!(budget.entries, DATA_ENTRIES - 2);

        root.create_dir("distinct").unwrap();
        fs::write(data.path().join("distinct/storage"), [8; 8192]).unwrap();
        assert!(budget.scan(&root.open_dir("distinct").unwrap(), 0).is_err());
    }

    #[test]
    fn abstract_socket_scope_leaves_filesystem_sockets_available() {
        let Some(ruleset) = socket_scope().unwrap() else {
            return;
        };
        let socket = format!("rentnerproxy-resource-test-{}", std::process::id());
        let _abstract =
            UnixListener::bind_addr(&SocketAddr::from_abstract_name(socket.as_bytes()).unwrap())
                .unwrap();
        let fixture = tempfile::tempdir().unwrap();
        let path = fixture.path().join("socket");
        let _pathname = UnixListener::bind(&path).unwrap();
        let resources = ChildResources {
            memory: 0,
            cgroup: None,
            scope: Some(ruleset.as_raw_fd()),
        };
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child
            .args([
                "--ignored",
                "--exact",
                "app_ipc::resources::tests::scoped_socket_client",
            ])
            .current_dir(fixture.path())
            .env(SOCKET_FIXTURE, socket);
        // SAFETY: Only direct syscalls run in the forked child before exec.
        unsafe {
            child.pre_exec(move || {
                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                resources.scope_sockets()
            });
        }
        assert!(child.status().unwrap().success());
    }

    #[test]
    #[ignore = "spawned inside the test's private socket scope"]
    fn scoped_socket_client() {
        let socket = std::env::var(SOCKET_FIXTURE).unwrap();
        let socket = SocketAddr::from_abstract_name(socket.as_bytes()).unwrap();
        assert_eq!(
            UnixStream::connect_addr(&socket).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        UnixStream::connect("socket").unwrap();
    }
}
