use std::{
    fs::{self, File},
    io,
    os::{
        fd::{AsFd, AsRawFd, FromRawFd, RawFd},
        unix::{
            fs::{FileTypeExt, MetadataExt},
            net::UnixStream as StdUnixStream,
            process::CommandExt,
        },
    },
    path::Path,
    process::{ExitCode, ExitStatus, Stdio},
    time::Duration,
};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::{
    io::AsyncWriteExt,
    net::{UnixStream, unix::pipe::Receiver},
    process::{Child, ChildStdin, Command},
    time::{Instant, timeout},
};

use super::{
    LAUNCH_TIMEOUT, LaunchConfig,
    filesystem::{retain_inherited_lock, set_close_on_exec},
    resources::{Resources, app_rlimits},
};

const MAX_WATCHDOG_REQUEST_BYTES: usize = 24_576;
// Includes reaping the leader and all adopted descendants.
pub(crate) const DRAIN_CLEANUP_BUDGET: Duration = Duration::from_secs(8);
const APPLIANCE_APP_DRAIN: Duration = Duration::from_secs(2);

#[derive(Clone, Copy)]
pub(crate) enum StopMode {
    Immediate,
    Graceful,
    Appliance,
}

impl StopMode {
    pub(crate) fn signal(self) -> Option<u8> {
        match self {
            Self::Immediate => None,
            Self::Graceful => Some(b'g'),
            Self::Appliance => Some(b'a'),
        }
    }

    pub(crate) fn drain_time(self, manifest: Duration) -> Duration {
        match self {
            Self::Immediate => Duration::ZERO,
            Self::Graceful => manifest,
            Self::Appliance => manifest.min(APPLIANCE_APP_DRAIN),
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(super) struct LaunchDeadline(Duration);

impl LaunchDeadline {
    pub(super) fn from_instant(deadline: Instant) -> io::Result<Self> {
        // Sample the shared clock first so conversion can only shorten the
        // remaining lifetime. Both processes share this Linux time namespace.
        let sample = monotonic_now()?;
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or_else(|| io::Error::from_raw_os_error(libc::ETIMEDOUT))?;
        let absolute = sample
            .checked_add(remaining)
            .ok_or_else(|| io::Error::from_raw_os_error(libc::EOVERFLOW))?;
        Ok(Self(absolute))
    }

    fn require_live(self) -> io::Result<()> {
        if monotonic_now()? >= self.0 {
            return Err(io::Error::from_raw_os_error(libc::ETIMEDOUT));
        }
        Ok(())
    }
}

fn monotonic_now() -> io::Result<Duration> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: clock_gettime fills a live timespec and is async-signal-safe.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut time) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let invalid = |_| io::Error::from_raw_os_error(libc::EOVERFLOW);
    let seconds = u64::try_from(time.tv_sec).map_err(invalid)?;
    let nanos = u32::try_from(time.tv_nsec).map_err(invalid)?;
    Ok(Duration::new(seconds, nanos))
}

pub(super) enum ManagerPipe {
    Pipe(Receiver),
    Stream(UnixStream),
}

impl ManagerPipe {
    pub(super) fn open() -> io::Result<Self> {
        // SAFETY: geteuid has no pointer arguments or other preconditions.
        if unsafe { libc::geteuid() } != 0 {
            return Err(io::Error::other("App IPC requires the privileged manager"));
        }
        let file = File::from(io::stdin().as_fd().try_clone_to_owned()?);
        let metadata = file.metadata()?;
        if metadata.uid() == 0 && metadata.mode() & 0o077 == 0 && metadata.file_type().is_fifo() {
            return Ok(Self::Pipe(Receiver::from_file(file)?));
        }
        if metadata.file_type().is_socket() {
            let stream = StdUnixStream::from(std::os::fd::OwnedFd::from(file));
            stream.set_nonblocking(true)?;
            let stream = UnixStream::from_std(stream)?;
            if stream.peer_cred()?.uid() == 0 {
                return Ok(Self::Stream(stream));
            }
        }
        Err(io::Error::other(
            "App IPC requires a private root manager channel",
        ))
    }

    async fn read(&self, bytes: &mut [u8]) -> io::Result<usize> {
        loop {
            let result = match self {
                Self::Pipe(pipe) => {
                    pipe.readable().await?;
                    pipe.try_read(bytes)
                }
                Self::Stream(stream) => {
                    stream.readable().await?;
                    stream.try_read(bytes)
                }
            };
            match result {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                result => return result,
            }
        }
    }

    pub(super) async fn launch<T: DeserializeOwned>(&self, limit: usize) -> io::Result<T> {
        let error = || io::Error::other("Invalid manager launch request");
        let mut launch = Vec::new();
        let mut chunk = [0; 1024];
        loop {
            let count = self.read(&mut chunk).await?;
            if count == 0 || launch.len() + count > limit {
                return Err(error());
            }
            let chunk = &chunk[..count];
            launch.extend_from_slice(chunk);
            if let Some(newline) = chunk.iter().position(|byte| *byte == b'\n') {
                if newline != count - 1 {
                    return Err(error());
                }
                return serde_json::from_slice(&launch).map_err(|_| error());
            }
        }
    }

    pub(super) async fn stop_request(&self) -> StopMode {
        // EOF and unknown bytes revoke immediately, including when a supervisor dies.
        let mut byte = [0];
        match self.read(&mut byte).await {
            Ok(1) if byte[0] == b'g' => StopMode::Graceful,
            Ok(1) if byte[0] == b'a' => StopMode::Appliance,
            _ => StopMode::Immediate,
        }
    }

    pub(super) async fn revoked(&self) {
        while !matches!(self.stop_request().await, StopMode::Immediate) {}
    }

    pub(super) fn revocation_pending(&self) -> io::Result<bool> {
        let fd = match self {
            Self::Pipe(pipe) => pipe.as_raw_fd(),
            Self::Stream(stream) => stream.as_raw_fd(),
        };
        let mut byte = 0_u8;
        loop {
            // SAFETY: The channel owns this nonblocking FD and byte is valid
            // for the one-byte read. Check the kernel before reactor delivery.
            if unsafe { libc::read(fd, (&mut byte as *mut u8).cast(), 1) } >= 0 {
                return Ok(true);
            }
            let error = io::Error::last_os_error();
            match error.kind() {
                io::ErrorKind::WouldBlock => return Ok(false),
                io::ErrorKind::Interrupted => continue,
                _ => return Err(error),
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
struct WatchdogRequest<Config, Bootstrap> {
    config: Config,
    bootstrap: Bootstrap,
    lock_fd: RawFd,
    deadline: LaunchDeadline,
}

pub(super) struct Watchdog {
    child: Child,
    pipe: ChildStdin,
}

impl Watchdog {
    pub(super) async fn start(
        controller: &Path,
        config: &LaunchConfig,
        bootstrap: &str,
        lock: &File,
        stderr: Option<&File>,
        deadline: LaunchDeadline,
    ) -> io::Result<Self> {
        let lock_fd = lock.as_raw_fd();
        let stderr_fd = stderr.map(AsRawFd::as_raw_fd);
        let request = WatchdogRequest {
            config,
            bootstrap,
            lock_fd,
            deadline,
        };
        let mut frame = serde_json::to_vec(&request)
            .map_err(|_| io::Error::other("Unable to encode the app watchdog request"))?;
        frame.push(b'\n');
        if frame.len() > MAX_WATCHDOG_REQUEST_BYTES {
            return Err(io::Error::other("App watchdog request is too large"));
        }
        let mut command = Command::new(controller);
        command
            .arg("--app-ipc-watchdog")
            .env_remove(crate::config::CONTROLLER_TOKEN_FILE_ENV)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .process_group(0);
        // SAFETY: The broker holds the borrowed files across spawn; only this
        // forked child's descriptor flags change, using nonallocating syscalls.
        unsafe {
            command.as_std_mut().pre_exec(move || {
                set_close_on_exec(lock_fd, false)?;
                if let Some(fd) = stderr_fd {
                    set_close_on_exec(fd, false)?;
                }
                Ok(())
            });
        }
        deadline.require_live()?;
        let mut child = command.spawn()?;
        let mut pipe = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("Unable to open the app watchdog pipe"))?;
        pipe.write_all(&frame).await?;
        Ok(Self { child, pipe })
    }

    pub(super) async fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait().await
    }

    pub(super) async fn stop(
        self,
        mode: StopMode,
        drain: Duration,
        revoked: impl Future<Output = ()>,
    ) -> io::Result<()> {
        let Self {
            mut child,
            mut pipe,
        } = self;
        let control = async move {
            if let Some(signal) = mode.signal()
                && pipe.write_u8(signal).await.is_ok()
            {
                revoked.await;
            }
            // EOF forces cleanup if the manager dies during a requested grace period.
            drop(pipe);
        };
        let status = timeout(mode.drain_time(drain) + DRAIN_CLEANUP_BUDGET, async {
            tokio::select! {
                status = child.wait() => status,
                _ = control => timeout(DRAIN_CLEANUP_BUDGET, child.wait()).await?,
            }
        })
        .await??;
        app_exit(status)
    }
}

pub(super) fn take_stderr(fd: Option<RawFd>) -> io::Result<Option<File>> {
    let Some(fd) = fd else { return Ok(None) };
    // SAFETY: The launch pipe and root supervisor own the write end inherited
    // at this descriptor. F_GETFL checks that it is open before taking it.
    if fd < 3 || unsafe { libc::fcntl(fd, libc::F_GETFL) } & libc::O_ACCMODE != libc::O_WRONLY {
        return Err(io::Error::other("Invalid app stderr descriptor"));
    }
    set_close_on_exec(fd, true)?;
    // SAFETY: This process now owns the descriptor inherited from its supervisor.
    let file = unsafe { File::from_raw_fd(fd) };
    let metadata = file.metadata()?;
    if !metadata.file_type().is_fifo() || metadata.uid() != 0 || metadata.mode() & 0o077 != 0 {
        return Err(io::Error::other("Invalid app stderr pipe"));
    }
    Ok(Some(file))
}

/// Run the isolated process-group owner for one native app generation.
pub fn run_app_watchdog() -> ExitCode {
    let status = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|runtime| {
            let status = runtime.block_on(supervise_app_group());
            // The watchdog process exits here even if a background usage scan is in a syscall.
            runtime.shutdown_timeout(Duration::ZERO);
            status
        });
    if let Err(error) = status {
        eprintln!("Native app watchdog stopped: {error}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

async fn supervise_app_group() -> io::Result<()> {
    let manager = ManagerPipe::open()?;
    let launch: WatchdogRequest<LaunchConfig, String> =
        timeout(LAUNCH_TIMEOUT, manager.launch(MAX_WATCHDOG_REQUEST_BYTES)).await??;
    let _lock = retain_inherited_lock(launch.lock_fd)?;
    launch.config.validate()?;
    let stderr = take_stderr(launch.config.stderr_fd)?;
    // SAFETY: The watchdog owns one app group and adopts its orphaned descendants.
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if manager.revocation_pending()? {
        return Ok(());
    }
    let mut resources = Resources::prepare(&launch.config)
        .map_err(|error| io::Error::other(format!("App resource admission failed: {error}")))?;
    launch.deadline.require_live()?;
    if manager.revocation_pending()? {
        return Ok(());
    }
    let mut child = match start_child(&launch.config, launch.deadline, stderr.as_ref(), &resources)
    {
        Err(error) if resources.fall_back_from_attach(&error) => {
            if manager.revocation_pending()? {
                return Ok(());
            }
            launch.deadline.require_live()?;
            start_child(&launch.config, launch.deadline, stderr.as_ref(), &resources)?
        }
        result => result?,
    };
    drop(stderr);
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("App child has no process ID"))?;

    let bootstrap = async {
        timeout(
            LAUNCH_TIMEOUT,
            deliver_bootstrap(&mut child, launch.bootstrap.as_bytes()),
        )
        .await??;
        observe_exit(pid).await
    };
    let usage = resources.watch(pid);
    tokio::pin!(usage);
    let (mode, child_exited) = tokio::select! {
        biased;
        mode = manager.stop_request() => (mode, Ok(false)),
        result = &mut usage => (StopMode::Immediate, result.map(|()| false)),
        result = bootstrap => (StopMode::Immediate, result.map(|()| true)),
    };
    let grace = mode.drain_time(launch.config.drain_timeout());
    if !grace.is_zero() {
        signal_group(pid, libc::SIGTERM)?;
        tokio::select! {
            _ = manager.stop_request() => {},
            _ = &mut usage => {},
            _ = timeout(grace, observe_group_exit(pid)) => {},
        }
    }
    let status = stop_child(pid, &mut child).await?;
    timeout(Duration::from_secs(3), reap_descendants()).await??;
    if child_exited? {
        app_exit(status)?;
    }
    Ok(())
}

async fn reap_descendants() -> io::Result<()> {
    loop {
        // SAFETY: This watchdog has no children outside its app process tree.
        let result = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
        if result > 0 {
            continue;
        }
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ECHILD) {
                return Ok(());
            }
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn start_child(
    config: &LaunchConfig,
    deadline: LaunchDeadline,
    stderr: Option<&File>,
    resources: &Resources,
) -> io::Result<Child> {
    let mut command = Command::new(&config.executable);
    command
        .current_dir(&config.data_directory)
        .env_clear()
        .env("RENTNERPROXY_APP_BOOTSTRAP_FD", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(
            stderr
                .map(File::try_clone)
                .transpose()?
                .map_or_else(Stdio::null, Stdio::from),
        )
        .kill_on_drop(true)
        .process_group(0);
    if let Some(path) = &config.database_url_file {
        command.env("RENTNERPROXY_APP_DATABASE_URL_FILE", path);
    }
    let (gid, uid, parent) = (config.gid, config.uid, std::process::id());
    let process_limit = libc::rlim_t::from(config.process_limit.unwrap_or(64));
    let resources = resources.child();
    // SAFETY: Only async-signal-safe direct syscalls and stack-only setup run
    // between fork and exec. The child is single-threaded and owns its FD table.
    unsafe {
        command.as_std_mut().pre_exec(move || {
            resources.place()?;
            restrict_child(uid, gid, parent, process_limit)?;
            resources.scope_sockets()?;
            deadline.require_live()
        });
    }
    command.spawn()
}

async fn deliver_bootstrap(child: &mut Child, descriptor: &[u8]) -> io::Result<()> {
    let mut pipe = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("Unable to acquire private app bootstrap pipe"))?;
    pipe.write_all(descriptor).await?;
    pipe.shutdown().await
}

async fn observe_exit(pid: u32) -> io::Result<()> {
    while !has_exited(pid)? {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Ok(())
}

async fn observe_group_exit(leader: u32) {
    while !has_exited(leader).is_ok_and(|exited| exited) || !descendants_retired(leader) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn descendants_retired(leader: u32) -> bool {
    // This current-thread subreaper adopts the remaining process trees once the
    // leader exits. No other thread reaps them. Keep the leader unreaped to
    // reserve the process-group ID for the final signal.
    let Ok(children) = fs::read_to_string("/proc/thread-self/children") else {
        return false;
    };
    let mut empty = true;
    for pid in children.split_ascii_whitespace() {
        let Ok(pid) = pid.parse::<i32>() else {
            return false;
        };
        if pid > 0 && pid as u32 != leader {
            empty = false;
            // SAFETY: Reap only an exited child of this thread. A live child
            // keeps its chance to finish until the grace deadline.
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) };
        }
    }
    empty
}

pub(crate) fn has_exited(pid: u32) -> io::Result<bool> {
    let mut information = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
    // SAFETY: waitid writes a siginfo_t. WNOWAIT retains the child PID until
    // the process group has been stopped and the Tokio handle reaps it.
    let outcome = unsafe {
        libc::waitid(
            libc::P_PID,
            pid,
            information.as_mut_ptr(),
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if outcome != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: With WNOHANG, Linux either fills in the exited child or leaves
    // si_pid at zero. The waitid event is always a child-status event.
    Ok(unsafe { information.assume_init().si_pid() } != 0)
}

fn signal_group(pid: u32, signal: libc::c_int) -> io::Result<()> {
    let group = i32::try_from(pid).map_err(io::Error::other)?;
    // SAFETY: The original PID is still reserved since the child was not reaped.
    // process_group(0) assigned its PID as the group and the filter bars escape.
    if unsafe { libc::kill(-group, signal) } != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error);
        }
    }
    Ok(())
}

async fn stop_child(pid: u32, child: &mut Child) -> io::Result<ExitStatus> {
    signal_group(pid, libc::SIGKILL)?;
    timeout(Duration::from_secs(3), child.wait()).await?
}

pub(super) fn app_exit(status: ExitStatus) -> io::Result<()> {
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other("Native app process exited unsuccessfully"))
    }
}

pub(crate) fn restrict_child(
    uid: u32,
    gid: u32,
    parent: u32,
    process_limit: libc::rlim_t,
) -> io::Result<()> {
    // SAFETY: close_range only marks inherited descriptors for closure on exec.
    // Standard input/output/error are deliberately assigned by the command.
    if unsafe {
        libc::syscall(
            libc::SYS_close_range,
            3_u32,
            u32::MAX,
            libc::CLOSE_RANGE_CLOEXEC,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: Null is valid with a group count of zero. Credentials are changed
    // only in the forked child. The direct syscalls avoid threaded libc wrappers.
    if unsafe {
        libc::syscall(
            libc::SYS_setgroups,
            0_usize,
            std::ptr::null::<libc::gid_t>(),
        ) != 0
            || libc::syscall(libc::SYS_setresgid, gid, gid, gid) != 0
            || libc::syscall(libc::SYS_setresuid, uid, uid, uid) != 0
            || libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
            || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
    } {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: These calls have no pointer arguments. Check the parent after
    // setting the death signal to cover parent exit during setup.
    if unsafe { libc::getppid() } as u32 != parent {
        return Err(io::Error::from_raw_os_error(libc::ECHILD));
    }
    let processes = libc::rlimit {
        rlim_cur: process_limit,
        rlim_max: process_limit,
    };
    // SAFETY: setrlimit reads an initialized rlimit while it is live.
    if unsafe { libc::setrlimit(libc::RLIMIT_NPROC, &processes) } != 0 {
        return Err(io::Error::last_os_error());
    }
    app_rlimits()?;
    // SAFETY: umask only affects the child process.
    unsafe { libc::umask(0o077) };
    restrict_sockets()
}

fn restrict_sockets() -> io::Result<()> {
    // Linux seccomp_data offsets for the syscall number, architecture and first
    // argument. Both supported native architectures are little-endian.
    const NR: u32 = 0;
    const ARCH: u32 = 4;
    const ARG0: u32 = 16;
    const ARG1: u32 = 24;
    #[cfg(target_arch = "x86_64")]
    const NATIVE_ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "aarch64")]
    const NATIVE_ARCH: u32 = 0xc000_00b7;
    const DENY: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;

    let mut filter = [
        load(ARCH),
        jump(libc::BPF_JEQ, NATIVE_ARCH, 1, 0),
        ret(libc::SECCOMP_RET_KILL_PROCESS),
        load(NR),
        // Reject compatibility-ABI syscall numbers before interpreting any args.
        jump(libc::BPF_JGE, 0x4000_0000, 0, 1),
        ret(DENY),
        jump(libc::BPF_JEQ, libc::SYS_prctl as u32, 0, 6),
        load(ARG0),
        jump(libc::BPF_JEQ, libc::PR_SET_DUMPABLE as u32, 0, 3),
        load(ARG1),
        jump(libc::BPF_JEQ, 0, 1, 0),
        ret(DENY),
        ret(libc::SECCOMP_RET_ALLOW),
        jump(libc::BPF_JEQ, libc::SYS_io_uring_setup as u32, 7, 0),
        jump(libc::BPF_JEQ, libc::SYS_setsid as u32, 6, 0),
        jump(libc::BPF_JEQ, libc::SYS_setpgid as u32, 5, 0),
        jump(libc::BPF_JEQ, libc::SYS_socket as u32, 1, 0),
        jump(libc::BPF_JEQ, libc::SYS_socketpair as u32, 0, 2),
        load(ARG0),
        jump(libc::BPF_JEQ, libc::AF_UNIX as u32, 0, 1),
        ret(libc::SECCOMP_RET_ALLOW),
        ret(DENY),
    ];
    let program = libc::sock_fprog {
        len: filter.len() as u16,
        filter: filter.as_mut_ptr(),
    };
    // SAFETY: The kernel copies the valid BPF program and its initialized array
    // during this call. Both remain live until the call returns.
    if unsafe {
        libc::prctl(
            libc::PR_SET_SECCOMP,
            libc::SECCOMP_MODE_FILTER,
            &program,
            0,
            0,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

const fn load(offset: u32) -> libc::sock_filter {
    libc::sock_filter {
        code: (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16,
        jt: 0,
        jf: 0,
        k: offset,
    }
}

const fn jump(operator: u32, comparison: u32, yes: u8, no: u8) -> libc::sock_filter {
    libc::sock_filter {
        code: (libc::BPF_JMP | operator | libc::BPF_K) as u16,
        jt: yes,
        jf: no,
        k: comparison,
    }
}

const fn ret(value: u32) -> libc::sock_filter {
    libc::sock_filter {
        code: (libc::BPF_RET | libc::BPF_K) as u16,
        jt: 0,
        jf: 0,
        k: value,
    }
}
