use std::process::Stdio;

use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::sleep,
};

use super::*;
use crate::app_manager::ui::package::Results;

const SESSION: &str = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION: &str = "22222222-2222-4222-8222-222222222222";
const ROLE: &str = "33333333-3333-4333-8333-333333333333";
const FIRST_HOST: &str = "44444444-4444-4444-8444-444444444444";
const SECOND_HOST: &str = "55555555-5555-4555-8555-555555555555";
const HASH: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const WRONG_HASH: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const IDENTITY: Identity<'static> = Identity {
    app_id: "example.monitor",
    installation_id: "authority-fixture",
    generation: 1,
    uid: 20_001,
};

struct FixtureDb {
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
}

impl FixtureDb {
    fn connect() -> Self {
        let mut command = Command::new("gosu");
        command.args([
            "postgres",
            "/usr/lib/postgresql/18/bin/psql",
            "--no-psqlrc",
            "--no-password",
            "--host=/var/run/postgresql",
            "--username=rentnerproxy",
            "--dbname=rentnerproxy",
            "--quiet",
            "--no-align",
            "--tuples-only",
            "--set=ON_ERROR_STOP=1",
        ]);
        for (name, value) in [
            ("user", USER),
            ("provider", PROVIDER),
            ("session", SESSION),
            ("role", ROLE),
            ("first_host", FIRST_HOST),
            ("second_host", SECOND_HOST),
            ("hash", HASH),
            ("app", IDENTITY.app_id),
            ("installation", IDENTITY.installation_id),
            ("uid", "20001"),
        ] {
            command.arg(format!("--set={name}={value}"));
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            input,
            output,
        }
    }

    async fn sql(&mut self, sql: &str) -> Vec<String> {
        timeout(Duration::from_secs(5), async {
            self.input.write_all(sql.as_bytes()).await.unwrap();
            self.input
                .write_all(b"\n\\echo fixture-done\n")
                .await
                .unwrap();
            self.input.flush().await.unwrap();
            let mut rows = Vec::new();
            loop {
                let line = self
                    .output
                    .next_line()
                    .await
                    .unwrap()
                    .expect("fixture SQL stopped");
                if line == "fixture-done" {
                    return rows;
                }
                rows.push(line);
            }
        })
        .await
        .expect("fixture SQL timed out")
    }

    async fn generation(&mut self, fields: &str) {
        self.sql(&format!(
            "UPDATE rentnerproxy.app_runtime_generations SET {fields}
             WHERE installation_id = :'installation' AND generation = 1;"
        ))
        .await;
    }

    async fn close(mut self) {
        self.input.write_all(b"\\q\n").await.unwrap();
        let status = timeout(Duration::from_secs(5), self.child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
    }
}

pub(super) async fn tracks_committed_policy() {
    assert_eq!(
        std::env::var("RENTNERPROXY_TEST_UI_AUTHORITY_DB").as_deref(),
        Ok("isolated")
    );
    assert!(Path::new(DATABASE_SOCKET).exists());
    let mut db = FixtureDb::connect();
    db.sql(include_str!("seed.sql")).await;

    let authority = Authority::default();
    let principal = authority
        .authorize(IDENTITY, SESSION, Some(HASH))
        .await
        .unwrap();
    assert_eq!(principal.user_id, USER);
    let lease = db.sql("SELECT floor(EXTRACT(EPOCH FROM lease_expires_at) * 1000)::bigint FROM rentnerproxy.app_runtime_generations WHERE installation_id = :'installation';").await;
    assert_eq!(principal.expires_at_ms.to_string(), lease[0]);
    authority.touch_session(SESSION, USER).await;
    assert_eq!(
        db.sql("SELECT last_seen_at > now() - interval '1 minute' FROM rentnerproxy.sessions WHERE id = :'session';").await,
        ["t"]
    );

    check_session_and_generation(&mut db, &authority).await;
    check_grants_and_results(&mut db, &authority).await;
    check_oidc_trust(&mut db, &authority).await;
    check_policy_lock(&mut db, &authority).await;
    db.close().await;
}

async fn check_session_and_generation(db: &mut FixtureDb, authority: &Authority) {
    for (identity, session, hash) in [
        (IDENTITY, OTHER_SESSION, None),
        (IDENTITY, SESSION, Some(WRONG_HASH)),
        (
            Identity {
                app_id: "example.other",
                ..IDENTITY
            },
            SESSION,
            None,
        ),
        (
            Identity {
                installation_id: "absent-fixture",
                ..IDENTITY
            },
            SESSION,
            None,
        ),
        (
            Identity {
                uid: IDENTITY.uid + 1,
                ..IDENTITY
            },
            SESSION,
            None,
        ),
        (
            Identity {
                generation: 2,
                ..IDENTITY
            },
            SESSION,
            None,
        ),
    ] {
        assert_eq!(
            authority.authorize(identity, session, hash).await.err(),
            Some(AuthorizationError::Unauthorized)
        );
    }
    for (fields, error) in [
        ("state = 'preparing'", AuthorizationError::Preparing),
        ("state = 'revoked'", AuthorizationError::Unauthorized),
        (
            "state = 'active', has_ui = false",
            AuthorizationError::NotFound,
        ),
        (
            "has_ui = true, lease_expires_at = now() - interval '1 minute'",
            AuthorizationError::Unauthorized,
        ),
        (
            "lease_expires_at = now() + interval '15 minutes', permission_keys = '{}'",
            AuthorizationError::Unavailable,
        ),
        (
            r#"permission_keys = '["bad key"]'"#,
            AuthorizationError::Unavailable,
        ),
        (
            "permission_keys = (SELECT jsonb_agg('read'::text) FROM generate_series(1, 65))",
            AuthorizationError::Unavailable,
        ),
    ] {
        db.generation(fields).await;
        assert_eq!(
            authority.authorize(IDENTITY, SESSION, None).await.err(),
            Some(error)
        );
    }
    db.generation("permission_keys = '[]'").await;
    assert!(authority.authorize(IDENTITY, SESSION, None).await.is_ok());
    db.generation(r#"permission_keys = '["read"]'"#).await;
    db.sql("UPDATE rentnerproxy.users SET status = 'disabled' WHERE id = :'user';")
        .await;
    assert_eq!(
        authority.authorize(IDENTITY, SESSION, None).await.err(),
        Some(AuthorizationError::Unauthorized)
    );
    db.sql("UPDATE rentnerproxy.users SET status = 'active' WHERE id = :'user';
            UPDATE rentnerproxy.sessions SET expires_at = now() - interval '1 second' WHERE id = :'session';").await;
    assert_eq!(
        authority.authorize(IDENTITY, SESSION, None).await.err(),
        Some(AuthorizationError::Unauthorized)
    );
    db.sql("UPDATE rentnerproxy.sessions SET expires_at = now() + interval '1 hour' WHERE id = :'session';").await;
}

async fn check_grants_and_results(db: &mut FixtureDb, authority: &Authority) {
    let access = Access {
        permission_key: "read".to_owned(),
        resource: None,
        results: Some(Results {
            capability: Capability {
                id: "proxy.hosts.read.v1".into(),
                scope: "proxyHosts".into(),
            },
            list_field: "cells".into(),
            resource_id_field: "proxyHostId".into(),
        }),
    };
    let both = json!({"proxyHostIds": [FIRST_HOST, SECOND_HOST]});
    let result = json!({"cells": [{"proxyHostId": FIRST_HOST}, {"proxyHostId": SECOND_HOST}], "nextCursor":"page_2"});
    let call = |payload, result| {
        authority.authorize_call(IDENTITY, SESSION, &access, payload, result, true)
    };

    let admitted = call(&both, None).await.unwrap();
    assert_eq!(admitted.principal.user_id, USER);
    assert_eq!(admitted.result, None);
    db.sql(
        "DELETE FROM rentnerproxy.app_runtime_grants
            WHERE installation_id = :'installation' AND resource_id = :'second_host';",
    )
    .await;
    let checked = call(&both, Some(result.clone())).await.unwrap();
    assert_eq!(
        checked.result,
        Some(json!({"cells":[{"proxyHostId":FIRST_HOST}], "nextCursor":"page_2"}))
    );
    assert_eq!(
        call(&both, None).await.err(),
        Some(AuthorizationError::Forbidden)
    );

    let first = json!({"proxyHostIds": [FIRST_HOST]});
    let second = json!({"proxyHostIds": [SECOND_HOST]});
    db.generation("pending_grants = '[]'").await;
    assert_eq!(
        call(&first, None).await.err(),
        Some(AuthorizationError::Forbidden)
    );
    db.generation("pending_grants = jsonb_build_array(
        jsonb_build_object('capabilityId', 'proxy.hosts.read.v1', 'scope', 'proxyHosts',
                           'resourceId', :'second_host', 'allowService', false, 'permissionKey', 'read'),
        jsonb_build_object('capabilityId', 'proxy.hosts.read.v1', 'scope', 'proxyHosts',
                           'resourceId', :'first_host', 'allowService', false, 'permissionKey', false)
    )").await;
    assert!(call(&second, None).await.is_ok());
    assert_eq!(
        call(&first, None).await.err(),
        Some(AuthorizationError::Forbidden)
    );
    for fields in [
        "pending_grants = '{}'",
        "pending_grants = (SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1, 129))",
        "pending_grants = NULL, capabilities = '{}'",
        r#"capabilities = '["proxy.hosts.read.v1"]', provider_profiles = '{}'"#,
    ] {
        db.generation(fields).await;
        assert_eq!(
            call(&first, None).await.err(),
            Some(AuthorizationError::Unavailable)
        );
    }
    db.generation("provider_profiles = '[]'").await;
    db.sql(
        "INSERT INTO rentnerproxy.app_runtime_grants
            (installation_id, capability_id, scope, resource_id)
            SELECT :'installation', 'proxy.hosts.read.v1', 'proxyHosts', 'generated-' || n
            FROM generate_series(1, 128) AS n;",
    )
    .await;
    assert_eq!(
        call(&first, None).await.err(),
        Some(AuthorizationError::Unavailable)
    );
    db.sql(
        "DELETE FROM rentnerproxy.app_runtime_grants
            WHERE installation_id = :'installation' AND resource_id LIKE 'generated-%';",
    )
    .await;

    db.sql("DELETE FROM rentnerproxy.app_runtime_role_permissions WHERE installation_id = :'installation';").await;
    assert_eq!(
        authority.authorize(IDENTITY, SESSION, None).await.err(),
        Some(AuthorizationError::Forbidden)
    );
    assert_eq!(
        call(&first, None).await.err(),
        Some(AuthorizationError::Forbidden)
    );
    db.sql(
        "INSERT INTO rentnerproxy.app_runtime_role_permissions (installation_id, role_id, key)
            VALUES (:'installation', :'role', 'read');",
    )
    .await;
}

async fn check_oidc_trust(db: &mut FixtureDb, authority: &Authority) {
    db.sql("UPDATE rentnerproxy.sessions SET oidc_proof = jsonb_build_object(
                'providerId', :'provider', 'providerRevision', 3, 'issuer', 'https://issuer.example.test',
                'subject', 'oidc-user', 'userId', :'user',
                'expiresAt', floor(extract(epoch from (now() + interval '5 minutes')) * 1000)::bigint)
            WHERE id = :'session';
            INSERT INTO rentnerproxy.system_settings (key, value)
            VALUES ('oidc_providers_v1', jsonb_build_object('revision', 3, 'providers', jsonb_build_array(
                jsonb_build_object('id', :'provider', 'enabled', true, 'revision', 3,
                    'issuer', 'https://issuer.example.test', 'bindings', jsonb_build_array(
                        jsonb_build_object('subject', 'oidc-user', 'userId', :'user'))))));").await;
    let proof_expiry = db
        .sql("SELECT oidc_proof->>'expiresAt' FROM rentnerproxy.sessions WHERE id = :'session';")
        .await;
    let principal = authority.authorize(IDENTITY, SESSION, None).await.unwrap();
    assert_eq!(principal.expires_at_ms.to_string(), proof_expiry[0]);
    for (path, value) in [
        ("enabled", "false"),
        ("revision", "2"),
        ("issuer", r#""https://other.example.test""#),
        ("bindings,0,generation", "1"),
    ] {
        let update = format!(
            "UPDATE rentnerproxy.system_settings SET value = jsonb_set(value,
            '{{providers,0,{path}}}', '{value}'::jsonb, true) WHERE key = 'oidc_providers_v1';"
        );
        db.sql("BEGIN;").await;
        db.sql(&update).await;
        // Make the changed trust visible only after committing the configuration transaction.
        db.sql("COMMIT;").await;
        assert_eq!(
            authority.authorize(IDENTITY, SESSION, None).await.err(),
            Some(AuthorizationError::Unauthorized)
        );
        db.sql("UPDATE rentnerproxy.system_settings SET value = jsonb_set(value, '{providers,0}',
                jsonb_build_object('id', :'provider', 'enabled', true, 'revision', 3, 'issuer', 'https://issuer.example.test',
                    'bindings', jsonb_build_array(jsonb_build_object('subject', 'oidc-user', 'userId', :'user'))))
                WHERE key = 'oidc_providers_v1';").await;
    }
    db.sql(
        "INSERT INTO rentnerproxy.user_roles (user_id, role_id)
            SELECT :'user', id FROM rentnerproxy.roles WHERE key = 'owner';",
    )
    .await;
    assert!(authority.authorize(IDENTITY, SESSION, None).await.is_ok());
    let owner_access = Access {
        permission_key: "read".to_owned(),
        resource: None,
        results: None,
    };
    assert!(
        authority
            .authorize_call(IDENTITY, SESSION, &owner_access, &json!({}), None, false)
            .await
            .is_ok()
    );

    db.sql(r#"UPDATE rentnerproxy.system_settings SET value = jsonb_set(value,
                '{providers,0,bindings,0,roleSource}', '"provider"') WHERE key = 'oidc_providers_v1';"#).await;
    assert_eq!(
        authority.authorize(IDENTITY, SESSION, None).await.err(),
        Some(AuthorizationError::Unauthorized)
    );
    db.sql(
        r#"UPDATE rentnerproxy.system_settings SET value = jsonb_set(value,
                '{providers,0,bindings,0,roleSource}', '"local"') WHERE key = 'oidc_providers_v1';
            UPDATE rentnerproxy.users SET oidc_provider_id = :'provider' WHERE id = :'user';"#,
    )
    .await;
    assert_eq!(
        authority.authorize(IDENTITY, SESSION, None).await.err(),
        Some(AuthorizationError::Unauthorized)
    );
    db.sql(
        "DELETE FROM rentnerproxy.user_roles WHERE user_id = :'user'
                AND role_id IN (SELECT id FROM rentnerproxy.roles WHERE key = 'owner');",
    )
    .await;
    assert!(authority.authorize(IDENTITY, SESSION, None).await.is_ok());
    db.sql("UPDATE rentnerproxy.sessions SET oidc_proof = NULL WHERE id = :'session';")
        .await;
    assert_eq!(
        authority.authorize(IDENTITY, SESSION, None).await.err(),
        Some(AuthorizationError::Unauthorized)
    );
    db.sql("UPDATE rentnerproxy.users SET oidc_provider_id = NULL WHERE id = :'user';")
        .await;
}

async fn check_policy_lock(db: &mut FixtureDb, authority: &Authority) {
    let mut observer = FixtureDb::connect();
    db.sql(&format!(
        "BEGIN; SELECT pg_catalog.pg_advisory_xact_lock({ACTIVE_OWNER_ADVISORY_LOCK});
         DELETE FROM rentnerproxy.user_roles WHERE user_id = :'user' AND role_id = :'role';"
    ))
    .await;
    let reader = {
        let authority = authority.clone();
        tokio::spawn(async move { authority.authorize(IDENTITY, SESSION, None).await })
    };
    timeout(Duration::from_secs(1), async {
        let waiting = format!(
            "SELECT count(*) FROM pg_catalog.pg_locks
             WHERE locktype = 'advisory' AND classid = 0 AND objid = {ACTIVE_OWNER_ADVISORY_LOCK} AND NOT granted;"
        );
        while observer.sql(&waiting).await != ["1"] {
            sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("authority did not wait for the exclusive policy writer");
    db.sql("COMMIT;").await;
    assert_eq!(
        reader.await.unwrap().err(),
        Some(AuthorizationError::Unauthorized)
    );
    observer.close().await;
}
