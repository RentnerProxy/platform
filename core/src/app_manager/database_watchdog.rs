use std::{
    io,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use tokio::{
    sync::{Mutex as AsyncMutex, Notify, watch},
    time::{Instant, sleep, timeout},
};

use super::{bad, runtime};

#[cfg(test)]
#[path = "../../tests/private/app_manager/database_watchdog.rs"]
mod tests;

const SWEEP_INTERVAL: Duration = Duration::from_secs(2);
const SWEEP_TIMEOUT: Duration = Duration::from_secs(3);
const OUTAGE_RETRY_INTERVAL: Duration = Duration::from_secs(10);
const FAILURE_LIMIT: u8 = 3;
// Includes the migration runner's ten-minute limit and time for granting and withdrawing its role.
const MIGRATION_EXEMPTION: Duration = Duration::from_secs(620);
const TERMINATE_OVERDUE: &str = include_str!("database_watchdog.sql");
static ACTIVE_MIGRATION: Mutex<Option<(u32, Instant)>> = Mutex::new(None);
static DEMAND: Notify = Notify::const_new();
static SWEEP_FAILURES: AsyncMutex<u8> = AsyncMutex::const_new(0);
static DEGRADED: LazyLock<watch::Sender<bool>> = LazyLock::new(|| watch::channel(false).0);

pub(super) struct MigrationExemption(());

pub(super) fn exempt_migration(uid: u32) -> io::Result<MigrationExemption> {
    let mut migration = ACTIVE_MIGRATION
        .lock()
        .map_err(|_| io::Error::other("App database migration exemption unavailable"))?;
    if migration.is_some() {
        return Err(io::Error::other("App database migration is already active"));
    }
    *migration = Some((uid, Instant::now() + MIGRATION_EXEMPTION));
    Ok(MigrationExemption(()))
}

impl Drop for MigrationExemption {
    fn drop(&mut self) {
        if let Ok(mut migration) = ACTIVE_MIGRATION.lock() {
            *migration = None;
        }
    }
}

fn migrating_uid() -> u32 {
    ACTIVE_MIGRATION
        .lock()
        .ok()
        .and_then(|migration| {
            migration
                .filter(|&(_, deadline)| Instant::now() < deadline)
                .map(|(uid, _)| uid)
        })
        .unwrap_or(0)
}

/// A DB-backed launch needs a successful sweep before it can start the app process.
pub(super) async fn require_available() -> io::Result<()> {
    sweep().await?;
    DEMAND.notify_one();
    Ok(())
}

pub(super) fn degraded() -> bool {
    *DEGRADED.borrow()
}

pub(super) async fn guard_launch<T>(
    database: bool,
    launch: impl Future<Output = io::Result<T>>,
) -> io::Result<T> {
    if database {
        guard_database(DEGRADED.subscribe(), launch).await
    } else {
        launch.await
    }
}

async fn guard_database<T>(
    mut degraded: watch::Receiver<bool>,
    launch: impl Future<Output = io::Result<T>>,
) -> io::Result<T> {
    tokio::select! {
        biased;
        _ = degraded.wait_for(|failed| *failed) => Err(bad("App database session watchdog unavailable")),
        result = launch => result,
    }
}

pub(super) async fn serve() {
    // Unused on installations that have never needed a database-backed launch.
    DEMAND.notified().await;
    loop {
        let delay = if degraded() {
            OUTAGE_RETRY_INTERVAL
        } else {
            SWEEP_INTERVAL
        };
        sleep(delay).await;
        let _ = sweep().await;
    }
}

async fn sweep() -> io::Result<()> {
    // Share one administrative probe between the monitor and launch admission.
    let mut failures = SWEEP_FAILURES.lock().await;
    let sql = format!(
        "\\set migrating_uid {}\n{TERMINATE_OVERDUE}",
        migrating_uid()
    );
    let result = timeout(SWEEP_TIMEOUT, runtime::control_sql(&sql))
        .await
        .map_err(io::Error::from)
        .and_then(|result| result.map(drop));
    let degraded = record_sweep(&mut failures, result.is_ok());
    if let Err(error) = &result
        && (*failures == 1 || *failures == FAILURE_LIMIT)
    {
        eprintln!(
            "App database session watchdog unavailable ({failures} consecutive failures): {error}"
        );
    }
    DEGRADED.send_if_modified(|previous| {
        let changed = *previous != degraded;
        *previous = degraded;
        changed
    });
    result
}

fn record_sweep(failures: &mut u8, success: bool) -> bool {
    *failures = if success {
        0
    } else {
        failures.saturating_add(1)
    };
    *failures >= FAILURE_LIMIT
}
