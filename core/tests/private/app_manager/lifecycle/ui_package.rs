use super::*;

const APP_ID: &str = "example.probe";
pub(super) const FIRST_INSTALL_UID: u32 = UID + 5;

pub(super) fn first_installation_id() -> String {
    catalog::catalog_installation_id(&BTreeMap::new(), APP_ID)
}

pub(super) async fn check_failed_first_install(
    controller: &Path,
    config: &Path,
    token: &Path,
    broken: &Release,
    healthy: &Release,
) {
    let id = first_installation_id();
    let mut journal = Journal::open(Path::new(ROOT)).unwrap();
    assert!(journal.slots().is_empty());
    // This dataless fixture does not run PostgreSQL for the allocator's UID vacancy query.
    journal
        .save(
            &id,
            Slot {
                app_id: APP_ID.into(),
                uid: FIRST_INSTALL_UID,
                authority_recorded: Some(false),
                storage_claimed: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
    drop(journal);

    let mut manager = mount_manager(controller, config, token, BootState::FreshInstall).await;
    ready_view().await;
    let failed = install(broken).await;
    assert_eq!(failed["install"]["status"], "failed", "{failed}");
    assert_eq!(
        failed["install"]["error"], "uiPackageUnavailable",
        "{failed}"
    );
    assert_eq!(failed["installations"], json!([]));
    let slot = &manager_status().await.unwrap()[&id];
    assert_eq!(slot["generation"], 0);
    assert_eq!(slot["uid"], FIRST_INSTALL_UID);
    assert!(slot["candidate"].is_null());
    assert!(!storage::directory(FIRST_INSTALL_UID).exists());

    let installed = install(healthy).await;
    if installed["install"]["status"] != "installed" {
        let path = format!("/v1/catalog/crash-log/{id}");
        let (_, diagnostics) = ui::tests::fixture_request("GET", &path, "", b"").await;
        panic!("Healthy fixture app did not install: {installed}; {diagnostics}");
    }
    assert_eq!(installed["install"]["installationId"], id);
    let slot = &manager_status().await.unwrap()[&id];
    assert_eq!(slot["generation"], 1);
    assert_eq!(slot["uid"], FIRST_INSTALL_UID);
    assert_eq!(slot["active"], healthy.version);
    assert_eq!(slot["running"], true);

    invoke(controller, &["remove", &id]).await.unwrap();
    invoke(controller, &["purge", &id]).await.unwrap();
    halt(&mut manager).await;
    assert!(!storage::directory(FIRST_INSTALL_UID).exists());
    Journal::open(Path::new(ROOT))
        .unwrap()
        .retire_installations()
        .unwrap();
}

async fn install(release: &Release) -> Value {
    let selection = json!({
        "appId": APP_ID,
        "version": release.version,
        "archiveSha256": release.archive_sha256,
        "approval": [monitoring_grant()],
    });
    let (status, reply) = ui::tests::fixture_request(
        "POST",
        "/v1/catalog/install",
        "Content-Type: application/json\r\n",
        &serde_json::to_vec(&selection).unwrap(),
    )
    .await;
    assert_eq!(status, 202, "{reply}");
    timeout(Duration::from_secs(10), async {
        loop {
            let view = manager_catalog(None, 200).await;
            if view["install"]["status"] != "installing" {
                return view;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap()
}

pub(super) async fn check_failed_boot(
    controller: &Path,
    config: &Path,
    token: &Path,
    broken: &Release,
) {
    let before = preseed(|slot| slot.active = Some(broken.clone()));
    let previous_process = app_process();
    let previous_grants = last_grants();

    let mut manager = mount_manager(controller, config, token, BootState::Recovery).await;
    let recovered = installation(controller).await;
    assert_eq!(recovered["active"], broken.version);
    assert_eq!(recovered["generation"], before.generation);
    assert_eq!(recovered["recoveryError"], "uiPackageUnavailable");
    assert_eq!(app_process(), previous_process);
    assert_eq!(last_grants(), previous_grants);

    let view = ready_view().await;
    assert!(view["lifecycle"].is_null());
    let row = catalog_row(&view);
    assert_eq!(row["state"], "recoveryRequired");
    assert_eq!(row["recoveryError"], "uiPackageUnavailable");
    let recover = lifecycle_input("recover", row, None);
    assert_eq!(
        manager_catalog(Some(&recover), 202).await["status"],
        "pending"
    );
    let failed = ui_outcome(&recover).await;
    assert_eq!(failed["status"], "failed", "{failed}");
    assert_eq!(failed["error"], "uiPackageUnavailable", "{failed}");
    assert_eq!(installation(controller).await, recovered);
    assert_eq!(last_grants(), previous_grants);
    halt(&mut manager).await;

    preseed(|slot| *slot = before);
}
