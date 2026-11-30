use super::select_version;

#[test]
fn release_build_version_is_preserved() {
    assert_eq!(
        select_version(Some("1.2.3-rc.1+build.42")),
        "1.2.3-rc.1+build.42"
    );
    assert_eq!(select_version(Some("  1.2.3\n")), "1.2.3");
}

#[test]
fn missing_or_empty_build_version_is_marked_as_development() {
    for build_version in [None, Some(""), Some(" \t\n")] {
        assert_eq!(
            select_version(build_version),
            concat!(env!("CARGO_PKG_VERSION"), "-dev")
        );
    }
}

#[test]
fn image_identity_supplies_the_version_after_compilation() {
    use super::{image_version, read_identity};
    let identity =
        r#"{"imageId":null,"revision":"5a1702ee","version":"dev-5a1702ee0553","buildSha256":"ab"}"#;
    assert_eq!(
        image_version(Some(identity)).as_deref(),
        Some("dev-5a1702ee0553")
    );
    assert_eq!(
        image_version(Some(r#"{"version":" 1.2.3-rc.1+build.42 "}"#)).as_deref(),
        Some("1.2.3-rc.1+build.42")
    );
    // No identity, an image built without a version, or anything unexpected leaves the choice to
    // the compiled fallback.
    for identity in [
        None,
        Some(r#"{"version":"development"}"#),
        Some(r#"{"version":""}"#),
        Some(r#"{"version":"1.2.3 <script>"}"#),
        Some(r#"{"version":7}"#),
        Some("not json"),
    ] {
        assert_eq!(image_version(identity), None, "{identity:?}");
    }
    let long = format!(r#"{{"version":"{}"}}"#, "1".repeat(129));
    assert_eq!(image_version(Some(&long)), None);

    let directory =
        std::env::temp_dir().join(format!("rentnerproxy-version-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("backup-source.json");
    std::fs::write(&path, identity).unwrap();
    assert_eq!(read_identity(&path).as_deref(), Some(identity));
    std::fs::write(&path, " ".repeat(4097)).unwrap();
    assert_eq!(read_identity(&path), None);
    assert_eq!(read_identity(&directory.join("missing.json")), None);
    std::fs::remove_dir_all(&directory).unwrap();
}
