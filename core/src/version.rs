use serde::Deserialize;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::OnceLock;

/// The image writes its build identity here, read-only, after the controller was compiled, so a
/// new version string does not invalidate the controller's compile layer.
const IMAGE_IDENTITY: &str = "/usr/share/rentnerproxy/backup-source.json";
const MAX_IDENTITY_BYTES: u64 = 4096;
const MAX_VERSION_LENGTH: usize = 128;

/// The version this controller reports: the image's build version, a version compiled in, or the
/// crate version marked as development.
pub(crate) fn version() -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| {
        image_version(read_identity(Path::new(IMAGE_IDENTITY)).as_deref())
            .unwrap_or_else(|| select_version(option_env!("RENTNERPROXY_BUILD_VERSION")).to_owned())
    })
}

fn read_identity(path: &Path) -> Option<String> {
    let mut text = String::new();
    File::open(path)
        .ok()?
        .take(MAX_IDENTITY_BYTES + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() as u64 <= MAX_IDENTITY_BYTES).then_some(text)
}

/// The build version recorded in the image identity; an image built without one says
/// `development`, which leaves the choice to the compiled fallback.
fn image_version(identity: Option<&str>) -> Option<String> {
    #[derive(Deserialize)]
    struct Identity {
        version: String,
    }
    let Identity { version } = serde_json::from_str(identity?).ok()?;
    let version = version.trim();
    let valid = !version.is_empty()
        && version.len() <= MAX_VERSION_LENGTH
        && version
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._+-".contains(character));
    (valid && version != "development").then(|| version.to_owned())
}

fn select_version(build_version: Option<&str>) -> &str {
    build_version
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .unwrap_or(concat!(env!("CARGO_PKG_VERSION"), "-dev"))
}

#[cfg(test)]
#[path = "../tests/private/build_version.rs"]
mod tests;
