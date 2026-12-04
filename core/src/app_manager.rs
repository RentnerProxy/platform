mod catalog;
mod control;
mod crash_log;
mod database_watchdog;
mod gateway;
mod journal;
mod lifecycle;
mod migration;
pub(crate) mod portable_backup;
mod removal;
mod runtime;
mod service;
mod storage;
#[cfg(test)]
#[path = "../tests/private/app_manager.rs"]
mod tests;
mod ui;

use crate::app_install::{
    Installer, StagedPackage,
    grants::{self, ApprovedGrant, Decision},
};
use crate::app_ipc::StopMode;
use crate::appliance_process::{SCAN_BUDGET, uid_in_use, verify_uid_stopped};
use control::Command;
pub use control::run_app_control;
use gateway::{Gateway, identity, lease};
use journal::{Data, DataChange, Grant, Journal, RecoveryError, Release, Removal, Slot};
use runtime::Running;
use serde_json::{Value, json};
use service::Operation;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs::File,
    io,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio::{
    io::AsyncWriteExt,
    net::UnixStream,
    sync::{mpsc, watch},
    task::{Id, JoinError, JoinSet},
    time::{Instant, sleep, timeout, timeout_at},
};

const MAX_GENERATION: u64 = 9_007_199_254_740_991;
// The supervisor permits 18 s. Leave 500 ms for the journal and 250 ms for exit.
const DRAIN_IO_BUDGET: Duration = Duration::from_millis(17_250);
const SHUTDOWN_BUDGET: Duration = Duration::from_millis(17_750);
const SCAN_ADMISSION_MARGIN: Duration = Duration::from_millis(50);
const WRITER_BUDGET: Duration = Duration::from_secs(11);
const PACKAGE_SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);
const ORPHAN_PACKAGE_GRACE: Duration = Duration::from_secs(24 * 60 * 60);

/// Whether an activation may run the declared data migrations of its release. Restarts,
/// rollbacks and recovery only open data that the release can already read and write.
#[derive(Clone, Copy, Eq, PartialEq)]
enum DataPolicy {
    Migrate,
    OpenOnly,
}

fn bad(message: &'static str) -> io::Error {
    io::Error::other(message)
}
fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(*c, b'-' | b'_'))
}

struct Manager {
    listener: Option<Arc<tokio::net::UnixListener>>,
    config: Option<PathBuf>,
    journal: Journal,
    gateway: Gateway,
    ui: ui::Registry,
    running: BTreeMap<String, Running>,
    fence_cursor: String,
    drains: JoinSet<io::Result<()>>,
    draining: HashMap<Id, Drain>,
}

enum PackageRequest {
    Current,
    /// An exact listed archive, which the gate admits from its freshly signed manifest.
    Selected(String, Gate),
    Recorded {
        release: Release,
        for_activation: bool,
    },
}

/// The grants a launch publishes.
#[derive(Clone, Copy)]
enum Approved<'a> {
    /// The release's stored approval. A release approved before approvals were recorded
    /// publishes this set instead, or keeps the grants the web authority holds without one.
    Stored(Option<&'a [Grant]>),
    /// Root's replacement from the control CLI. Only the save that commits the activation
    /// records it, so a refused or failed activation, its fallback and every later recovery run
    /// with the approval the release had before.
    Replacement(&'a [Grant]),
}

/// Decides from a signed manifest which grants a staged release receives, or refuses it.
type Gate = Arc<dyn Fn(&Value) -> io::Result<Decision> + Send + Sync>;

/// A gate for a release staged for `installation_id`: it receives exactly the Owner's
/// `approval`, or without one the `carried` grants if they still cover what it requests,
/// narrowed to the release's own `stored` approval.
fn gate(
    installation_id: String,
    approval: Option<Vec<ApprovedGrant>>,
    carried: Vec<Grant>,
    stored: Option<Vec<Grant>>,
) -> Gate {
    Arc::new(move |manifest| {
        Ok(grants::approve(
            manifest,
            approval.as_deref(),
            &carried,
            stored.as_deref(),
            &installation_id,
        )?)
    })
}

struct Drain {
    installation_id: String,
    uid: u32,
    generation: u64,
    fencing_authority: bool,
    stop_reply: Option<UnixStream>,
    cutoff: watch::Sender<Instant>,
}

impl Drain {
    fn matches_pending(&self, slot: &Slot) -> bool {
        slot.uid == self.uid && slot.generation == self.generation && slot.pending_fence
    }
}

impl Manager {
    async fn package(
        config: Option<PathBuf>,
        app: String,
        version: String,
        request: PackageRequest,
    ) -> io::Result<StagedPackage> {
        let (send, result) = tokio::sync::oneshot::channel();
        // Catalog downloads may outlive a shutdown request. Only the async owner publishes journal transitions.
        std::thread::Builder::new()
            .name("app-package".into())
            .spawn(move || {
                let _ = send.send((|| {
                    let installer = Installer::open_appliance(config.as_deref())?;
                    let package = match request {
                        PackageRequest::Current => installer.stage(&app, &version)?,
                        PackageRequest::Selected(digest, gate) => {
                            installer.stage_selected(&app, &version, &digest, |manifest| {
                                gate(manifest).map(drop)
                            })?
                        }
                        PackageRequest::Recorded {
                            release,
                            for_activation,
                        } => recover(&installer, &app, &release, for_activation)?,
                    };
                    if package.manifest["id"] != app
                        || package.manifest["version"] != version
                        || package.manifest["entrypoint"] != "bin/app"
                    {
                        return Err(bad("Signed application identity mismatch"));
                    }
                    Ok(package)
                })());
            })?;
        result.await.map_err(io::Error::other)?
    }

    async fn allocate(&self, app_id: String) -> io::Result<Slot> {
        if self.journal.slots().len() >= journal::LIMIT {
            return Err(bad("Installation capacity exceeded"));
        }
        for uid in 20000..=59999 {
            if self.journal.slots().values().any(|s| s.uid == uid) || !runtime::uid_available(uid)?
            {
                continue;
            }
            if uid_in_use(uid)? || !runtime::database_uid_vacant(uid).await? {
                continue;
            }
            return Ok(Slot {
                uid,
                app_id,
                authority_recorded: Some(false),
                storage_claimed: Some(false),
                ..Default::default()
            });
        }
        Err(bad("No unused installation UID"))
    }

    /// Stage a candidate. With a `gate`, which `download` already applied before fetching the
    /// package, record the grants it decides as the candidate's approval in the same save.
    async fn stage(
        &mut self,
        id: &str,
        app: String,
        version: String,
        download: impl Future<Output = io::Result<StagedPackage>>,
        gate: Option<Gate>,
    ) -> io::Result<()> {
        if app.len() > 98 || version.len() > 128 {
            return Err(bad("Invalid package selector"));
        }
        if self
            .journal
            .slots()
            .get(id)
            .is_some_and(|s| s.app_id != app)
        {
            return Err(bad("Installation belongs to another app"));
        }
        let package = self.during(Operation::Stage(id), download).await;
        // Stage may have accepted a newer catalog before a download failed.
        self.prune_unlisted_releases().await?;
        let package = package?;
        let decision = gate.map(|gate| gate(&package.manifest)).transpose()?;
        let mut slot = match self.journal.slots().get(id) {
            Some(s) => s.clone(),
            None => self.allocate(app).await?,
        };
        let candidate = Release {
            version,
            archive_sha256: package.archive_sha256,
            manifest_sha256: package.manifest_sha256,
            catalog_revision: package.catalog_revision,
        };
        if let Some(decision) = decision {
            // The gate read the stored approval of this archive, which must name this manifest.
            slot.approval_for(&candidate)?;
            slot.record(&candidate, decision);
        }
        slot.candidate = Some(candidate);
        self.journal.save(id, slot)
    }

    async fn writer(&self, uid: u32) -> io::Result<File> {
        Self::wait_writer(
            self.journal.writer_path(uid),
            None,
            WRITER_BUDGET,
            move || verify_uid_stopped(uid),
        )
        .await
    }

    fn scan_fits(cutoff: Instant) -> bool {
        cutoff.saturating_duration_since(Instant::now()) >= SCAN_BUDGET + SCAN_ADMISSION_MARGIN
    }

    fn require_scan_budget(deadline: Option<&watch::Receiver<Instant>>) -> io::Result<()> {
        if deadline.is_some_and(|deadline| !Self::scan_fits(*deadline.borrow())) {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Insufficient drain time for a UID scan",
            ));
        }
        Ok(())
    }

    async fn wait_writer(
        path: PathBuf,
        deadline: Option<watch::Receiver<Instant>>,
        budget: Duration,
        verify: impl Fn() -> io::Result<()> + Clone + Send + 'static,
    ) -> io::Result<File> {
        timeout(budget, async {
            loop {
                match journal::lock(&path) {
                    Ok(mut file) => {
                        let mut scans = JoinSet::new();
                        loop {
                            Self::require_scan_budget(deadline.as_ref())?;
                            let queued_deadline = deadline.clone();
                            let verify = verify.clone();
                            scans.spawn_blocking(move || {
                                // Dropping the task set cancels a queued scan. A scan
                                // already running retains the writer until it exits.
                                let result = Self::require_scan_budget(queued_deadline.as_ref())
                                    .and_then(|()| verify());
                                (file, result)
                            });
                            let (locked, result) = scans.join_next().await.expect("queued scan")?;
                            file = locked;
                            match result {
                                Ok(()) => return Ok(file),
                                // A changing thread list needs a fresh, conclusive scan.
                                Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                                    sleep(Duration::from_millis(100)).await
                                }
                                Err(e) => return Err(e),
                            }
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        sleep(Duration::from_millis(100)).await
                    }
                    Err(e) => return Err(e),
                }
            }
        })
        .await?
    }

    async fn fence(&mut self, id: &str) -> io::Result<File> {
        self.fence_with(id, StopMode::Graceful).await
    }

    async fn fence_with(&mut self, id: &str, mode: StopMode) -> io::Result<File> {
        if self.is_draining(id) {
            self.settle_exit(id).await?;
        }
        let mut slot = self.journal.slot(id)?.clone();
        if let Some(mut live) = self.running.remove(id) {
            live.exited()?;
            live.stop(mode, None).await?;
        }
        let writer = self.writer(slot.uid).await?;
        let (uid, generation) = (slot.uid, slot.generation);
        if slot.pending_fence {
            Self::retire(&self.gateway, id, &slot).await?;
            slot.acknowledge_fence();
            self.journal.save(id, slot)?;
        }
        Self::prune_generation_locks(uid, generation).await;
        Ok(writer)
    }

    async fn prune_generation_locks(uid: u32, generation: u64) {
        // Dropping the cleanup at the drain deadline cancels queued blocking work.
        // A running removal still owns the filesystem locks until it finishes.
        let mut cleanup = JoinSet::new();
        cleanup.spawn_blocking(move || {
            crate::app_ipc::filesystem::retire_generation_locks(
                Path::new(crate::app_ipc::APP_ROOT),
                uid,
                generation,
            )
        });
        if let Err(error) = cleanup
            .join_next()
            .await
            .expect("queued generation cleanup")
            .map_err(io::Error::other)
            .and_then(|result| result)
        {
            eprintln!("Could not clean application generation locks: {error}");
        }
    }

    async fn retire(gateway: &Gateway, id: &str, slot: &Slot) -> io::Result<()> {
        let (authority, database) = tokio::join!(
            Self::retire_authority(gateway, json!({"identity":identity(id,slot)})),
            Self::retire_database(slot.uid, slot.database_provisioned)
        );
        database?;
        authority
    }

    async fn retire_database(uid: u32, provisioned: bool) -> io::Result<()> {
        if provisioned {
            runtime::fence_database(uid).await?;
        }
        Ok(())
    }

    async fn retire_authority(gateway: &Gateway, body: Value) -> io::Result<()> {
        gateway.post("retire", body.clone()).await?;
        timeout(Duration::from_secs(6), async {
            loop {
                match gateway.post("workers-stopped", body.clone()).await {
                    Err(e) if e.kind() == io::ErrorKind::ResourceBusy => {
                        sleep(Duration::from_millis(200)).await
                    }
                    result => return result,
                }
            }
        })
        .await?
    }

    /// Start `release` in a new generation with the `approved` grants for exactly that release.
    async fn launch(
        &mut self,
        id: &str,
        release: Release,
        approved: Approved<'_>,
        policy: DataPolicy,
        mut boot_lock_retries: Option<&mut usize>,
    ) -> io::Result<()> {
        let slot = self.journal.slot(id)?.clone();
        let grants = match approved {
            Approved::Replacement(grants) => Some(grants.to_vec()),
            Approved::Stored(legacy) => match slot.approval_for(&release)? {
                Some(stored) => Some(stored.to_vec()),
                None => legacy.map(<[Grant]>::to_vec),
            },
        };
        let grants = grants.as_deref();
        // Historical committed generations predate the explicit storage acknowledgement.
        let committed_data = slot.active.is_some()
            && (slot.generation > 0 || slot.storage_claimed == Some(true))
            || slot.removal == Removal::Removed
                && slot
                    .removed_data_required
                    .unwrap_or(slot.generation > 0 && slot.storage_claimed != Some(false));
        let admit_storage = || {
            if committed_data {
                storage::require_data(id, &slot)
                    .map_err(|e| io::Error::new(e.kind(), storage::CommittedDataUnavailable(e)))?;
            }
            Ok::<_, io::Error>(())
        };
        admit_storage()?;
        let config = self.config.clone();
        let package = self
            .during(Operation::Launch(id), async {
                loop {
                    let result = Self::package(
                        config.clone(),
                        slot.app_id.clone(),
                        release.version.clone(),
                        PackageRequest::Recorded {
                            release: release.clone(),
                            for_activation: policy == DataPolicy::Migrate,
                        },
                    )
                    .await;
                    if result
                        .as_ref()
                        .is_err_and(|e| e.kind() == io::ErrorKind::WouldBlock)
                        && let Some(remaining) = boot_lock_retries.as_deref_mut()
                        && *remaining > 0
                    {
                        *remaining -= 1;
                        sleep(Duration::from_millis(200)).await;
                        continue;
                    }
                    return result;
                }
            })
            .await?;
        let data = package.manifest.get("data").map(read_data).transpose()?;
        let database = data.is_some();
        // Every approval path already checked its grants. Recheck the set that this generation
        // would publish against the verified manifest before anything changes.
        if grants.is_some_and(|grants| !grants::within(&package.manifest, grants, id)) {
            return Err(bad("Approved grants exceed what the release requests"));
        }
        // Decide before the fence so that an incompatible release leaves the current one running.
        // The marker lives in app-owned data: the app can only mislead its own data plan with it.
        let recorded = if slot.database_provisioned {
            self.during(Operation::Launch(id), migration::recorded_version(slot.uid))
                .await?
        } else {
            None
        };
        let change = slot
            .plan(
                &release,
                data.as_ref(),
                recorded,
                policy == DataPolicy::Migrate,
            )
            .ok_or_else(|| io::Error::other(lifecycle::IncompatibleData))?;
        let generation = slot
            .generation
            .checked_add(1)
            .filter(|n| *n <= MAX_GENERATION)
            .ok_or_else(|| bad("Generation limit reached"))?;
        let ui_id = id.to_owned();
        let uid = slot.uid;
        let (package, ui_package) = self
            .during(Operation::Launch(id), async move {
                tokio::task::spawn_blocking(move || {
                    let ui = ui::Package::load(&package, ui_id, generation, uid);
                    (package, ui)
                })
                .await
                .map_err(io::Error::other)
            })
            .await?;
        let ui_package =
            ui_package.map_err(|_| io::Error::other(RecoveryError::UiPackageUnavailable))?;
        if let DataChange::Migrate(steps) = &change {
            // Refuse a step the runner cannot keep atomic while the current release still runs.
            migration::steps(&package.directory, steps)?;
        }
        let writer = self.fence(id).await?;
        // The old UID can change its own data directory's mode until its fence completes.
        admit_storage()?;
        let mut slot = self.journal.slot(id)?.clone();
        slot.generation = generation;
        slot.require_recovery();
        slot.pending_fence = true;
        self.journal.save(id, slot.clone())?;
        let who = identity(id, &slot);
        let (mut registration, deadline) = lease(&who)?;
        registration["capabilities"] = package.manifest["capabilities"].clone();
        registration["permissionKeys"] = package.manifest["permissions"].clone();
        registration["providerProfiles"] = package
            .manifest
            .get("providers")
            .cloned()
            .unwrap_or_else(|| json!([]));
        registration["hasUi"] = ui_package.is_some().into();
        registration["incidentCategories"] = package
            .manifest
            .get("incidentCategories")
            .cloned()
            .unwrap_or_else(|| json!([]));
        let negotiated = crate::app_install::negotiate_manifest_versions(&package.manifest)?;
        registration["versions"] =
            json!({"appProtocol": negotiated.app_protocol, "platformApi": negotiated.platform_api});
        if let Some(bridge) = negotiated.ui_bridge {
            registration["versions"]["uiBridge"] = bridge.into();
        }
        self.gateway.post("register", registration).await?;
        let renewal = runtime::Renewal::start(self.gateway.clone(), who.clone(), deadline);
        slot.authority_recorded = Some(true);
        self.journal.save(id, slot.clone())?;
        if let Some(grants) = grants {
            self.gateway
                .post("grants", json!({"identity":who,"grants":grants}))
                .await?;
        }
        // A crash between filesystem publication and its acknowledgement is ambiguous.
        // Legacy/unknown evidence keeps backup's conservative positive-generation checks.
        if !committed_data {
            if slot.storage_claimed == Some(false) {
                slot.storage_claimed = None;
                self.journal.save(id, slot.clone())?;
            }
            storage::claim(id, &slot)?;
        }
        if slot.storage_claimed != Some(true) {
            slot.storage_claimed = Some(true);
            self.journal.save(id, slot.clone())?;
        }
        if data.is_some()
            && !slot.database_provisioned
            && !runtime::database_uid_vacant(slot.uid).await?
        {
            return Err(bad("Database identity is already occupied"));
        }
        slot.database_provisioned |= data.is_some();
        self.journal.save(id, slot.clone())?;
        self.during(
            Operation::Launch(id),
            runtime::provision(slot.uid, data.is_some(), &writer),
        )
        .await?;
        if slot.removal == Removal::Removed {
            // For a reinstall after purge, only completed provisioning creates a data directory.
            slot.removed_data_required = Some(true);
        }
        if let DataChange::Migrate(steps) = &change {
            // Recovery may finish only this activation once its migration might have committed.
            slot.migrating = Some((&release).into());
            self.journal.save(id, slot.clone())?;
            // A failed step leaves the data untouched, so the fallback can restart the old release.
            let _database_migration = database_watchdog::exempt_migration(slot.uid)?;
            self.during(
                Operation::Launch(id),
                migration::apply(slot.uid, &package.directory, steps),
            )
            .await?;
        }
        if database {
            self.during(
                Operation::Launch(id),
                database_watchdog::require_available(),
            )
            .await?;
        }
        slot.written = data;
        self.journal.save(id, slot.clone())?;
        let crash_logs = self.ui.crash_logs.clone();
        let mut live = database_watchdog::guard_launch(
            database,
            self.during(
                Operation::Launch(id),
                Running::launch(id, &slot, &package, &writer, renewal, crash_logs),
            ),
        )
        .await?;
        if live.exited()? {
            let _ = live.stop(StopMode::Immediate, None).await;
            return Err(bad("App or lease expired before activation"));
        }
        if grants.is_some() {
            // Only activation can publish staged grants. Persist uncertainty before sending it.
            slot.grants_uncertain = Some(true);
            self.journal.save(id, slot.clone())?;
        }
        let activated =
            database_watchdog::guard_launch(database, live.activate(&self.gateway, &who)).await;
        if database && database_watchdog::degraded() {
            let _ = live.stop(StopMode::Immediate, None).await;
            return Err(bad("App database session watchdog unavailable"));
        }
        if live.exited()? {
            let _ = live.stop(StopMode::Immediate, None).await;
            return Err(bad("App exited during activation"));
        }
        activated?;
        // Root's replacement and a pending decision of the Owner take effect with the commit.
        if let Approved::Replacement(grants) = approved {
            slot.approve(&release, grants.to_vec());
        }
        if let Ok(requested) = grants::requested(&package.manifest) {
            slot.activate_approval(&release, &requested, id);
        }
        slot.commit_release(release);
        slot.removal = Removal::Installed;
        slot.removed_release = None;
        slot.removed_data_required = None;
        slot.desired_running = true;
        slot.recovery_required = false;
        slot.recovery_error = None;
        slot.grants_uncertain = None;
        self.journal.save(id, slot)?;
        live.ui = ui_package.and_then(|package| self.ui.publish(package));
        if package.manifest["providers"]
            .as_array()
            .is_some_and(|providers| !providers.is_empty())
        {
            live.providers = self.ui.publish_providers(id, uid, generation);
        }
        self.running.insert(id.to_owned(), live);
        Ok(())
    }

    async fn switch(
        &mut self,
        id: &str,
        target: Release,
        approved: Approved<'_>,
        policy: DataPolicy,
    ) -> io::Result<()> {
        let before = self.journal.slot(id)?.clone();
        match self.launch(id, target, approved, policy, None).await {
            // The release that was active during staging can now be pruned.
            Ok(()) => self.prune_unlisted_releases().await,
            Err(error) => {
                let after = self.journal.slot(id)?;
                if self.running.contains_key(id)
                    || after.generation == before.generation && !after.pending_fence
                {
                    return Err(error);
                }
                self.fence(id).await?;
                if before.desired_running
                    && let Some(active) = before.active
                {
                    // The failed activation may have committed new grants. The old release
                    // publishes its own approval again, which already lacks every revoked
                    // grant. Without one, replaying an old grant set could restore access an
                    // operator revoked during cutover, so uncertain grants are cleared.
                    let fenced = self.journal.slot(id)?;
                    let uncertain = fenced.uncertain_grants()
                        && fenced
                            .approval_for(&active)
                            .is_ok_and(|approved| approved.is_none());
                    // After a completed migration the old release usually cannot open the data,
                    // which leaves the installation in recovery instead of losing those writes.
                    if self
                        .launch(
                            id,
                            active,
                            Approved::Stored(uncertain.then_some([].as_slice())),
                            DataPolicy::OpenOnly,
                            None,
                        )
                        .await
                        .is_ok()
                    {
                        if RecoveryError::from_io(&error).is_some() {
                            return Err(error);
                        }
                        let grants = if uncertain {
                            "grants cleared. Reapprove the required grants"
                        } else {
                            "previously approved grants"
                        };
                        return Err(io::Error::new(
                            error.kind(),
                            format!("{error}. Previous release restarted with {grants}."),
                        ));
                    }
                    self.fence(id).await?;
                }
                Err(error)
            }
        }
    }

    async fn execute(&mut self, cmd: Command) -> io::Result<Value> {
        if cmd.id().is_some_and(|id| !valid_id(id)) {
            return Err(bad("Invalid installation ID"));
        }
        if let Some(id) = cmd.id()
            && !matches!(cmd, Command::Stage { .. } | Command::Stop { .. })
        {
            self.settle_exit(id).await?;
        }
        if let Some(id) = cmd.id()
            && let Some(slot) = self.journal.slots().get(id)
            && slot.removal != Removal::Installed
            && !matches!(cmd, Command::Remove { .. } | Command::Purge { .. })
        {
            if matches!(cmd, Command::Start { .. })
                && slot.removal == Removal::Removing
                && slot.active.is_some()
            {
                self.fence(id).await?;
                let mut slot = self.journal.slot(id)?.clone();
                slot.removal = Removal::Installed;
                slot.confirmed_provider_dependencies.clear();
                self.journal.save(id, slot)?;
            } else {
                return Err(bad("Installation is reserved for removal or purge"));
            }
        }
        match cmd {
            Command::Status => return Ok(self.status()),
            Command::Stage {
                installation_id,
                app_id,
                version,
            } => {
                let download = Self::package(
                    self.config.clone(),
                    app_id.clone(),
                    version.clone(),
                    PackageRequest::Current,
                );
                self.stage(&installation_id, app_id, version, download, None)
                    .await?;
            }
            Command::Remove { installation_id } => self.remove(&installation_id, None).await?,
            Command::Discard {
                installation_id,
                release,
            } => {
                let mut slot = self.journal.slot(&installation_id)?.clone();
                let retained = match release {
                    control::InactiveRelease::Candidate => &mut slot.candidate,
                    control::InactiveRelease::Previous => &mut slot.previous,
                };
                if retained.take().is_some() {
                    self.journal.save(&installation_id, slot)?;
                }
            }
            Command::Purge { installation_id } => self.purge(&installation_id).await?,
            Command::Activate {
                installation_id,
                mut grants,
            } => {
                let slot = self.journal.slot(&installation_id)?;
                let target = slot
                    .candidate
                    .clone()
                    .ok_or_else(|| bad("No staged candidate"))?;
                // Root's escape hatch approves at most what the staged release requests, with
                // the resources the approval flow allows, and secret reads.
                let download = Self::package(
                    self.config.clone(),
                    slot.app_id.clone(),
                    target.version.clone(),
                    PackageRequest::Recorded {
                        release: target.clone(),
                        for_activation: true,
                    },
                );
                let package = self
                    .during(Operation::Launch(&installation_id), download)
                    .await?;
                if !grants::within(&package.manifest, &grants, &installation_id) {
                    return Err(bad("Grants exceed what the staged release requests"));
                }
                grants.sort();
                self.switch(
                    &installation_id,
                    target,
                    Approved::Replacement(&grants),
                    DataPolicy::Migrate,
                )
                .await?;
            }
            Command::Rollback { installation_id } => {
                let target = self
                    .journal
                    .slot(&installation_id)?
                    .previous
                    .clone()
                    .ok_or_else(|| bad("No retained previous release"))?;
                self.switch(
                    &installation_id,
                    target,
                    Approved::Stored(Some(&[])),
                    DataPolicy::OpenOnly,
                )
                .await?;
            }
            Command::Stop { installation_id } => {
                self.stop(&installation_id).await?;
            }
            Command::Start { installation_id } => {
                if let Some(live) = self.running.get_mut(&installation_id) {
                    if !live.exited()? {
                        return Ok(Value::Null);
                    }
                    let mut slot = self.journal.slot(&installation_id)?.clone();
                    slot.require_recovery();
                    self.journal.save(&installation_id, slot)?;
                    self.fence(&installation_id).await?;
                }
                let slot = self.journal.slot(&installation_id)?;
                let target = slot
                    .active
                    .clone()
                    .ok_or_else(|| bad("No committed release"))?;
                // A migration that committed before its activation failed leaves data only the
                // staged release can open. Recovery finishes exactly that activation, never one
                // the operator did not start, and does not migrate again.
                let candidate = slot.migrated_candidate();
                let grants = Approved::Stored(slot.uncertain_grants().then_some([].as_slice()));
                let result = self
                    .switch(&installation_id, target, grants, DataPolicy::OpenOnly)
                    .await;
                let result = match (result, candidate) {
                    (Err(error), Some(candidate)) if lifecycle::incompatible(&error) => {
                        self.switch(&installation_id, candidate, grants, DataPolicy::OpenOnly)
                            .await
                    }
                    (result, _) => result,
                };
                if let Err(error) = &result {
                    let mut slot = self.journal.slot(&installation_id)?.clone();
                    let reason = RecoveryError::from_io(error);
                    if slot.recovery_required && slot.recovery_error != reason {
                        slot.recovery_error = reason;
                        self.journal.save(&installation_id, slot)?;
                    }
                }
                result?;
            }
        }
        Ok(Value::Null)
    }

    async fn reconcile(&mut self) -> io::Result<()> {
        // Share extra attempts across the boot. Healthy starts do not consume the budget.
        let mut lock_retries = 7;
        let slots: Vec<_> = self.journal.slots().keys().cloned().collect();
        for id in slots {
            self.settle_exit(&id).await?;
            let mut slot = self.journal.slot(&id)?.clone();
            let result = async {
                match slot.removal {
                    Removal::Removing => return self.remove(&id, None).await,
                    Removal::Purging => return self.purge(&id).await,
                    Removal::Removed | Removal::Purged => {
                        if slot.pending_fence {
                            self.fence(&id).await?;
                        }
                        return Ok(());
                    }
                    Removal::Installed => (),
                }
                self.fence(&id).await?;
                if slot.desired_running {
                    let target = slot
                        .active
                        .take()
                        .ok_or_else(|| bad("No active release to recover"))?;
                    let grants = Approved::Stored(slot.uncertain_grants().then_some([].as_slice()));
                    let result = self
                        .launch(
                            &id,
                            target,
                            grants,
                            DataPolicy::OpenOnly,
                            Some(&mut lock_retries),
                        )
                        .await;
                    // Finish an activation whose migration committed before the boot, as Start does.
                    match (result, slot.migrated_candidate()) {
                        (Err(error), Some(candidate)) if lifecycle::incompatible(&error) => {
                            self.launch(
                                &id,
                                candidate,
                                grants,
                                DataPolicy::OpenOnly,
                                Some(&mut lock_retries),
                            )
                            .await?;
                        }
                        (result, _) => result?,
                    }
                }
                Ok::<_, io::Error>(())
            }
            .await;
            if let Err(e) = result {
                let mut slot = self.journal.slot(&id)?.clone();
                if e.get_ref()
                    .is_some_and(|cause| cause.is::<storage::CommittedDataUnavailable>())
                {
                    // Boot already fenced this slot. Its release and grants still match an offline repair.
                    if slot.recovery_error.take().is_some() {
                        self.journal.save(&id, slot)?;
                    }
                    eprintln!("Installation {id} remains stopped: {e}");
                    continue;
                }
                slot.require_recovery();
                slot.recovery_error = RecoveryError::from_io(&e);
                self.journal.save(&id, slot)?;
                eprintln!("Installation {id} needs recovery: {e}");
            }
        }
        Ok(())
    }

    async fn serve(
        &mut self,
        catalog: &catalog::Endpoint,
        requests: &mut mpsc::Receiver<catalog::Request>,
    ) -> io::Result<()> {
        let listener = Arc::new(control::bind()?);
        self.listener = Some(Arc::clone(&listener));
        self.reconcile().await?;
        if self.config.is_none()
            && let Err(error) = catalog.refresh()
        {
            eprintln!("Could not start application catalog refresh: {error}");
        }
        self.serve_control(&listener, catalog, requests).await
    }

    async fn serve_control(
        &mut self,
        listener: &tokio::net::UnixListener,
        catalog: &catalog::Endpoint,
        requests: &mut mpsc::Receiver<catalog::Request>,
    ) -> io::Result<()> {
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut package_sweep = tokio::time::interval(PACKAGE_SWEEP_INTERVAL);
        package_sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            self.publish_catalog(catalog)?;
            tokio::select! {
                _ = tick.tick() => self.check_exits(None)?,
                _ = package_sweep.tick() => {
                    // This loop cannot sweep while stage is holding a package that the journal has not recorded.
                    let cutoff = SystemTime::now().checked_sub(ORPHAN_PACKAGE_GRACE);
                    self.prune_package_cache(self.package_cache_references(), BTreeSet::new(), cutoff).await;
                }
                _ = catalog.refreshed() => {
                    let before = self.package_cache_references();
                    self.prune_unlisted_releases().await?;
                    self.prune_dropped_packages(before).await;
                }
                Some(job) = self.drains.join_next_with_id(), if !self.drains.is_empty() => {
                    self.report_exit(job).await?;
                }
                Some(request) = requests.recv() => {
                    let before = self.package_cache_references();
                    match request {
                        catalog::Request::Install(selection) => {
                            let result = self.install_catalog(&selection).await;
                            self.prune_dropped_packages(before).await;
                            self.publish_catalog(catalog)?;
                            catalog.finish(selection, result)?;
                        }
                        catalog::Request::Lifecycle(request) => {
                            let result = self.manage_lifecycle(&request).await;
                            self.prune_dropped_packages(before).await;
                            self.publish_catalog(catalog)?;
                            catalog.finish_lifecycle(request, result)?;
                        }
                    }
                    self.journal.writable()?;
                }
                connection = listener.accept() => self.reply(connection?.0).await?,
            }
        }
    }

    fn package_cache_references(&self) -> BTreeSet<String> {
        self.journal
            .slots()
            .values()
            .flat_map(|slot| {
                [&slot.active, &slot.previous, &slot.candidate]
                    .into_iter()
                    .flatten()
                    .map(|release| release.archive_sha256.clone())
                    .chain(
                        [&slot.removed_release, &slot.migrating]
                            .into_iter()
                            .flatten()
                            .map(|release| release.archive_sha256.clone()),
                    )
            })
            .collect()
    }

    async fn prune_dropped_packages(&self, before: BTreeSet<String>) {
        let retained = self.package_cache_references();
        let retired = before
            .difference(&retained)
            .cloned()
            .collect::<BTreeSet<_>>();
        if !retired.is_empty() {
            self.prune_package_cache(retained, retired, None).await;
        }
    }

    async fn prune_package_cache(
        &self,
        retained: BTreeSet<String>,
        retired: BTreeSet<String>,
        orphan_cutoff: Option<SystemTime>,
    ) {
        // The manager already owns the journal lock. Backup and restore use the same lock order.
        if self.journal.writable().is_err() {
            return;
        }
        let config = self.config.clone();
        let result = tokio::task::spawn_blocking(move || {
            Installer::open_appliance(config.as_deref())?.prune_package_cache(
                &retained,
                &retired,
                orphan_cutoff,
            )
        })
        .await;
        if let Err(error) = result.map_err(io::Error::other).and_then(|result| result) {
            eprintln!("Could not prune the application package cache: {error}");
        }
    }

    /// After an unexpected exit, ticks retry retirement and leave the app stopped for manual recovery with `start`.
    /// The next manager boot reconciles the saved running intent.
    fn check_exits(&mut self, busy: Option<&str>) -> io::Result<()> {
        let pending: Vec<_> = self
            .journal
            .slots()
            .iter()
            .filter(|(id, s)| {
                Some(id.as_str()) != busy
                    && s.pending_fence
                    && !self.running.contains_key(*id)
                    && !self.is_draining(id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let start = pending.partition_point(|id| id <= &self.fence_cursor);
        // Keep the retry budget across ticks while earlier drains are still in flight.
        let retry = pending[start..]
            .iter()
            .chain(&pending[..start])
            .take(8usize.saturating_sub(self.drains.len()));
        let mut dead = Vec::new();
        let database_outage = database_watchdog::degraded();
        for (id, live) in &mut self.running {
            // An upgrade can still be preparing a package while its old DB-backed generation runs.
            if (database_outage && self.journal.slot(id)?.written.is_some())
                || (Some(id.as_str()) != busy && live.exited()?)
            {
                dead.push(id.clone());
            }
        }
        for id in &dead {
            let mut slot = self.journal.slot(id)?.clone();
            slot.require_recovery();
            self.journal.save(id, slot)?;
        }
        for id in retry {
            self.fence_cursor.clone_from(id);
            dead.push(id.clone());
        }
        let cutoff = Instant::now() + DRAIN_IO_BUDGET;
        for id in dead {
            self.begin_drain(id, cutoff, StopMode::Immediate)?;
        }
        Ok(())
    }

    async fn reply(&mut self, mut stream: UnixStream) -> io::Result<()> {
        let request = control::read(&mut stream)
            .await
            .and_then(|request| self.admit_request(request, None, true));
        let result = match request {
            Ok(Command::Stop { installation_id }) => {
                return self.defer_stop(installation_id, stream).await;
            }
            Ok(Command::Status) => self.execute(Command::Status).await,
            Ok(request) => {
                let before = self.package_cache_references();
                let result = self.execute(request).await;
                self.prune_dropped_packages(before).await;
                result
            }
            Err(error) => Err(error),
        };
        Self::respond(&mut stream, result).await
    }

    async fn respond(
        stream: &mut UnixStream,
        result: Result<Value, impl std::fmt::Display>,
    ) -> io::Result<()> {
        let response = match result {
            Ok(value) => json!({"ok": true, "result": value}),
            Err(error) => json!({"ok": false, "error": error.to_string()}),
        };
        let bytes = serde_json::to_vec(&response)?;
        let _ = timeout(Duration::from_secs(2), stream.write_all(&bytes)).await;
        Ok(())
    }

    async fn shutdown(&mut self) -> io::Result<()> {
        let start = Instant::now();
        let journal_deadline = start + SHUTDOWN_BUDGET;
        timeout_at(
            journal_deadline,
            self.shutdown_drains(start + DRAIN_IO_BUDGET, journal_deadline),
        )
        .await?
    }

    async fn shutdown_drains(
        &mut self,
        cutoff: Instant,
        journal_deadline: Instant,
    ) -> io::Result<()> {
        // A shutdown closes any in-flight control connection. The accepted stop
        // intent is already durable, and the drain still needs to settle.
        let mut inherited: HashSet<_> = self
            .draining
            .iter_mut()
            .map(|(task, drain)| {
                drain.stop_reply = None;
                drain.cutoff.send_replace(cutoff);
                *task
            })
            .collect();
        let pending: Vec<_> = self
            .journal
            .slots()
            .iter()
            .filter(|(id, s)| {
                (s.pending_fence || self.running.contains_key(*id)) && !self.is_draining(id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in pending {
            self.begin_drain(id, cutoff, StopMode::Appliance)?;
        }
        let mut failures = Vec::new();
        let mut acknowledgments = BTreeSet::new();
        let mut journal_write = None;
        let mut journal_failed = false;
        let mut ready = None;
        loop {
            if let Some(job) = ready.take().or_else(|| self.drains.try_join_next_with_id()) {
                let (task, drain, result) = self.take_drain_result(job);
                let was_inherited = inherited.remove(&task);
                let id = &drain.installation_id;
                let result = result.and_then(|()| self.fenced_slot(&drain));
                match result {
                    Ok(Some(_)) => {
                        acknowledgments.insert(drain.installation_id);
                    }
                    Ok(None) => (),
                    Err(_)
                        if was_inherited
                            && Self::scan_fits(cutoff)
                            // An in-flight write has only acknowledged other slots.
                            && (journal_write.is_some() || self.journal.writable().is_ok())
                            && self
                                .journal
                                .slot(id)
                                .is_ok_and(|slot| drain.matches_pending(slot)) =>
                    {
                        self.begin_drain(drain.installation_id, cutoff, StopMode::Appliance)?;
                    }
                    Err(error) => failures.push(format!("{id} fence: {error}")),
                }
                continue;
            }
            // Save ready acknowledgments together without waiting for slower fences.
            if journal_write.is_none() && !journal_failed && !acknowledgments.is_empty() {
                match self
                    .journal
                    .begin_shutdown_save(std::mem::take(&mut acknowledgments), journal_deadline)
                {
                    Ok(write) => journal_write = Some(write),
                    Err(error) => {
                        journal_failed = true;
                        failures.push(format!("Shutdown journal: {error}"));
                    }
                }
            }
            if self.drains.is_empty() && journal_write.is_none() {
                break;
            }
            tokio::select! {
                result = async {
                    journal_write.as_mut().expect("pending shutdown write").wait().await
                }, if journal_write.is_some() => {
                    journal_write = None;
                    match result {
                        Ok(commit) => self.journal.complete_shutdown_save(commit),
                        Err(error) => {
                            journal_failed = true;
                            failures.push(format!("Shutdown journal: {error}"));
                        }
                    }
                }
                job = self.drains.join_next_with_id(), if !self.drains.is_empty() => ready = job,
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(io::Error::other(failures.join("; ")))
        }
    }

    fn is_draining(&self, id: &str) -> bool {
        self.drain_task(id).is_some()
    }

    fn drain_task(&self, id: &str) -> Option<Id> {
        self.draining
            .iter()
            .find_map(|(task, drain)| (drain.installation_id == id).then_some(*task))
    }

    fn begin_drain(&mut self, id: String, cutoff: Instant, mode: StopMode) -> io::Result<Id> {
        let slot = self.journal.slot(&id)?;
        let uid = slot.uid;
        let generation = slot.generation;
        let path = self.journal.writer_path(uid);
        let fencing_authority = slot.pending_fence;
        let fence_database = fencing_authority && slot.database_provisioned;
        let authority_request = fencing_authority.then(|| json!({"identity":identity(&id,slot)}));
        let gateway = self.gateway.clone();
        let mut live = self.running.remove(&id);
        let mut grace = Duration::ZERO;
        if let Some(live) = &mut live {
            live.exited()?;
            live.close();
            if matches!(mode, StopMode::Graceful) {
                grace = live.drain_time(mode);
            }
        }
        let controller_cutoff = cutoff + grace;
        let (cutoff, deadline) = watch::channel(controller_cutoff);
        let writer_deadline = deadline.clone();
        let broker_deadline = deadline.clone();
        let drain = Drain {
            installation_id: id,
            uid,
            generation: slot.generation,
            fencing_authority,
            stop_reply: None,
            cutoff,
        };
        let task = self.drains.spawn(Self::drain_until(deadline, async move {
            // Authority can be withdrawn as the broker exits. A provisioning writer
            // could re-enable its DB role, so confirm writer and UID retirement first.
            let (broker, database, authority) = tokio::join!(
                async {
                    if let Some(live) = live {
                        live.stop(mode, Some((broker_deadline, controller_cutoff)))
                            .await?;
                    }
                    Ok::<_, io::Error>(())
                },
                async {
                    let _guard = Self::wait_writer(
                        path,
                        Some(writer_deadline),
                        WRITER_BUDGET + grace,
                        move || verify_uid_stopped(uid),
                    )
                    .await?;
                    // PostgreSQL uses the time remaining before the shared cutoff.
                    Self::retire_database(uid, fence_database).await
                },
                async {
                    if let Some(body) = authority_request {
                        Self::retire_authority(&gateway, body).await?;
                    }
                    Ok::<_, io::Error>(())
                }
            );
            broker?;
            database?;
            authority?;
            Self::prune_generation_locks(uid, generation).await;
            Ok(())
        }));
        self.draining.insert(task.id(), drain);
        Ok(task.id())
    }

    async fn drain_until<T>(
        mut deadline: watch::Receiver<Instant>,
        work: impl Future<Output = io::Result<T>>,
    ) -> io::Result<T> {
        // Updating an inherited deadline must neither restart nor cancel its work.
        tokio::pin!(work);
        loop {
            let cutoff = *deadline.borrow_and_update();
            tokio::select! {
                biased;
                change = deadline.changed() => change.map_err(io::Error::other)?,
                result = timeout_at(cutoff, &mut work) => match result {
                    Ok(result) => return result,
                    Err(error) if *deadline.borrow() <= cutoff => return Err(error.into()),
                    // The new deadline may arrive after the change branch was polled.
                    Err(_) => continue,
                },
            }
        }
    }

    fn take_drain_result(
        &mut self,
        job: Result<(Id, io::Result<()>), JoinError>,
    ) -> (Id, Drain, io::Result<()>) {
        let (task, result) = match job {
            Ok(result) => result,
            Err(error) => (error.id(), Err(error.into())),
        };
        let drain = self.draining.remove(&task).expect("tracked drain task");
        (task, drain, result)
    }

    fn fenced_slot(&self, drain: &Drain) -> io::Result<Option<&Slot>> {
        let id = &drain.installation_id;
        let slot = self.journal.slot(id)?;
        // Staging can publish a candidate while the existing generation drains.
        Ok((drain.fencing_authority && drain.matches_pending(slot)).then_some(slot))
    }

    async fn finish_control_drain(
        &mut self,
        job: Result<(Id, io::Result<()>), JoinError>,
    ) -> (String, io::Result<()>) {
        let (_, drain, result) = self.take_drain_result(job);
        let result = result.and_then(|()| {
            if let Some(slot) = self.fenced_slot(&drain)? {
                let mut slot = slot.clone();
                slot.acknowledge_fence();
                self.journal.save(&drain.installation_id, slot)?;
            }
            Ok(())
        });
        if let Some(mut stream) = drain.stop_reply
            && let Err(error) =
                Self::respond(&mut stream, result.as_ref().map(|()| Value::Null)).await
        {
            eprintln!("Application stop reply failed: {error}");
        }
        (drain.installation_id, result)
    }

    async fn report_exit(
        &mut self,
        job: Result<(Id, io::Result<()>), JoinError>,
    ) -> io::Result<()> {
        let (id, result) = self.finish_control_drain(job).await;
        if let Err(error) = result {
            eprintln!("Application {id} retirement pending: {error}");
        }
        self.journal.writable()
    }

    async fn wait_for_drain(&mut self, id: &str) -> io::Result<()> {
        if self.is_draining(id) {
            while let Some(job) = self.drains.join_next_with_id().await {
                let (completed, result) = self.finish_control_drain(job).await;
                if completed == id {
                    return result;
                }
                if let Err(error) = result {
                    eprintln!("Application {completed} retirement pending: {error}");
                }
                self.journal.writable()?;
            }
        }
        Ok(())
    }

    async fn settle_exit(&mut self, id: &str) -> io::Result<()> {
        if let Err(error) = self.wait_for_drain(id).await {
            eprintln!("Application {id} retirement pending: {error}");
        }
        self.journal.writable()
    }
}

fn recover(
    installer: &Installer,
    app: &str,
    record: &Release,
    for_activation: bool,
) -> io::Result<StagedPackage> {
    let package =
        installer.recover_recorded(app, &record.version, &record.archive_sha256, for_activation)?;
    verify_recovered_release(&package, app, record)?;
    Ok(package)
}

fn verify_recovered_release(
    package: &StagedPackage,
    app: &str,
    record: &Release,
) -> io::Result<()> {
    if package.manifest_sha256 != record.manifest_sha256
        || package.archive_sha256 != record.archive_sha256
        || package.catalog_revision < record.catalog_revision
        || package.manifest["id"] != app
        || package.manifest["version"] != record.version
    {
        return Err(bad("Recovered package differs from recorded release"));
    }
    Ok(())
}

pub(crate) fn backup_inventory(
    config: Option<&Path>,
    mut recorded: Option<&mut Value>,
) -> io::Result<(impl Sized + use<>, Value)> {
    let journal = Journal::open(Path::new("/var/lib/rentnerproxy/app-manager"))?;
    portable_backup::require_ready_to_start()?;
    let mut writers = Vec::new();
    for slot in journal.slots().values() {
        writers.push(journal.writer(slot.uid)?);
        if slot.pending_fence
            || slot.database_provisioned
            || slot.recovery_required
            || matches!(slot.removal, Removal::Removing | Removal::Purging)
        {
            return Err(bad(
                "App installation requires repair or unsupported backup handling",
            ));
        }
    }

    let mut slots = journal.slots().clone();
    let needs_source = slots.iter().any(|(id, slot)| {
        slot.active.is_some()
            || slot.candidate.is_some()
            || slot.previous.is_some()
            || recorded
                .as_deref()
                .and_then(|inventory| inventory.get(id))
                .is_some_and(|saved| !saved["candidate"].is_null() || !saved["previous"].is_null())
    });
    if needs_source {
        let installer = Installer::open_appliance(config)?;
        let source = installer.recovery_source()?;
        let listings = [source.listing()?];
        for (id, slot) in &mut slots {
            if let Some(saved) = recorded
                .as_deref_mut()
                .and_then(|inventory| inventory.get_mut(id))
            {
                prune_backup_snapshot(saved, &slot.app_id, &listings)?;
            }
            slot.prune_unlisted(&listings);
            for release in [&slot.active, &slot.candidate, &slot.previous]
                .into_iter()
                .flatten()
            {
                let package =
                    source.recover(&slot.app_id, &release.version, &release.archive_sha256)?;
                verify_recovered_release(&package, &slot.app_id, release)?;
            }
        }
    }
    let snapshot = serde_json::to_value(&slots)?;
    Ok(((journal, writers), snapshot))
}

fn prune_backup_snapshot(
    saved: &mut Value,
    app_id: &str,
    listings: &[crate::app_install::ReleaseListing],
) -> io::Result<()> {
    if saved["appId"] != app_id || (saved["candidate"].is_null() && saved["previous"].is_null()) {
        return Ok(());
    }
    let read_release = |field: &str| -> io::Result<Option<Release>> {
        let release: Option<Release> = serde_json::from_value(saved[field].clone())?;
        if release
            .as_ref()
            .is_some_and(|release| !release.valid_identity())
        {
            return Err(bad("Invalid release in app snapshot"));
        }
        Ok(release)
    };
    // Keep the original JSON for the inventory comparison and its legacy field defaults.
    let mut inactive = Slot {
        app_id: app_id.to_owned(),
        active: read_release("active")?,
        candidate: read_release("candidate")?,
        previous: read_release("previous")?,
        authority_recorded: saved["authorityRecorded"].as_bool().or_else(|| {
            saved["generation"]
                .as_u64()
                .map(|generation| generation > 0)
        }),
        removal: serde_json::from_value(saved["removal"].clone())?,
        removed_release: serde_json::from_value(saved["removedRelease"].clone())?,
        migrating: serde_json::from_value(saved["migrating"].clone())?,
        ..Slot::default()
    };
    let candidate = inactive.candidate.clone();
    let previous = inactive.previous.clone();
    if !inactive.prune_unlisted(listings) {
        return Ok(());
    }
    let mut dropped = Vec::new();
    for (field, original, remaining) in [
        ("candidate", candidate, inactive.candidate),
        ("previous", previous, inactive.previous),
    ] {
        if let (Some(release), None) = (original, remaining) {
            saved[field] = Value::Null;
            dropped.push(release.archive_sha256);
        }
    }
    for digest in dropped {
        if ["active", "candidate", "previous", "removedRelease"]
            .into_iter()
            .any(|field| saved[field]["archiveSha256"] == digest)
        {
            continue;
        }
        if let Some(fields) = saved.as_object_mut()
            && let Some(approvals) = fields.get_mut("approvals").and_then(Value::as_object_mut)
            && approvals.remove(&digest).is_some()
            && approvals.is_empty()
        {
            fields.remove("approvals");
        }
    }
    Ok(())
}

fn read_data(value: &Value) -> io::Result<Data> {
    let integer = |v: &Value| {
        v.as_f64()
            .filter(|n| n.fract() == 0.0 && (0.0..=i32::MAX as f64).contains(n))
            .map(|n| n as u32)
            .ok_or_else(|| bad("Invalid data version"))
    };
    let versions = |k: &str| {
        value[k]
            .as_array()
            .ok_or_else(|| bad("Missing data versions"))?
            .iter()
            .map(integer)
            .collect::<io::Result<Vec<_>>>()
    };
    Ok(Data {
        target_version: integer(&value["targetVersion"])?,
        read_versions: versions("readVersions")?,
        write_versions: versions("writeVersions")?,
        migrations: value["migrations"]
            .as_array()
            .ok_or_else(|| bad("Missing migrations"))?
            .clone(),
    })
}

fn exit(result: io::Result<()>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("App manager: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn boot(mut arguments: impl Iterator<Item = String>) -> io::Result<()> {
    let config = arguments
        .next()
        .map(PathBuf::from)
        .or_else(Installer::appliance_override);
    if arguments.next().is_some() || unsafe { libc::geteuid() } != 0 {
        return Err(bad(
            "App manager requires root and accepts at most one installer configuration",
        ));
    }
    let check = config.clone();
    tokio::task::spawn_blocking(move || Installer::open_appliance(check.as_deref()).map(|_| ()))
        .await??;
    let (catalog, mut installations) = catalog::Endpoint::new(config.clone());
    let ui_catalog = catalog.clone();
    let ui = ui::Registry::with_frame_encryption();
    let assets = ui.clone();
    let mut manager = Manager {
        listener: None,
        config,
        journal: Journal::open(Path::new("/var/lib/rentnerproxy/app-manager"))?,
        gateway: Gateway::open()?,
        ui: ui.clone(),
        running: BTreeMap::new(),
        fence_cursor: String::new(),
        drains: JoinSet::new(),
        draining: HashMap::new(),
    };
    portable_backup::require_ready_to_start()?;
    let mut database_watchdog =
        tokio_util::task::AbortOnDropHandle::new(tokio::spawn(database_watchdog::serve()));
    let result = tokio::select! {
        biased;
        _ = crate::shutdown::wait_for_shutdown() => Ok(()),
        result = &mut database_watchdog => match result {
            Ok(()) => Err(bad("App database session watchdog stopped")),
            Err(error) => Err(io::Error::other(error)),
        },
        result = manager.serve(&catalog, &mut installations) => result,
        () = async move {
            if let Err(error) = ui::assets::serve(assets).await {
                eprintln!("Application UI assets unavailable: {error}");
            }
            std::future::pending::<()>().await;
        } => Ok(()),
        () = async move {
            let result = match ui::bind() {
                Ok(listener) => ui::serve(listener, ui, ui_catalog).await,
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                eprintln!("Application UI service unavailable: {error}");
            }
            std::future::pending::<()>().await;
        } => Ok(()),
    };
    manager.shutdown().await?;
    result
}

pub async fn run_app_manager(arguments: impl Iterator<Item = String>) -> ExitCode {
    exit(boot(arguments).await)
}
