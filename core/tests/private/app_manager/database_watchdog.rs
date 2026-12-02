use std::process::Stdio;

use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
    time::{sleep, timeout},
};

use super::*;

#[test]
fn outage_requires_three_consecutive_failures_and_a_success_clears_it() {
    let mut failures = 0;
    assert!(!record_sweep(&mut failures, false));
    assert!(!record_sweep(&mut failures, false));
    assert!(!record_sweep(&mut failures, true));
    assert!(!record_sweep(&mut failures, false));
    assert!(!record_sweep(&mut failures, false));
    assert!(record_sweep(&mut failures, false));
    assert!(record_sweep(&mut failures, false));
    assert!(!record_sweep(&mut failures, true));
}

#[tokio::test]
async fn an_outage_interrupts_database_app_readiness() {
    let (health, status) = watch::channel(false);
    let (started, running) = tokio::sync::oneshot::channel();
    let guarded = tokio::spawn(guard_database(status, async {
        started.send(()).unwrap();
        std::future::pending::<io::Result<()>>().await
    }));
    running.await.unwrap();
    health.send_replace(true);
    assert!(guarded.await.unwrap().is_err());
    assert_eq!(
        guard_launch(false, async { Ok("ready") }).await.unwrap(),
        "ready"
    );
}

fn session(role: &str, name: &str, sql: &str, idle: bool) -> Child {
    let mut command = Command::new("/usr/lib/postgresql/18/bin/psql");
    command
        .args([
            "--no-psqlrc",
            "--no-password",
            "--quiet",
            "--host=/var/run/postgresql",
            "--set=ON_ERROR_STOP=1",
        ])
        .arg(format!("--username={role}"))
        .arg(format!("--dbname={role}"))
        .args(["--command", sql])
        .env_clear()
        .env("PGAPPNAME", name)
        .env(
            "PGOPTIONS",
            "-c statement_timeout=0 -c idle_in_transaction_session_timeout=0",
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if idle {
        command.arg("--file=-");
    }
    command.spawn().unwrap()
}

async fn wait_for_sessions(sql: &str) {
    loop {
        if runtime::control_sql(sql).await.unwrap() == b"t\n" {
            return;
        }
        sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "requires the isolated native PostgreSQL provisioning fixture"]
async fn privileged_app_database_session_timeouts() {
    assert_eq!(
        runtime::control_sql("SHOW data_directory").await.unwrap(),
        b"/tmp/app-provision-postgres\n"
    );
    runtime::control_sql(
        "GRANT rp_migrate_59183 TO rp_app_59183 WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;",
    )
    .await
    .unwrap();
    let migration_exemption = exempt_migration(59183).unwrap();
    let mut active = session(
        "rp_app_59182",
        "fixture-app-active",
        "SELECT pg_sleep(30)",
        false,
    );
    let mut idle = session("rp_app_59182", "fixture-app-idle", "BEGIN", true);
    let mut migration = session(
        "rp_app_59183",
        "fixture-app-migration",
        "BEGIN; SET ROLE rp_migrate_59183",
        true,
    );
    let mut maintenance = session("postgres", "fixture-maintenance", "BEGIN", true);

    timeout(
        Duration::from_secs(5),
        wait_for_sessions(
            "SELECT count(*) = 4 FROM pg_stat_activity WHERE
             (application_name = 'fixture-app-active' AND state = 'active')
             OR (application_name IN ('fixture-app-idle', 'fixture-app-migration',
                  'fixture-maintenance') AND state = 'idle in transaction');",
        ),
    )
    .await
    .unwrap();

    require_available().await.unwrap();
    let watchdog = tokio_util::task::AbortOnDropHandle::new(tokio::spawn(serve()));
    timeout(
        Duration::from_secs(23),
        wait_for_sessions(
            "SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE
             application_name IN ('fixture-app-active', 'fixture-app-idle'));",
        ),
    )
    .await
    .unwrap();
    assert!(!active.wait().await.unwrap().success());
    idle.kill().await.unwrap();

    assert_eq!(
        runtime::control_sql(
            "SELECT count(*) FROM pg_stat_activity WHERE
             application_name IN ('fixture-app-migration', 'fixture-maintenance')
             AND state = 'idle in transaction';",
        )
        .await
        .unwrap(),
        b"2\n"
    );
    drop(migration_exemption);
    timeout(
        Duration::from_secs(5),
        wait_for_sessions(
            "SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE
             application_name = 'fixture-app-migration');",
        ),
    )
    .await
    .unwrap();
    migration.kill().await.unwrap();
    let mut input = maintenance.stdin.take().unwrap();
    input.write_all(b"COMMIT;\n").await.unwrap();
    drop(input);
    assert!(
        timeout(Duration::from_secs(3), maintenance.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    drop(watchdog);
    runtime::control_sql("REVOKE rp_migrate_59183 FROM rp_app_59183;")
        .await
        .unwrap();
}
