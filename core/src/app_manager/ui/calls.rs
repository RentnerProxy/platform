use std::{future::Future, time::Duration};

use axum::body::Body;
use hyper::{Response, StatusCode, body::Incoming, header::HeaderValue};
use serde::Deserialize;
use serde_json::{json as value, value::RawValue};
use tokio::time::{Instant, sleep_until};

use super::{
    MAX_JSON_BYTES, Registry,
    authority::{AuthorizationError, Identity},
    frame_tokens::FrameUse,
    frames::now_ms,
    json, json_object, protected, read_body_limited, valid_id,
};

const MAX_CALL_BYTES: usize = MAX_JSON_BYTES + 4_096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Call<'a> {
    session_id: String,
    idempotency_key: String,
    binding: Binding,
    #[serde(borrow)]
    payload: &'a RawValue,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Binding {
    Frame { token: String, origin: String },
    HostTable,
}

pub(super) async fn invoke(
    registry: &Registry,
    installation_id: &str,
    generation: u64,
    id: &str,
    incoming: Incoming,
) -> Result<Response<Body>, StatusCode> {
    let bytes = read_body_limited(incoming, MAX_CALL_BYTES).await?;
    let call: Call<'_> = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
    if !valid_id(&call.idempotency_key) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let payload_bytes = call.payload.get().as_bytes();
    if payload_bytes.len() > MAX_JSON_BYTES {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let payload = json_object(payload_bytes).ok_or(StatusCode::BAD_REQUEST)?;
    let body = bytes.slice_ref(payload_bytes);
    let keys = registry
        .frame_keys
        .as_deref()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let frame = if let Binding::Frame { token, origin } = &call.binding {
        let grant = keys
            .open(token, origin, FrameUse::Rpc, now_ms()?)
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if grant.session_id != call.session_id
            || grant.installation_id != installation_id
            || grant.generation != generation
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        Some(grant)
    } else {
        None
    };
    let entry = registry.entry(installation_id, generation)?;
    let metadata = &entry.package.metadata;
    if frame
        .as_ref()
        .is_some_and(|grant| grant.app_id != metadata.app_id || grant.uid != metadata.uid)
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let identity = Identity {
        app_id: &metadata.app_id,
        installation_id,
        generation,
        uid: metadata.uid,
    };
    let host_table = matches!(call.binding, Binding::HostTable);
    protected(&entry, async {
        let operation = entry
            .package
            .operations
            .get(id)
            .ok_or(StatusCode::NOT_FOUND)?;
        if host_table && !operation.access.is_host_table_operation() {
            return Err(StatusCode::FORBIDDEN);
        }
        if !operation.access.valid_resource(&payload) || !operation.request.is_valid(&payload) {
            return Err(StatusCode::BAD_REQUEST);
        }
        let actor = registry
            .authority
            .authorize_call(
                identity,
                &call.session_id,
                &operation.access,
                &payload,
                None,
                host_table,
            )
            .await
            .map_err(authority_status)?;
        let scope = serde_json::to_vec(&value!([
            "app-ui-idempotency:v1",
            actor.principal.user_id,
            identity.installation_id,
            identity.generation,
            id,
            call.idempotency_key,
        ]))
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let idempotency = HeaderValue::from_str(&keys.scope_call_idempotency(&scope))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let expires_at = u64::try_from(actor.principal.expires_at_ms)
            .map_err(|_| StatusCode::UNAUTHORIZED)?
            .min(frame.map_or(u64::MAX, |grant| grant.expires_at));
        let started = Instant::now();
        let deadline = started
            .checked_add(remaining_until(expires_at, now_ms()?)?)
            .ok_or(StatusCode::UNAUTHORIZED)?;
        before_expiry(deadline, async {
            let result = entry.invoke(id, &idempotency, body, &payload).await?;
            remaining_until(expires_at, now_ms()?)?;
            let checked = registry
                .authority
                .authorize_call(
                    identity,
                    &call.session_id,
                    &operation.access,
                    &payload,
                    Some(result),
                    host_table,
                )
                .await
                .map_err(authority_status)?;
            if actor.principal.user_id != checked.principal.user_id {
                return Err(StatusCode::UNAUTHORIZED);
            }
            let reply = json(
                &checked.result.ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
                MAX_JSON_BYTES,
            )?;
            // Renewal during the call does not extend the authority used to dispatch it.
            let checked_expiry = u64::try_from(checked.principal.expires_at_ms)
                .map_err(|_| StatusCode::UNAUTHORIZED)?;
            remaining_until(expires_at.min(checked_expiry), now_ms()?)?;
            Ok(reply)
        })
        .await
    })
    .await
}

fn remaining_until(expires_at: u64, now: u64) -> Result<Duration, StatusCode> {
    expires_at
        .checked_sub(now)
        .filter(|remaining| *remaining > 0)
        .map(Duration::from_millis)
        .ok_or(StatusCode::UNAUTHORIZED)
}

async fn before_expiry<T>(
    deadline: Instant,
    work: impl Future<Output = Result<T, StatusCode>>,
) -> Result<T, StatusCode> {
    if Instant::now() >= deadline {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let result = tokio::select! {
        biased;
        () = sleep_until(deadline) => return Err(StatusCode::UNAUTHORIZED),
        result = work => result,
    }?;
    if Instant::now() >= deadline {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(result)
}

fn authority_status(error: AuthorizationError) -> StatusCode {
    match error {
        AuthorizationError::Invalid => StatusCode::BAD_REQUEST,
        AuthorizationError::Unauthorized => StatusCode::UNAUTHORIZED,
        AuthorizationError::Forbidden => StatusCode::FORBIDDEN,
        AuthorizationError::NotFound => StatusCode::NOT_FOUND,
        AuthorizationError::Preparing | AuthorizationError::Unavailable => {
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn expiry_requires_positive_time_remaining() {
        assert_eq!(remaining_until(5_000, 4_999), Ok(Duration::from_millis(1)));
        assert_eq!(remaining_until(5_000, 5_000), Err(StatusCode::UNAUTHORIZED));
        assert_eq!(remaining_until(5_000, 5_001), Err(StatusCode::UNAUTHORIZED));
    }

    #[tokio::test(start_paused = true)]
    async fn expired_authority_never_dispatches_and_late_results_are_discarded() {
        let attempted = Cell::new(false);
        assert_eq!(
            before_expiry(Instant::now(), async {
                attempted.set(true);
                Ok(())
            })
            .await,
            Err(StatusCode::UNAUTHORIZED)
        );
        assert!(!attempted.get());

        let deadline = Instant::now() + Duration::from_secs(1);
        assert_eq!(
            before_expiry(deadline, async {
                attempted.set(true);
                sleep_until(deadline).await;
                Ok(())
            })
            .await,
            Err(StatusCode::UNAUTHORIZED)
        );
        assert!(attempted.get());
        assert_eq!(
            before_expiry(Instant::now() + Duration::from_secs(1), async {
                Err::<(), _>(StatusCode::FORBIDDEN)
            })
            .await,
            Err(StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn call_idempotency_matches_the_previous_web_scope() {
        let keys = super::super::frame_tokens::FrameKeys::from_root(&[24; 32]).unwrap();
        let compact_scope = br#"["app-ui-idempotency:v1","39def303-0df8-428d-b68e-28310601e96e","demo",1,"greeting","client-operation"]"#;
        assert_eq!(
            keys.scope_call_idempotency(compact_scope),
            "eed7640ca2c39af8becf25d7c2825a7c29d5f39515b54bb258b61930fc41b89d"
        );
    }
}
