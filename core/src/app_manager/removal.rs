use super::{Manager, bad, gateway::identity, journal::Removal, runtime, storage, valid_id};
use serde::Deserialize;
use serde_json::json;
use std::{collections::BTreeSet, fmt, io};

pub(super) fn valid_domains(domains: &BTreeSet<String>) -> bool {
    domains.len() <= 32 && domains.iter().all(|domain| valid_id(domain))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Dependencies {
    open_handoffs: BTreeSet<String>,
    provider_dependencies: BTreeSet<String>,
}

impl Dependencies {
    fn check(&self, confirmed: &BTreeSet<String>) -> io::Result<()> {
        if !valid_domains(&self.open_handoffs)
            || !valid_domains(&self.provider_dependencies)
            || !self.open_handoffs.is_disjoint(&self.provider_dependencies)
        {
            return Err(bad("Invalid installation dependencies"));
        }
        if self.provider_dependencies != *confirmed {
            return Err(io::Error::other(ConfirmationRequired));
        }
        Ok(())
    }
}

#[derive(Debug)]
struct ConfirmationRequired;

impl fmt::Display for ConfirmationRequired {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Owner confirmation must name the affected provider features")
    }
}

impl std::error::Error for ConfirmationRequired {}

pub(super) fn confirmation_required(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|cause| cause.is::<ConfirmationRequired>())
}

impl Manager {
    pub(super) async fn remove(
        &mut self,
        id: &str,
        confirmed: Option<&BTreeSet<String>>,
    ) -> io::Result<()> {
        let mut slot = self.journal.slot(id)?.clone();
        match slot.removal {
            Removal::Removed | Removal::Purged => return Ok(()),
            Removal::Purging => return Err(bad("Data purge is in progress")),
            Removal::Installed | Removal::Removing => (),
        }
        if let Some(confirmed) = confirmed {
            slot.confirmed_provider_dependencies.clone_from(confirmed);
        }
        if slot.removal == Removal::Installed && slot.generation > 0 {
            let dependencies: Dependencies = self
                .gateway
                .query("removable", json!({"identity": identity(id, &slot)}))
                .await?;
            dependencies.check(&slot.confirmed_provider_dependencies)?;
        }
        slot.removal = Removal::Removing;
        slot.desired_running = false;
        self.journal.save(id, slot)?;
        let _writer = self.fence(id).await?;
        let mut slot = self.journal.slot(id)?.clone();
        if slot.generation > 0 {
            let body = json!({"identity": identity(id, &slot)});
            // A handoff can begin or commit before the broker is fenced. Require consent for
            // the affected domains now that no generation can change them.
            let dependencies: Dependencies = self.gateway.query("removable", body.clone()).await?;
            if let Err(error) = dependencies.check(&slot.confirmed_provider_dependencies) {
                if confirmation_required(&error) {
                    // The Owner can keep and reactivate the now-stopped installation.
                    slot.removal = Removal::Installed;
                    slot.confirmed_provider_dependencies.clear();
                    self.journal.save(id, slot)?;
                }
                return Err(error);
            }
            if !dependencies.open_handoffs.is_empty() {
                self.gateway.post("abort-handoffs", body).await?;
            }
        }
        if slot.generation > 0
            && slot.active.is_none()
            && slot.previous.is_none()
            && slot.written.is_none()
            && !slot.database_provisioned
        {
            let claimed = storage::reconcile_first_claim(id, &slot)?;
            if slot.storage_claimed != Some(claimed) {
                slot.storage_claimed = Some(claimed);
                self.journal.save(id, slot.clone())?;
            }
            if !claimed {
                storage::finish_unclaim(id, &slot)?;
            }
        }
        slot.removed_release = slot.active.take().as_ref().map(Into::into);
        slot.candidate = None;
        slot.previous = None;
        slot.recovery_required = false;
        slot.recovery_error = None;
        slot.grants_uncertain = None;
        slot.confirmed_provider_dependencies.clear();
        slot.removal = Removal::Removed;
        self.journal.save(id, slot)
    }

    pub(super) async fn abort_handoffs(&mut self, id: &str) -> io::Result<()> {
        self.wait_for_drain(id).await?;
        let mut slot = self.journal.slot(id)?.clone();
        if self.running.contains_key(id)
            || !matches!(slot.removal, Removal::Installed | Removal::Removed)
        {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "The installation must be stopped before recovering a handoff",
            ));
        }
        let _writer = self.fence(id).await?;
        slot = self.journal.slot(id)?.clone();
        if slot.desired_running {
            // Keep a crashed generation stopped across a manager restart after recovery.
            slot.desired_running = false;
            self.journal.save(id, slot.clone())?;
        }
        self.gateway
            .post("abort-handoffs", json!({"identity": identity(id, &slot)}))
            .await
    }

    pub(super) async fn purge(&mut self, id: &str) -> io::Result<()> {
        let mut slot = self.journal.slot(id)?.clone();
        match slot.removal {
            Removal::Purged => return Ok(()),
            Removal::Removed | Removal::Purging => (),
            _ => return Err(bad("Data purge requires a completed removal")),
        }
        let _writer = self.fence(id).await?;
        slot = self.journal.slot(id)?.clone();
        slot.removal = Removal::Purging;
        self.journal.save(id, slot.clone())?;
        self.ui.crash_logs.purge(id);
        if slot.generation > 0 {
            self.gateway
                .post("purge-data", json!({"identity":identity(id,&slot)}))
                .await?;
            if slot.database_provisioned {
                runtime::purge_database(slot.uid).await?;
            }
            storage::purge(id, &slot)?;
        }
        slot.written = None;
        slot.candidate = None;
        slot.removed_release = None;
        slot.removed_data_required = None;
        slot.database_provisioned = false;
        slot.storage_claimed = Some(false);
        slot.recovery_required = false;
        slot.recovery_error = None;
        slot.removal = Removal::Purged;
        self.journal.save(id, slot)
    }
}
