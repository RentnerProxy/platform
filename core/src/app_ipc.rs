pub(crate) mod filesystem;
pub(crate) mod gateway;
mod lease;
mod process;
mod provision;
mod resources;
pub(crate) mod wire_json;

use std::{
    env, io,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::Duration,
};

use aws_lc_rs::{digest, rand};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hyper::header::HeaderValue;
use serde::{Deserialize, Serialize};
use tokio::time::{timeout, timeout_at};

use crate::app_install::is_record_id as record_id;
pub use process::run_app_watchdog;
pub(crate) use process::{DRAIN_CLEANUP_BUDGET, StopMode, has_exited, restrict_child};
pub(crate) use provision::existing_database_password;
pub use provision::run_app_provision;

pub(crate) const APP_ROOT: &str = "/run/rentnerproxy/apps";
const GATEWAY_SOCKET: &str = "/run/rentnerproxy/app-api/web.sock";
pub(crate) const WEB_UID: u32 = 10002;
const PROFILE: &str = "rentnerproxy-linux-v1";
/// The protocol version this platform advertises in the bootstrap descriptor and the platform
/// context. Apps may report any `1.x.y` version up to it that their manifest range admits.
const VERSION: &str = rentnerproxy_app_contracts::PROTOCOL_VERSION;
/// The provider API version of registrations. It is a wire version of its own and does not
/// move with the protocol version.
const PROVIDER_VERSION: &str = "1.0.0";
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(10);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const PROVIDER_PROFILES: [&str; 6] = [
    "monitoring",
    "docker-discovery",
    "load-balancer",
    "dns",
    "oidc",
    "crowdsec",
];

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NegotiatedVersions {
    app_protocol: String,
    platform_api: String,
    ui_bridge: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LaunchConfig {
    app_id: String,
    installation_id: String,
    generation: u64,
    uid: u32,
    gid: u32,
    executable: PathBuf,
    data_directory: PathBuf,
    database_url_file: Option<PathBuf>,
    runtime_profile: String,
    app_protocol: String,
    platform_api: String,
    ui_bridge: Option<String>,
    startup_timeout_ms: Option<u64>,
    drain_timeout_ms: Option<u64>,
    stderr_fd: Option<std::os::fd::RawFd>,
    #[serde(rename = "memoryMiB")]
    memory_mib: Option<u32>,
    process_limit: Option<u8>,
    /// The versions the manager negotiated for this app, which must lie inside its ranges.
    negotiated: NegotiatedVersions,
    /// Provider profiles the signed manifest declares; absent means none.
    #[serde(default)]
    providers: Vec<String>,
}

impl LaunchConfig {
    fn validate(&self) -> io::Result<()> {
        if self.runtime_profile != PROFILE
            || !supports_version(&self.app_protocol)
            || !supports_version(&self.platform_api)
            || self
                .ui_bridge
                .as_deref()
                .is_some_and(|range| !supports_version(range))
            || !admitted_by(&self.negotiated.app_protocol, &self.app_protocol)
            || !admitted_by(&self.negotiated.platform_api, &self.platform_api)
            || match (&self.negotiated.ui_bridge, &self.ui_bridge) {
                (Some(version), Some(range)) => !admitted_by(version, range),
                (Some(_), None) => true,
                // A manifest range without a UI negotiates no bridge version.
                (None, _) => false,
            }
        {
            return Err(io::Error::other(
                "Unsupported app runtime profile or protocol range",
            ));
        }
        let app_id_valid = self
            .app_id
            .split_once('.')
            .is_some_and(|(namespace, app)| valid_slug(namespace, 32) && valid_slug(app, 64));
        if !app_id_valid
            || !record_id(&self.installation_id)
            || !(1..=9_007_199_254_740_991).contains(&self.generation)
            || !(20_000..=59_999).contains(&self.uid)
            || self.gid != self.uid
            || self
                .process_limit
                .is_some_and(|limit| !(1..=64).contains(&limit))
            || self
                .startup_timeout_ms
                .is_some_and(|milliseconds| !(100..=120_000).contains(&milliseconds))
            || self
                .drain_timeout_ms
                .is_some_and(|milliseconds| !(100..=120_000).contains(&milliseconds))
            || self
                .memory_mib
                .is_some_and(|memory| !(16..=16_384).contains(&memory))
        {
            return Err(io::Error::other("Invalid app launch identity"));
        }
        if !valid_provider_profiles(&self.providers) {
            return Err(io::Error::other("Invalid app provider profiles"));
        }
        filesystem::validate_child_paths(self)
    }

    fn drain_timeout(&self) -> Duration {
        self.drain_timeout_ms
            .map_or(Duration::ZERO, Duration::from_millis)
    }
}

fn valid_provider_profiles(profiles: &[String]) -> bool {
    profiles.len() <= PROVIDER_PROFILES.len()
        && profiles.iter().enumerate().all(|(index, profile)| {
            PROVIDER_PROFILES.contains(&profile.as_str()) && !profiles[..index].contains(profile)
        })
}

fn valid_slug(value: &str, max: usize) -> bool {
    let bytes = value.as_bytes();
    bytes.len() <= max
        && bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes
            .last()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

type Version = (u32, u32, u32);

/// A canonical `major.minor.patch` version: numbers without leading zeros and of at most six
/// digits, the form the manifest contract admits.
fn parse_version(text: &str) -> Option<Version> {
    fn number(part: &str) -> Option<u32> {
        let canonical = part.len() <= 6
            && !part.is_empty()
            && part.bytes().all(|byte| byte.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'));
        if canonical { part.parse().ok() } else { None }
    }
    let mut parts = text.split('.');
    let version = (
        number(parts.next()?)?,
        number(parts.next()?)?,
        number(parts.next()?)?,
    );
    parts.next().is_none().then_some(version)
}

/// Split a manifest range of the form `>=MIN <MAX`.
fn parse_range(range: &str) -> Option<(Version, Version)> {
    let (min, max) = range.strip_prefix(">=")?.split_once(" <")?;
    Some((parse_version(min)?, parse_version(max)?))
}

/// Whether a manifest range may run on this platform: it names major 1, starts at or below the
/// advertised version and ends above its own start.
fn supports_version(range: &str) -> bool {
    let (Some((min, max)), Some(advertised)) = (parse_range(range), parse_version(VERSION)) else {
        return false;
    };
    min.0 == 1 && min <= advertised && min < max && (max.0 == 1 || max == (2, 0, 0))
}

/// Whether `version`, which the manager negotiated, is one this platform serves and the manifest
/// `range` admits: major 1, at most the advertised version and inside the range.
fn admitted_by(version: &str, range: &str) -> bool {
    let (Some(version), Some(advertised), Some((min, max))) = (
        parse_version(version),
        parse_version(VERSION),
        parse_range(range),
    ) else {
        return false;
    };
    version.0 == 1 && version <= advertised && min <= version && version < max
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Versions {
    app_protocol: String,
    platform_api: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ui_bridge: Option<String>,
}

/// The versions the bootstrap descriptor tells this app: what the manager negotiated from the
/// manifest with the shared contract rule, which validation checked against the ranges.
fn versions(config: &LaunchConfig) -> Versions {
    let negotiated = &config.negotiated;
    Versions {
        app_protocol: negotiated.app_protocol.clone(),
        platform_api: negotiated.platform_api.clone(),
        ui_bridge: negotiated.ui_bridge.clone(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap<'a> {
    format_version: u8,
    app_id: &'a str,
    installation_id: &'a str,
    generation: u64,
    runtime_profile: &'static str,
    versions: Versions,
    app_socket: &'a Path,
    core_socket: &'a Path,
    app_credential: &'a str,
    core_credential: &'a str,
}

fn credential() -> io::Result<String> {
    let mut entropy = [0; 32];
    rand::fill(&mut entropy).map_err(|_| io::Error::other("Unable to issue app credential"))?;
    Ok(URL_SAFE_NO_PAD.encode(entropy))
}

/// Supervise one native installation generation on a private inherited manager pipe.
pub async fn run_app_ipc() -> ExitCode {
    if let Err(error) = run().await {
        eprintln!("App IPC stopped: {error}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

async fn run() -> io::Result<()> {
    let manager = process::ManagerPipe::open()?;
    let config: LaunchConfig = timeout(LAUNCH_TIMEOUT, manager.launch(8192)).await??;
    config.validate()?;
    let token_path = env::var_os(crate::config::CONTROLLER_TOKEN_FILE_ENV)
        .ok_or_else(|| io::Error::other("Missing protected controller token file"))?;
    let token = filesystem::bridge_authorization(Path::new(&token_path))?;
    let stop = async {
        tokio::select! {
            mode = manager.stop_request() => mode,
            _ = crate::shutdown::wait_for_shutdown() => StopMode::Appliance,
        }
    };
    let controller = env::current_exe()?;
    let paths = RuntimePaths {
        app_root: Path::new(APP_ROOT),
        gateway_socket: Path::new(GATEWAY_SOCKET),
        gateway_uid: WEB_UID,
        controller: &controller,
    };
    run_generation(config, paths, token, stop, manager.revoked()).await
}

struct RuntimePaths<'a> {
    app_root: &'a Path,
    gateway_socket: &'a Path,
    gateway_uid: u32,
    controller: &'a Path,
}

async fn run_generation(
    config: LaunchConfig,
    paths: RuntimePaths<'_>,
    token: HeaderValue,
    stop: impl Future<Output = StopMode>,
    revoked: impl Future<Output = ()>,
) -> io::Result<()> {
    let stderr = process::take_stderr(config.stderr_fd)?;
    let core_credential = credential()?;
    let mut app_credential = credential()?;
    while core_credential == app_credential {
        app_credential = credential()?;
    }
    let mut state = gateway::Generation::new(
        &config,
        digest::digest(&digest::SHA256, core_credential.as_bytes()),
        paths.gateway_socket.to_owned(),
        paths.gateway_uid,
        token,
    )?;
    tokio::pin!(stop);
    let deadline = tokio::select! {
        biased;
        _ = &mut stop => return Ok(()),
        initial = lease::check(&state) => initial?.ok_or_else(|| io::Error::other("App generation has no live lease"))?,
    };
    let launch_deadline = deadline.min(tokio::time::Instant::now() + LAUNCH_TIMEOUT);
    let (sockets, listener) = filesystem::GenerationSockets::bind(paths.app_root, &config)?;
    // The manager reaches the app for UI operations and for provider invocations.
    if config.ui_bridge.is_some() || !config.providers.is_empty() {
        state.set_app_target(
            sockets.app_socket.clone(),
            &app_credential,
            config.ui_bridge.is_some(),
        )?;
    }
    let state = Arc::new(state);
    let handoff_deadline = process::LaunchDeadline::from_instant(launch_deadline)?;
    let bootstrap = Bootstrap {
        format_version: 1,
        app_id: &config.app_id,
        installation_id: &config.installation_id,
        generation: config.generation,
        runtime_profile: PROFILE,
        versions: versions(&config),
        app_socket: &sockets.app_socket,
        core_socket: &sockets.core_socket,
        app_credential: &app_credential,
        core_credential: &core_credential,
    };
    let descriptor = serde_json::to_string(&bootstrap)
        .map_err(|_| io::Error::other("Unable to encode app bootstrap descriptor"))?;
    let mut watchdog = tokio::select! {
        biased;
        _ = &mut stop => return Ok(()),
        result = timeout_at(launch_deadline, process::Watchdog::start(paths.controller, &config, &descriptor, &sockets.lock, stderr.as_ref(), handoff_deadline)) => result??,
    };
    drop(stderr);

    let startup_timeout = config
        .startup_timeout_ms
        .map_or(STARTUP_TIMEOUT, Duration::from_millis);
    let mut ready = false;
    let (mode, child_exited) = tokio::select! {
        biased;
        mode = &mut stop => (mode, Ok(false)),
        _ = lease::maintain(&state, deadline) => (StopMode::Immediate, Ok(false)),
        result = watchdog.wait() => (StopMode::Immediate, result.and_then(process::app_exit).map(|()| true)),
        result = gateway::serve(listener, Arc::clone(&state)) => (StopMode::Immediate, result.map(|()| false)),
        result = announce_when_ready(&bootstrap, &state, &config, startup_timeout, &mut ready) => (StopMode::Immediate, result.map(|()| false)),
    };
    let stopped = watchdog.stop(mode, config.drain_timeout(), revoked).await;
    if child_exited? && !ready {
        return Err(io::Error::other("Native app exited before readiness"));
    }
    stopped
}

async fn announce_when_ready(
    bootstrap: &Bootstrap<'_>,
    state: &gateway::Generation,
    config: &LaunchConfig,
    startup_timeout: Duration,
    ready: &mut bool,
) -> io::Result<()> {
    // Readiness is announced only after the platform authority recorded the
    // app's validated provider registrations for exactly this generation.
    timeout(
        startup_timeout,
        gateway::app_ready(bootstrap, state, config.uid, &config.providers),
    )
    .await??;
    // The supervisor consumes this line. App stdout is discarded and stderr is buffered separately.
    use std::io::Write as _;
    writeln!(io::stdout().lock(), "ready")?;
    *ready = true;
    std::future::pending().await
}

#[cfg(test)]
#[path = "../tests/private/app_ipc.rs"]
mod tests;
