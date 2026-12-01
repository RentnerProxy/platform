use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
        unix::fs::OpenOptionsExt,
    },
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use cap_fs_ext::DirExt;
use cap_std::fs::{Dir, MetadataExt};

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
const CGROUP_ROOT: &str = "/sys/fs/cgroup";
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
    directory: PathBuf,
    procs: File,
}

impl MemoryCgroup {
    fn create(uid: u32, generation: u64, memory: u64) -> io::Result<Self> {
        let identity = fs::read_to_string("/proc/self/cgroup")?;
        let parent = delegated_parent(Path::new(CGROUP_ROOT), &identity)
            .ok_or_else(|| io::Error::other("No delegated app memory controller"))?;
        let directory = parent.join(format!("rentnerproxy-app-{uid}-{generation}"));
        fs::create_dir(&directory)?;
        let configure = || {
            fs::write(directory.join("memory.max"), memory.to_string())?;
            let swap = directory.join("memory.swap.max");
            if swap.is_file() {
                fs::write(swap, b"0")?;
            }
            fs::write(directory.join("memory.oom.group"), b"1")?;
            OpenOptions::new()
                .write(true)
                .open(directory.join("cgroup.procs"))
        };
        match configure() {
            Ok(procs) => Ok(Self { directory, procs }),
            Err(error) => {
                let _ = fs::remove_dir(directory);
                Err(error)
            }
        }
    }
}

impl Drop for MemoryCgroup {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.directory);
    }
}

fn delegated_parent(root: &Path, identity: &str) -> Option<PathBuf> {
    let path = Path::new(identity.lines().find_map(|line| line.strip_prefix("0::"))?)
        .strip_prefix("/")
        .ok()?;
    if path
        .components()
        .any(|entry| !matches!(entry, Component::Normal(_)))
    {
        return None;
    }
    let current = root.join(path);
    // Stay below the management cgroup and all of its inherited limits.
    let controllers = fs::read_to_string(current.join("cgroup.subtree_control")).ok()?;
    controllers
        .split_ascii_whitespace()
        .any(|name| name == "memory")
        .then_some(current)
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
}

impl DiskBudget {
    fn new(deadline: Instant) -> Self {
        Self {
            entries: DATA_ENTRIES,
            bytes: DISK_LIMIT,
            deadline,
        }
    }

    fn scan(&mut self, directory: &Dir, depth: usize) -> io::Result<()> {
        let exceeded = || io::Error::other("App data directory budget exceeded");
        if depth > DATA_DEPTH {
            return Err(exceeded());
        }
        for entry in directory.entries()? {
            scan_time(self.deadline)?;
            self.entries = self.entries.checked_sub(1).ok_or_else(exceeded)?;
            let name = entry?.file_name();
            let metadata = match directory.symlink_metadata(&name) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            self.bytes = self
                .bytes
                .checked_sub(metadata.blocks().saturating_mul(512))
                .ok_or_else(exceeded)?;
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
            }
        }
        Ok(())
    }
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
    fn uses_only_the_current_management_cgroup() {
        let fixture = tempfile::tempdir().unwrap();
        let parent = fixture.path().join("delegated");
        fs::create_dir_all(parent.join("manager")).unwrap();
        fs::write(parent.join("cgroup.subtree_control"), "cpu memory\n").unwrap();
        assert!(delegated_parent(fixture.path(), "0::/delegated/manager\n").is_none());
        assert_eq!(
            delegated_parent(fixture.path(), "0::/delegated\n"),
            Some(parent)
        );
        assert!(delegated_parent(fixture.path(), "0::/missing\n").is_none());
    }

    #[test]
    fn data_budget_counts_storage_without_following_symlinks() {
        let data = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        fs::write(other.path().join("outside"), [1; 8192]).unwrap();
        symlink(other.path(), data.path().join("reference")).unwrap();
        let directory = Dir::open_ambient_dir(data.path(), cap_std::ambient_authority()).unwrap();
        let deadline = Instant::now() + SCAN_BUDGET;
        let budget = |bytes| DiskBudget {
            entries: 2,
            bytes,
            deadline,
        };
        assert!(budget(4096).scan(&directory, 0).is_ok());

        fs::write(data.path().join("app-data"), [2; 8192]).unwrap();
        assert!(budget(4096).scan(&directory, 0).is_err());
        assert!(budget(DISK_LIMIT).scan(&directory, 0).is_ok());
        fs::write(data.path().join("extra"), []).unwrap();
        assert!(budget(DISK_LIMIT).scan(&directory, 0).is_err());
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
