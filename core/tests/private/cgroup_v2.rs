use super::*;

#[test]
fn reads_controls_only_within_the_verified_directory_and_size_bound() {
    use std::{fs, os::unix::fs::symlink};

    let fixture = tempfile::tempdir().unwrap();
    let nested = fixture.path().join("nested");
    fs::create_dir(&nested).unwrap();
    fs::write(fixture.path().join("sibling"), "other").unwrap();
    fs::write(nested.join("memory.max"), "4096\n").unwrap();
    fs::write(nested.join("invalid"), [0xff]).unwrap();
    symlink("../sibling", nested.join("link")).unwrap();
    let root = File::open(fixture.path()).unwrap();
    let dir = open_directory(&root, Path::new("/nested")).unwrap();
    assert_eq!(read_control(&dir, "memory.max", 5).unwrap(), "4096\n");
    let oversize = read_control(&dir, "memory.max", 4).unwrap_err();
    assert_eq!(oversize.kind(), io::ErrorKind::InvalidData);
    assert_eq!(oversize.to_string(), "Cgroup-v2 control file is too large");
    assert_eq!(
        read_control(&dir, "invalid", 5).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    for name in ["link", "../sibling", "nul\0name"] {
        assert!(read_control(&dir, name, 5).is_err());
    }
}
