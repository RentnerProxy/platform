use std::{
    ffi::CString,
    fs::{File, OpenOptions},
    io::{self, Read},
    mem::MaybeUninit,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::OpenOptionsExt},
    },
    path::{Component, Path},
};

const ROOT: &str = "/sys/fs/cgroup";
// Opt-in from the trusted launcher: the configured domain owns all app-wide
// controls, including cgroup BPF. Its manager leaf has no independent policies.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
pub(crate) const DELEGATION_ENV: &str = "RENTNERPROXY_APP_CGROUP_DELEGATION";

fn invalid_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid cgroup-v2 path")
}

pub(crate) fn unified_path(identity: &str) -> io::Result<&Path> {
    let path = identity
        .strip_prefix("0::")
        .and_then(|line| line.strip_suffix('\n'))
        .ok_or_else(invalid_path)?;
    let path = Path::new(path);
    relative_path(path)?;
    Ok(path)
}

fn relative_path(path: &Path) -> io::Result<&Path> {
    let relative = path.strip_prefix("/").map_err(|_| invalid_path())?;
    let canonical = std::iter::once(Component::RootDir)
        .chain(relative.components())
        .collect::<std::path::PathBuf>();
    if path.as_os_str() != canonical.as_os_str()
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        || path.as_os_str().as_bytes().iter().any(u8::is_ascii_control)
    {
        return Err(invalid_path());
    }
    Ok(relative)
}

pub(crate) fn open_root() -> io::Result<File> {
    let root = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(ROOT)?;
    let mut stat = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: fstatfs fills the provided buffer on a successful call.
    if unsafe { libc::fstatfs(root.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: The successful call initialized the structure.
    if i128::from(unsafe { stat.assume_init() }.f_type) != i128::from(libc::CGROUP2_SUPER_MAGIC) {
        return Err(invalid_path());
    }
    Ok(root)
}

pub(crate) fn open_directory(root: &File, path: &Path) -> io::Result<File> {
    let relative = relative_path(path)?;
    if relative.as_os_str().is_empty() {
        return root.try_clone();
    }
    open_below(root, relative, libc::O_RDONLY | libc::O_DIRECTORY)
}

pub(crate) fn open_control(directory: &File, name: &str, flags: i32) -> io::Result<File> {
    open_below(directory, Path::new(name), flags)
}

pub(crate) fn read_control(directory: &File, name: &str, limit: u64) -> io::Result<String> {
    let file = open_control(directory, name, libc::O_RDONLY)?;
    let mut contents = String::new();
    let size = file.take(limit + 1).read_to_string(&mut contents)?;
    if size as u64 > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Cgroup-v2 control file is too large",
        ));
    }
    Ok(contents)
}

fn open_below(directory: &File, relative: &Path, flags: i32) -> io::Result<File> {
    let name = CString::new(relative.as_os_str().as_bytes()).map_err(|_| invalid_path())?;
    // SAFETY: open_how has only integer fields, including a zero mode for existing files.
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (flags | libc::O_CLOEXEC | libc::O_NOFOLLOW) as u64;
    how.resolve = libc::RESOLVE_BENEATH | libc::RESOLVE_NO_SYMLINKS | libc::RESOLVE_NO_XDEV;
    // SAFETY: The directory, pathname and fully initialized arguments live through the call.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            directory.as_raw_fd(),
            name.as_ptr(),
            &how,
            std::mem::size_of_val(&how),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: openat2 returned a new owned file descriptor.
    Ok(unsafe { File::from_raw_fd(fd as i32) })
}

#[cfg(test)]
#[test]
fn accepts_only_a_canonical_unified_cgroup_namespace_path() {
    for (identity, expected) in [("0::/\n", "/"), ("0::/apps/manager\n", "/apps/manager")] {
        assert_eq!(unified_path(identity).unwrap(), Path::new(expected));
    }
    for identity in [
        "5:memory:/\n",
        "0::/\n5:memory:/\n",
        "0::/\n0::/another\n",
        "0::relative\n",
        "0:://apps\n",
        "0::/apps/./manager\n",
        "0::/apps/../manager\n",
        "0::/apps/manager/\n",
    ] {
        assert!(unified_path(identity).is_err(), "{identity:?}");
    }
}

#[cfg(test)]
#[path = "../tests/private/cgroup_v2.rs"]
mod tests;
