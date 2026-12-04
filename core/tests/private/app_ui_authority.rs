use super::*;
use serde_json::json;

#[path = "app_ui_authority/postgres.rs"]
mod postgres;

const USER: &str = "39def303-0df8-428d-b68e-28310601e96e";
const PROVIDER: &str = "9505b365-5484-4082-8aaf-9a4ffbefb826";

fn proof() -> Value {
    json!({
        "providerId": PROVIDER,
        "providerRevision": 3,
        "issuer": "https://issuer.example.test",
        "subject": "oidc-user",
        "userId": USER,
        "expiresAt": 5_000,
    })
}

#[test]
fn legacy_oidc_proof_defaults_to_generation_zero_and_is_bound_to_the_user() {
    let proof: OidcProof = serde_json::from_value(proof()).unwrap();
    assert_eq!(proof.binding_generation, 0);
    assert!(proof.is_valid(USER, None, 4_999));
    assert!(proof.is_valid(USER, Some(PROVIDER), 4_999));
    assert!(!proof.is_valid(PROVIDER, None, 4_999));
    assert!(!proof.is_valid(USER, Some(USER), 4_999));
    assert!(!proof.is_valid(USER, Some(PROVIDER), 5_000));
}

#[test]
fn malformed_oidc_proofs_cannot_reach_the_trust_lookup() {
    for (field, invalid) in [
        ("providerId", json!("invalid")),
        ("providerRevision", json!(0)),
        ("providerRevision", json!(MAX_SAFE_INTEGER + 1)),
        ("bindingGeneration", json!(-1)),
        ("bindingGeneration", json!(MAX_SAFE_INTEGER + 1)),
        ("issuer", json!("")),
        ("issuer", json!("𐀀".repeat(1_025))),
        ("subject", json!("")),
        ("subject", json!("a".repeat(256))),
        ("subject", json!("subject with spaces")),
        ("userId", json!("invalid")),
        ("expiresAt", json!(0)),
        ("expiresAt", json!(MAX_DATE_MS + 1)),
    ] {
        let mut raw = proof();
        raw[field] = invalid;
        let parsed: OidcProof = serde_json::from_value(raw).unwrap();
        assert!(!parsed.is_valid(USER, Some(PROVIDER), 4_999), "{field}");
    }
    assert!(serde_json::from_value::<OidcProof>(json!({})).is_err());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL production peer fixture"]
async fn privileged_postgres_ui_authority_tracks_committed_policy() {
    postgres::tracks_committed_policy().await;
}

#[test]
fn releasing_a_decision_preserves_the_original_expiry() {
    let decision = || Decision {
        principal: Principal {
            user_id: USER.to_owned(),
            expires_at_ms: 5_000,
        },
        result: Some(json!({"ok": true})),
    };
    let checked = decision().require_unexpired(4_999).unwrap();
    assert_eq!(checked.principal.expires_at_ms, 5_000);
    assert_eq!(checked.result, Some(json!({"ok": true})));
    assert!(matches!(
        decision().require_unexpired(5_000),
        Err(AuthorizationError::Unauthorized)
    ));
}

#[tokio::test]
async fn malformed_frame_identity_or_cookie_hash_is_rejected_without_database_access() {
    let authority = Authority::default();
    let identity = Identity {
        app_id: "example.greeting",
        installation_id: "preview",
        generation: 1,
        uid: 20_000,
    };
    for (candidate, session, hash) in [
        (
            Identity {
                app_id: "example.greeting-",
                ..identity
            },
            USER,
            None,
        ),
        (
            Identity {
                installation_id: "Invalid",
                ..identity
            },
            USER,
            None,
        ),
        (
            Identity {
                generation: 0,
                ..identity
            },
            USER,
            None,
        ),
        (Identity { uid: 0, ..identity }, USER, None),
        (identity, "not-a-session", None),
        (identity, USER, Some("not-a-cookie-hash")),
    ] {
        assert!(matches!(
            authority.authorize(candidate, session, hash).await,
            Err(AuthorizationError::Unauthorized)
        ));
    }
}
