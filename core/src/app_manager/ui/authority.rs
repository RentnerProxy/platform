use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Deserialize;
use serde_json::Value;
use time::OffsetDateTime;
use tokio::{net::UnixStream, sync::Semaphore, time::timeout};
use tokio_postgres::{Client, Config, IsolationLevel, NoTls, Transaction, config::SslMode};
use tokio_util::task::AbortOnDropHandle;

use crate::{
    app_install::grants::{Capability, Grant, MAX_GRANTS},
    app_ipc::filesystem::require_safe_parents,
};

use super::{
    super::valid_id,
    operation_policy::{Subject, decode_pending_grant, valid_declared_grant},
    package::Access,
};

const DATABASE_SOCKET: &str = "/run/rentnerproxy/app-db/.s.PGSQL.5432";
const DATABASE_UID: u32 = 999;
const MAX_CONNECTIONS: usize = 4;
const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(3);
const ACTIVE_OWNER_ADVISORY_LOCK: i64 = 7_421_907;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

type Authorization<T> = Result<T, AuthorizationError>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum AuthorizationError {
    Unauthorized,
    Forbidden,
    Invalid,
    NotFound,
    Preparing,
    Unavailable,
}

impl From<tokio_postgres::Error> for AuthorizationError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::Unavailable
    }
}

#[derive(Clone, Copy)]
pub(super) struct Identity<'a> {
    pub(super) app_id: &'a str,
    pub(super) installation_id: &'a str,
    pub(super) generation: u64,
    pub(super) uid: u32,
}

pub(super) struct Principal {
    pub(super) user_id: String,
    pub(super) expires_at_ms: i64,
}

pub(super) struct AuthorizedCall {
    pub(super) principal: Principal,
    pub(super) result: Option<Value>,
}

struct Call<'a> {
    access: &'a Access,
    payload: &'a Value,
    result: Option<Value>,
    host_table: bool,
}

impl Call<'_> {
    fn needs_grants(&self) -> bool {
        self.host_table
            || self.access.resource.is_some()
            || (self.result.is_some() && self.access.results.is_some())
    }
}

struct Decision {
    principal: Principal,
    result: Option<Value>,
}

impl Decision {
    fn require_unexpired(self, now: i64) -> Authorization<Self> {
        (self.principal.expires_at_ms > now)
            .then_some(self)
            .ok_or(AuthorizationError::Unauthorized)
    }
}

struct Connection {
    client: Client,
    _driver: AbortOnDropHandle<()>,
}

struct Pool {
    permits: Semaphore,
    idle: Mutex<Vec<Connection>>,
}

#[derive(Clone)]
pub(super) struct Authority(Arc<Pool>);

impl Default for Authority {
    fn default() -> Self {
        Self(Arc::new(Pool {
            permits: Semaphore::new(MAX_CONNECTIONS),
            idle: Mutex::new(Vec::new()),
        }))
    }
}

impl Authority {
    pub(super) async fn touch_session(&self, session_id: &str, user_id: &str) {
        // Avoid upgrading the shared session lock held during authorization.
        let _ = timeout(Duration::from_millis(300), async {
            let _permit = self.0.permits.try_acquire().ok()?;
            let connection = self.connection().await.ok()?;
            let result = connection
                .client
                .query_one(
                    "SELECT rentnerproxy.app_ui_touch_session($1::text::uuid, $2::text::uuid)",
                    &[&session_id, &user_id],
                )
                .await;
            self.recycle(connection);
            result.ok()
        })
        .await;
    }

    /// Reads current policy every time. For a document, its cookie hash must match the
    /// exact session in the frame grant. Opaque-origin subresources carry only the grant.
    pub(super) async fn authorize(
        &self,
        identity: Identity<'_>,
        session_id: &str,
        document_session_hash: Option<&str>,
    ) -> Authorization<Principal> {
        self.snapshot(identity, session_id, document_session_hash, None)
            .await
            .map(|decision| decision.principal)
    }

    /// Authorize before a call and again after the app answers. Result filtering occurs
    /// within the second transaction, under the same authorization locks.
    pub(super) async fn authorize_call(
        &self,
        identity: Identity<'_>,
        session_id: &str,
        access: &Access,
        payload: &Value,
        result: Option<Value>,
        host_table: bool,
    ) -> Authorization<AuthorizedCall> {
        let decision = self
            .snapshot(
                identity,
                session_id,
                None,
                Some(Call {
                    access,
                    payload,
                    result,
                    host_table,
                }),
            )
            .await?;
        Ok(AuthorizedCall {
            principal: decision.principal,
            result: decision.result,
        })
    }

    async fn snapshot(
        &self,
        identity: Identity<'_>,
        session_id: &str,
        document_session_hash: Option<&str>,
        call: Option<Call<'_>>,
    ) -> Authorization<Decision> {
        if !valid_uuid(session_id)
            || !valid_app_id(identity.app_id)
            || !valid_id(identity.installation_id)
            || !(1..=MAX_SAFE_INTEGER as u64).contains(&identity.generation)
            || !(20_000..=59_999).contains(&identity.uid)
            || document_session_hash.is_some_and(|hash| {
                hash.len() != 64
                    || !hash
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
        {
            return Err(AuthorizationError::Unauthorized);
        }

        timeout(
            AUTHORIZATION_TIMEOUT,
            self.authorize_bounded(identity, session_id, document_session_hash, call),
        )
        .await
        .map_err(|_| AuthorizationError::Unavailable)?
    }

    async fn authorize_bounded(
        &self,
        identity: Identity<'_>,
        session_id: &str,
        document_session_hash: Option<&str>,
        call: Option<Call<'_>>,
    ) -> Authorization<Decision> {
        let _permit = self
            .0
            .permits
            .acquire()
            .await
            .map_err(|_| AuthorizationError::Unavailable)?;
        let mut connection = self.connection().await?;
        // READ COMMITTED matches the web path. After waiting for the policy lock, reads
        // must observe the changes of the writer that just released the exclusive lock.
        let transaction = connection
            .client
            .build_transaction()
            .isolation_level(IsolationLevel::ReadCommitted)
            .start()
            .await?;
        let result = read_authority(
            &transaction,
            identity,
            session_id,
            document_session_hash,
            call,
        )
        .await;
        transaction.rollback().await?;
        self.recycle(connection);
        result?.require_unexpired(now_ms())
    }

    async fn connection(&self) -> Authorization<Connection> {
        {
            let mut idle = self
                .0
                .idle
                .lock()
                .map_err(|_| AuthorizationError::Unavailable)?;
            while let Some(connection) = idle.pop() {
                if !connection.client.is_closed() {
                    return Ok(connection);
                }
            }
        }
        let path = Path::new(DATABASE_SOCKET);
        require_safe_parents(path, DATABASE_UID).map_err(|_| AuthorizationError::Unavailable)?;
        let stream = UnixStream::connect(path)
            .await
            .map_err(|_| AuthorizationError::Unavailable)?;
        if stream
            .peer_cred()
            .map_err(|_| AuthorizationError::Unavailable)?
            .uid()
            != DATABASE_UID
        {
            return Err(AuthorizationError::Unavailable);
        }
        let (client, connection) = Config::new()
            .user("rentnerproxy_app_ui")
            .dbname("rentnerproxy")
            .application_name("rentnerproxy-app-ui")
            .ssl_mode(SslMode::Disable)
            .options("-c search_path=pg_catalog,pg_temp -c statement_timeout=2500 -c lock_timeout=1500 -c transaction_timeout=2500")
            .connect_raw(stream, NoTls)
            .await?;
        let driver = tokio::spawn(async move {
            // A disconnected driver invalidates the client. Never log query arguments.
            let _ = connection.await;
        });
        Ok(Connection {
            client,
            _driver: AbortOnDropHandle::new(driver),
        })
    }

    fn recycle(&self, connection: Connection) {
        if !connection.client.is_closed()
            && let Ok(mut idle) = self.0.idle.lock()
        {
            idle.push(connection);
        }
    }
}

async fn read_authority(
    transaction: &Transaction<'_>,
    identity: Identity<'_>,
    session_id: &str,
    document_session_hash: Option<&str>,
    call: Option<Call<'_>>,
) -> Authorization<Decision> {
    transaction
        .query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1)",
            &[&ACTIVE_OWNER_ADVISORY_LOCK],
        )
        .await?;
    let owner = transaction
        .query_opt(
            "SELECT user_id::text FROM rentnerproxy.sessions WHERE id = $1::text::uuid",
            &[&session_id],
        )
        .await?
        .ok_or(AuthorizationError::Unauthorized)?;
    let user_id: String = owner.try_get(0)?;
    let user = transaction
        .query_opt(
            "SELECT status, oidc_provider_id FROM rentnerproxy.app_ui_lock_user($1::text::uuid)",
            &[&user_id],
        )
        .await?
        .ok_or(AuthorizationError::Unauthorized)?;
    if user.try_get::<_, &str>(0)? != "active" {
        return Err(AuthorizationError::Unauthorized);
    }
    let managed_provider: Option<&str> = user.try_get(1)?;
    let roles = transaction
        .query(
            "SELECT role_id, role_key FROM rentnerproxy.app_ui_lock_roles($1::text::uuid)",
            &[&user_id],
        )
        .await?;
    let mut role_ids = Vec::with_capacity(roles.len());
    let mut owner = false;
    for role in &roles {
        role_ids.push(role.try_get::<_, &str>(0)?);
        owner |= role.try_get::<_, &str>(1)? == "owner";
    }
    let session = transaction.query_opt(
        "SELECT expires_at_ms, oidc_proof FROM rentnerproxy.app_ui_lock_session($1::text::uuid, $2::text::uuid, $3::text)",
        &[&session_id, &user_id, &document_session_hash],
    ).await?.ok_or(AuthorizationError::Unauthorized)?;
    let session_expiry: i64 = session.try_get(0)?;
    if session_expiry <= now_ms() {
        return Err(AuthorizationError::Unauthorized);
    }
    let platform_permissions =
        if owner {
            Vec::new()
        } else {
            transaction.query(
            "SELECT DISTINCT pg_catalog.btrim(p.key) FROM rentnerproxy.role_permissions AS rp
             JOIN rentnerproxy.permissions AS p ON p.id = rp.permission_id
             WHERE rp.role_id = ANY ($1::text[]::uuid[]) LIMIT 257",
            &[&role_ids],
        ).await?.into_iter().map(|row| row.try_get::<_, String>(0)).collect::<Result<Vec<_>, _>>()?
        };
    if !owner
        && (platform_permissions.len() > 256
            || !platform_permissions.iter().any(|key| key == "app.access"))
    {
        return Err(AuthorizationError::Unauthorized);
    }
    let proof: Option<Value> = session.try_get(1)?;
    let oidc_expiry =
        check_oidc_trust(transaction, &user_id, managed_provider, owner, proof).await?;

    let installation = transaction
        .query_opt(
            "SELECT app_id, uid FROM rentnerproxy.app_ui_lock_installation($1::text)",
            &[&identity.installation_id],
        )
        .await?
        .ok_or(AuthorizationError::Unauthorized)?;
    if installation.try_get::<_, &str>(0)? != identity.app_id
        || installation.try_get::<_, i64>(1)? != i64::from(identity.uid)
    {
        return Err(AuthorizationError::Unauthorized);
    }
    let generation = transaction
        .query_opt(
            "SELECT state, pg_catalog.floor(EXTRACT(EPOCH FROM lease_expires_at) * 1000)::bigint,
            has_ui, permission_keys
         FROM rentnerproxy.app_runtime_generations WHERE installation_id = $1 AND generation = $2",
            &[&identity.installation_id, &(identity.generation as i64)],
        )
        .await?
        .ok_or(AuthorizationError::Unauthorized)?;
    let expires_at_ms = session_expiry
        .min(generation.try_get::<_, i64>(1)?)
        .min(oidc_expiry.unwrap_or(session_expiry));
    if expires_at_ms <= now_ms() {
        return Err(AuthorizationError::Unauthorized);
    }
    match generation.try_get::<_, &str>(0)? {
        "preparing" => return Err(AuthorizationError::Preparing),
        "active" => (),
        _ => return Err(AuthorizationError::Unauthorized),
    }
    if !generation.try_get::<_, bool>(2)? {
        return Err(AuthorizationError::NotFound);
    }
    let declared: Vec<String> = serde_json::from_value(generation.try_get(3)?)
        .map_err(|_| AuthorizationError::Unavailable)?;
    if declared.len() > 64 || !declared.iter().all(|key| valid_permission(key)) {
        return Err(AuthorizationError::Unavailable);
    }
    let app_permissions = if owner && call.is_some() {
        declared
            .iter()
            .map(|key| format!("app:{}:{key}", identity.app_id))
            .collect()
    } else if !owner && !declared.is_empty() {
        // Foreign keys and the installation share lock keep assignments stable with the
        // other fields read during this authorization.
        if call.is_some() {
            let rows = transaction.query(
                "SELECT DISTINCT key FROM rentnerproxy.app_runtime_role_permissions
                 WHERE installation_id = $1 AND role_id = ANY ($2::text[]::uuid[]) AND key = ANY ($3::text[])",
                &[&identity.installation_id, &role_ids, &declared],
            ).await?;
            if rows.is_empty() {
                return Err(AuthorizationError::Forbidden);
            }
            rows.into_iter()
                .map(|row| {
                    row.try_get::<_, String>(0)
                        .map(|key| format!("app:{}:{key}", identity.app_id))
                })
                .collect::<Result<Vec<_>, _>>()?
        } else {
            let assignment = transaction.query_opt(
                "SELECT key FROM rentnerproxy.app_runtime_role_permissions
                 WHERE installation_id = $1 AND role_id = ANY ($2::text[]::uuid[]) AND key = ANY ($3::text[]) LIMIT 1",
                &[&identity.installation_id, &role_ids, &declared],
            ).await?;
            if assignment.is_none() {
                return Err(AuthorizationError::Forbidden);
            }
            Vec::new()
        }
    } else {
        Vec::new()
    };

    let result = if let Some(call) = call {
        let grants = if call.needs_grants() {
            read_call_grants(transaction, identity, &declared).await?
        } else {
            Vec::new()
        };
        Subject {
            app_id: identity.app_id,
            owner,
            platform_permissions: &platform_permissions,
            app_permissions: &app_permissions,
            grants: &grants,
        }
        .authorize(call.access, call.payload, call.result, call.host_table)?
    } else {
        None
    };
    Ok(Decision {
        principal: Principal {
            user_id,
            expires_at_ms,
        },
        result,
    })
}

async fn read_call_grants(
    transaction: &Transaction<'_>,
    identity: Identity<'_>,
    declared_permissions: &[String],
) -> Authorization<Vec<Grant>> {
    let generation = transaction
        .query_opt(
            "SELECT capabilities, provider_profiles, pending_grants
         FROM rentnerproxy.app_runtime_generations WHERE installation_id = $1 AND generation = $2",
            &[&identity.installation_id, &(identity.generation as i64)],
        )
        .await?
        .ok_or(AuthorizationError::Unauthorized)?;
    let capabilities: Vec<String> = serde_json::from_value(generation.try_get(0)?)
        .map_err(|_| AuthorizationError::Unavailable)?;
    let provider_profiles: Vec<String> = serde_json::from_value(generation.try_get(1)?)
        .map_err(|_| AuthorizationError::Unavailable)?;
    let pending: Option<Value> = generation.try_get(2)?;
    let mut grants = if let Some(pending) = pending.filter(|value| !value.is_null()) {
        let Value::Array(entries) = pending else {
            return Err(AuthorizationError::Unavailable);
        };
        if entries.len() > MAX_GRANTS {
            return Err(AuthorizationError::Unavailable);
        }
        entries
            .into_iter()
            .filter_map(decode_pending_grant)
            .collect::<Vec<_>>()
    } else {
        let limit = MAX_GRANTS as i64 + 1;
        let rows = transaction
            .query(
                "SELECT capability_id, scope, resource_id, allow_service, permission_key
             FROM rentnerproxy.app_runtime_grants WHERE installation_id = $1 LIMIT $2",
                &[&identity.installation_id, &limit],
            )
            .await?;
        if rows.len() > MAX_GRANTS {
            return Err(AuthorizationError::Unavailable);
        }
        rows.into_iter()
            .map(|row| {
                Ok(Grant {
                    capability: Capability {
                        id: row.try_get(0)?,
                        scope: row.try_get(1)?,
                    },
                    resource_id: row.try_get(2)?,
                    allow_service: row.try_get(3)?,
                    permission_key: row.try_get(4)?,
                })
            })
            .collect::<Result<Vec<_>, tokio_postgres::Error>>()?
    };
    grants.retain(|grant| {
        valid_declared_grant(
            grant,
            identity.installation_id,
            &capabilities,
            &provider_profiles,
            declared_permissions,
        )
    });
    Ok(grants)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OidcProof {
    provider_id: String,
    provider_revision: i64,
    #[serde(default)]
    binding_generation: i64,
    issuer: String,
    subject: String,
    user_id: String,
    expires_at: i64,
}

impl OidcProof {
    fn is_valid(&self, user_id: &str, managed_provider: Option<&str>, now: i64) -> bool {
        valid_rfc_uuid(&self.provider_id)
            && valid_rfc_uuid(&self.user_id)
            && (1..=MAX_SAFE_INTEGER).contains(&self.provider_revision)
            && (0..=MAX_SAFE_INTEGER).contains(&self.binding_generation)
            && !self.issuer.is_empty()
            && self.issuer.encode_utf16().count() <= 2_048
            && (1..=255).contains(&self.subject.len())
            && self
                .subject
                .bytes()
                .all(|byte| (0x21..=0x7e).contains(&byte))
            && self.user_id == user_id
            && managed_provider.is_none_or(|provider| provider == self.provider_id)
            && (1..=MAX_DATE_MS).contains(&self.expires_at)
            && self.expires_at > now
    }
}

async fn check_oidc_trust(
    transaction: &Transaction<'_>,
    user_id: &str,
    managed_provider: Option<&str>,
    owner: bool,
    proof: Option<Value>,
) -> Authorization<Option<i64>> {
    let Some(proof) = proof.filter(|proof| !proof.is_null()) else {
        return if managed_provider.is_none() {
            Ok(None)
        } else {
            Err(AuthorizationError::Unauthorized)
        };
    };
    let proof: OidcProof =
        serde_json::from_value(proof).map_err(|_| AuthorizationError::Unauthorized)?;
    if !proof.is_valid(user_id, managed_provider, now_ms()) {
        return Err(AuthorizationError::Unauthorized);
    }
    let trust = transaction.query_opt(
        "SELECT provider_enabled, provider_revision, issuer, binding_generation, role_source
         FROM rentnerproxy.app_ui_oidc_trust WHERE provider_id = $1 AND user_id = $2 AND subject = $3 LIMIT 2",
        &[&proof.provider_id, &user_id, &proof.subject],
    ).await?.ok_or(AuthorizationError::Unauthorized)?;
    let role_source: Option<&str> = trust.try_get(4)?;
    if trust.try_get::<_, bool>(0)?
        && trust.try_get::<_, i64>(1)? == proof.provider_revision
        && trust.try_get::<_, &str>(2)? == proof.issuer
        && trust.try_get::<_, i64>(3)? == proof.binding_generation
        && matches!(role_source, None | Some("local" | "provider"))
        && !(owner && (role_source == Some("provider") || managed_provider.is_some()))
    {
        Ok(Some(proof.expires_at))
    } else {
        Err(AuthorizationError::Unauthorized)
    }
}

fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

pub(super) fn valid_rfc_uuid(id: &str) -> bool {
    valid_uuid(id)
        && (matches!(id.as_bytes()[14], b'1'..=b'8')
            && matches!(
                id.as_bytes()[19].to_ascii_lowercase(),
                b'8' | b'9' | b'a' | b'b'
            )
            || id == "00000000-0000-0000-0000-000000000000"
            || id.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff"))
}

fn valid_app_id(id: &str) -> bool {
    fn label(value: &str, max: usize) -> bool {
        let bytes = value.as_bytes();
        bytes.len() <= max
            && bytes.first().is_some_and(u8::is_ascii_lowercase)
            && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
    }
    id.split_once('.')
        .is_some_and(|(namespace, name)| label(namespace, 32) && label(name, 64))
}

pub(super) fn valid_permission(key: &str) -> bool {
    let bytes = key.as_bytes();
    bytes.len() <= 32
        && bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

#[cfg(test)]
#[path = "../../../tests/private/app_ui_authority.rs"]
mod tests;
