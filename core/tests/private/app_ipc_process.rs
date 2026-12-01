use std::os::fd::AsRawFd;

use super::*;
use crate::app_ipc::process::{LaunchDeadline, ManagerPipe, StopMode, Watchdog};
use tokio::{io::AsyncWriteExt, net::unix::pipe, time::Instant};

#[tokio::test]
async fn watchdog_handoff_and_revocation_preserve_the_wire_protocol() {
    let scratch = Scratch::create(&env::temp_dir());
    let controller = scratch.path("controller");
    // The local peer records the launch and all control bytes up to EOF.
    fs::write(&controller, "#!/bin/sh\nexec cat > \"$0.frame\"\n").unwrap();
    fs::set_permissions(&controller, fs::Permissions::from_mode(0o700)).unwrap();
    let lock = fs::File::create(scratch.path("lock")).unwrap();
    let config = launch(TEST_UID, scratch.path("app"), scratch.path("data"));
    let stderr = fs::File::create(scratch.path("stderr")).unwrap();

    for (mode, expected_control) in [
        (StopMode::Graceful, b"g".as_slice()),
        (StopMode::Appliance, b"a".as_slice()),
        (StopMode::Immediate, b"".as_slice()),
    ] {
        let deadline =
            LaunchDeadline::from_instant(Instant::now() + Duration::from_secs(5)).unwrap();
        let watchdog = Watchdog::start(
            &controller,
            &config,
            "fixture",
            &lock,
            Some(&stderr),
            deadline,
        )
        .await
        .unwrap();
        let (writer, reader) = pipe::pipe().unwrap();
        let manager = ManagerPipe::Pipe(reader);
        drop(writer);
        watchdog
            .stop(mode, Duration::from_secs(1), manager.revoked())
            .await
            .unwrap();

        let bytes = fs::read(scratch.path("controller.frame")).unwrap();
        let (frame, control) = bytes.split_at(bytes.iter().position(|b| *b == b'\n').unwrap());
        let request: Value = serde_json::from_slice(frame).unwrap();
        assert_eq!(request["config"], serde_json::to_value(&config).unwrap());
        assert_eq!(request["bootstrap"], "fixture");
        assert_eq!(request["lock_fd"], lock.as_raw_fd());
        assert_eq!(request["deadline"], serde_json::to_value(deadline).unwrap());
        assert_eq!(&control[1..], expected_control);
    }
}

#[tokio::test]
async fn watchdog_stop_reports_the_peers_exit_with_revocation_still_pending() {
    let scratch = Scratch::create(&env::temp_dir());
    let controller = scratch.path("controller");
    // Reading the graceful byte before exiting makes completion independent of EOF.
    fs::write(&controller, "#!/bin/sh\nIFS= read -r frame || exit 1\nbyte=$(dd bs=1 count=1 2>/dev/null)\n[ \"$byte\" = g ] || exit 1\nexit 0\n").unwrap();
    fs::set_permissions(&controller, fs::Permissions::from_mode(0o700)).unwrap();
    let lock = fs::File::create(scratch.path("lock")).unwrap();
    let config = launch(TEST_UID, scratch.path("app"), scratch.path("data"));
    let deadline = LaunchDeadline::from_instant(Instant::now() + Duration::from_secs(5)).unwrap();
    let watchdog = Watchdog::start(&controller, &config, "fixture", &lock, None, deadline)
        .await
        .unwrap();
    let (_live_manager, reader) = pipe::pipe().unwrap();
    let manager = ManagerPipe::Pipe(reader);
    watchdog
        .stop(
            StopMode::Graceful,
            Duration::from_secs(1),
            manager.revoked(),
        )
        .await
        .unwrap();

    fs::write(
        &controller,
        "#!/bin/sh\nIFS= read -r frame || exit 1\nexit 23\n",
    )
    .unwrap();
    let deadline = LaunchDeadline::from_instant(Instant::now() + Duration::from_secs(5)).unwrap();
    let mut watchdog = Watchdog::start(&controller, &config, "fixture", &lock, None, deadline)
        .await
        .unwrap();
    assert_eq!(watchdog.wait().await.unwrap().code(), Some(23));
    let error = watchdog
        .stop(StopMode::Graceful, Duration::ZERO, manager.revoked())
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "Native app process exited unsuccessfully"
    );
}

#[tokio::test]
async fn watchdog_rejects_oversized_and_expired_requests_before_spawn() {
    let scratch = Scratch::create(&env::temp_dir());
    let missing = scratch.path("missing-controller");
    let lock = fs::File::create(scratch.path("lock")).unwrap();
    let config = launch(TEST_UID, scratch.path("app"), scratch.path("data"));
    let live = LaunchDeadline::from_instant(Instant::now() + Duration::from_secs(5)).unwrap();
    let oversized = "x".repeat(32 * 1024);
    let error = Watchdog::start(&missing, &config, &oversized, &lock, None, live)
        .await
        .err()
        .unwrap();
    assert_eq!(error.to_string(), "App watchdog request is too large");
    let expired = serde_json::from_value(json!({"secs": 0, "nanos": 0})).unwrap();
    let error = Watchdog::start(&missing, &config, "fixture", &lock, None, expired)
        .await
        .err()
        .unwrap();
    assert_eq!(error.raw_os_error(), Some(libc::ETIMEDOUT));
}

#[tokio::test]
async fn manager_pipe_enforces_the_frame_boundary_and_revokes_on_eof() {
    let (mut writer, reader) = pipe::pipe().unwrap();
    let manager = ManagerPipe::Pipe(reader);
    let mut config = launch(TEST_UID, "/package/app".into(), "/app/data".into());
    config.installation_id = "m".repeat(1024);
    let mut frame = serde_json::to_vec(&config).unwrap();
    frame.push(b'\n');
    writer.write_all(&frame).await.unwrap();
    let decoded: LaunchConfig = manager.launch(frame.len()).await.unwrap();
    assert_eq!(decoded.installation_id, config.installation_id);
    assert!(!manager.revocation_pending().unwrap());
    writer.write_all(b"ga").await.unwrap();
    drop(writer);
    assert!(matches!(manager.stop_request().await, StopMode::Graceful));
    assert!(matches!(manager.stop_request().await, StopMode::Appliance));
    assert!(manager.revocation_pending().unwrap());
    manager.revoked().await;

    for (bytes, limit) in [
        (b"1234\n".as_slice(), 4),
        (b"12\n3", 4),
        (b"x\n", 2),
        (b"12", 8),
    ] {
        let (mut writer, reader) = pipe::pipe().unwrap();
        writer.write_all(bytes).await.unwrap();
        drop(writer);
        let error = ManagerPipe::Pipe(reader)
            .launch::<LaunchConfig>(limit)
            .await
            .err()
            .unwrap();
        assert_eq!(error.to_string(), "Invalid manager launch request");
    }
}
