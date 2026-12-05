use std::collections::HashSet;

use serde::Deserialize;
use serde_json::Value;

use crate::app_install::grants::{Capability, Grant, PLATFORM_DOCKER_RESOURCE};

use super::{
    super::valid_id,
    authority::{AuthorizationError, valid_permission, valid_rfc_uuid},
    package::{Access, MAX_APP_CURSOR_LENGTH, Results},
};

const PROXY_HOSTS: &str = "proxyHosts";
const ALL_PROXY_HOSTS: &str = "allProxyHosts";
const ALL_HOSTS: &str = "all";
// Keep in sync with APP_HOST_TABLE.maxHosts.
const MAX_HOST_TABLE_IDS: usize = 100;

struct CapabilityPolicy {
    scope: &'static str,
    platform_permissions: &'static [&'static str],
    support: bool,
    all_hosts: bool,
}

fn capability_policy(id: &str) -> Option<CapabilityPolicy> {
    // Keep in sync with appCapabilitySchema and the user policy in authority-policy.server.ts.
    let (scope, permissions): (&'static str, &'static [&'static str]) = match id {
        "proxy.hosts.read.v1"
        | "diagnostics.upstream.probe.v1"
        | "diagnostics.upstream.probe.v2" => (PROXY_HOSTS, &["proxy_hosts.view"]),
        "proxy.hosts.manage-owned.v1" => (
            "ownedProxyHosts",
            &[
                "proxy_hosts.create",
                "proxy_hosts.update",
                "proxy_hosts.delete",
            ],
        ),
        "notifications.publish.v1" | "notifications.incidents.manage.v1" => {
            ("installation", &["notifications.manage"])
        }
        "docker.inventory.observe.v1" => ("dockerConnections", &["docker_discovery.view"]),
        "dns.challenge.manage.v1" => ("dnsZones", &["dns_connections.manage"]),
        "engine.contributions.submit.v1" => ("ownedEngineResources", &[]),
        "identity.provider.register.v1" => ("identityProviders", &[]),
        "access.logs.read.v1" => (PROXY_HOSTS, &["proxy-access-logs:view"]),
        "security.enforcement.contribute.v1" => ("ownedEngineResources", &["crowdsec.update"]),
        "app.audit.record" | "app.events.subscribe" => ("installation", &["app.access"]),
        "app.secret.read" => ("secretReferences", &[]),
        "app.provider.register" => ("providerProfiles", &["app.access"]),
        _ => return None,
    };
    Some(CapabilityPolicy {
        scope,
        platform_permissions: permissions,
        support: matches!(
            id,
            "app.audit.record"
                | "app.events.subscribe"
                | "app.secret.read"
                | "app.provider.register"
        ),
        all_hosts: matches!(
            id,
            "proxy.hosts.read.v1"
                | "diagnostics.upstream.probe.v1"
                | "diagnostics.upstream.probe.v2"
        ),
    })
}

/// Preparing-generation grants are stored as flat JSON using the same names as the SQL row.
/// A pending array, even an empty one, takes precedence over installation grants.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingGrant {
    capability_id: String,
    scope: String,
    resource_id: String,
    allow_service: bool,
    permission_key: Value,
}

pub(super) fn decode_pending_grant(value: Value) -> Option<Grant> {
    let pending: PendingGrant = serde_json::from_value(value).ok()?;
    let permission_key = match pending.permission_key {
        Value::Null => None,
        Value::String(key) => Some(key),
        _ => return None,
    };
    Some(Grant {
        capability: Capability {
            id: pending.capability_id,
            scope: pending.scope,
        },
        resource_id: pending.resource_id,
        allow_service: pending.allow_service,
        permission_key,
    })
}

pub(super) fn valid_declared_grant(
    grant: &Grant,
    installation_id: &str,
    capabilities: &[String],
    provider_profiles: &[String],
    declared_permissions: &[String],
) -> bool {
    let Some(policy) = capability_policy(&grant.capability.id) else {
        return false;
    };
    let scope = grant.capability.scope.as_str();
    let resource = grant.resource_id.as_str();
    (scope == policy.scope || (scope == ALL_PROXY_HOSTS && policy.all_hosts))
        && (policy.support || capabilities.contains(&grant.capability.id))
        && valid_id(resource)
        && (scope != "installation" || resource == installation_id)
        && (scope != "dockerConnections" || resource == PLATFORM_DOCKER_RESOURCE)
        && (scope != ALL_PROXY_HOSTS || resource == ALL_HOSTS)
        && (scope != "providerProfiles"
            || (matches!(
                resource,
                "monitoring" | "docker-discovery" | "load-balancer" | "dns" | "oidc" | "crowdsec"
            ) && provider_profiles.iter().any(|profile| profile == resource)))
        && grant
            .permission_key
            .as_ref()
            .is_none_or(|key| valid_permission(key) && declared_permissions.contains(key))
}

pub(super) struct Subject<'a> {
    pub(super) app_id: &'a str,
    pub(super) owner: bool,
    pub(super) platform_permissions: &'a [String],
    pub(super) app_permissions: &'a [String],
    pub(super) grants: &'a [Grant],
}

impl Subject<'_> {
    fn app_permission(&self, key: &str) -> bool {
        self.app_permissions.iter().any(|permission| {
            permission
                .strip_prefix("app:")
                .and_then(|value| value.split_once(':'))
                == Some((self.app_id, key))
        })
    }

    fn resource_authorized(&self, capability: &Capability, resource_id: &str) -> bool {
        self.grants.iter().any(|grant| {
            let exact = grant.capability == *capability && grant.resource_id == resource_id;
            let all = capability.scope == PROXY_HOSTS
                && grant.capability.id == capability.id
                && grant.capability.scope == ALL_PROXY_HOSTS
                && grant.resource_id == ALL_HOSTS;
            if !exact && !all {
                return false;
            }
            let Some(policy) = capability_policy(&grant.capability.id) else {
                return false;
            };
            if all && !policy.all_hosts {
                return false;
            }
            let app_permission = grant
                .permission_key
                .as_deref()
                .is_some_and(|key| self.app_permission(key));
            if grant.permission_key.is_some() && !app_permission {
                return false;
            }
            if policy.platform_permissions.is_empty() {
                return app_permission;
            }
            self.owner
                || policy
                    .platform_permissions
                    .iter()
                    .any(|required| self.platform_permissions.iter().any(|key| key == *required))
        })
    }

    pub(super) fn authorize(
        &self,
        access: &Access,
        payload: &Value,
        result: Option<Value>,
        host_table: bool,
    ) -> Result<Option<Value>, AuthorizationError> {
        if !valid_permission(&access.permission_key) || !self.app_permission(&access.permission_key)
        {
            return Err(AuthorizationError::Forbidden);
        }
        if host_table {
            let policy = access
                .results
                .as_ref()
                .filter(|_| access.is_host_table_operation())
                .ok_or(AuthorizationError::Forbidden)?;
            if result.is_none() {
                self.authorize_host_table(&policy.capability, payload)?;
            }
        }
        if let Some(resource) = &access.resource {
            let id = payload
                .as_object()
                .and_then(|object| object.get(&resource.resource_id_field))
                .and_then(Value::as_str)
                .filter(|id| valid_id(id))
                .ok_or(AuthorizationError::Invalid)?;
            if !self.resource_authorized(&resource.capability, id) {
                return Err(AuthorizationError::Forbidden);
            }
        }
        match (&access.results, result) {
            (Some(policy), Some(result)) => self.filter_results(policy, result).map(Some),
            (_, result) => Ok(result),
        }
    }

    fn authorize_host_table(
        &self,
        capability: &Capability,
        payload: &Value,
    ) -> Result<(), AuthorizationError> {
        let ids = payload
            .get("proxyHostIds")
            .and_then(Value::as_array)
            .filter(|ids| (1..=MAX_HOST_TABLE_IDS).contains(&ids.len()))
            .ok_or(AuthorizationError::Invalid)?;
        let mut hosts = HashSet::with_capacity(ids.len());
        for id in ids {
            let id = id
                .as_str()
                .filter(|id| {
                    valid_rfc_uuid(id) && !id.bytes().any(|byte| byte.is_ascii_uppercase())
                })
                .ok_or(AuthorizationError::Invalid)?;
            if !hosts.insert(id) {
                return Err(AuthorizationError::Invalid);
            }
        }
        if hosts
            .into_iter()
            .all(|id| self.resource_authorized(capability, id))
        {
            Ok(())
        } else {
            Err(AuthorizationError::Forbidden)
        }
    }

    fn filter_results(
        &self,
        policy: &Results,
        mut result: Value,
    ) -> Result<Value, AuthorizationError> {
        let body = result.as_object_mut().ok_or(AuthorizationError::Invalid)?;
        if body
            .keys()
            .any(|key| key != &policy.list_field && key != "nextCursor")
        {
            return Err(AuthorizationError::Invalid);
        }
        if body
            .get("nextCursor")
            .is_some_and(|cursor| !valid_cursor(cursor))
        {
            return Err(AuthorizationError::Invalid);
        }
        let items = body
            .get_mut(&policy.list_field)
            .and_then(Value::as_array_mut)
            .ok_or(AuthorizationError::Invalid)?;
        items.retain(|item| {
            item.as_object()
                .and_then(|object| object.get(&policy.resource_id_field))
                .and_then(Value::as_str)
                .filter(|id| valid_id(id))
                .is_some_and(|id| self.resource_authorized(&policy.capability, id))
        });
        Ok(result)
    }
}

fn valid_cursor(cursor: &Value) -> bool {
    cursor.is_null()
        || cursor.as_str().is_some_and(|text| {
            (1..=MAX_APP_CURSOR_LENGTH).contains(&text.len())
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
}

#[cfg(test)]
#[path = "../../../tests/private/app_ui_operation_policy.rs"]
mod tests;
