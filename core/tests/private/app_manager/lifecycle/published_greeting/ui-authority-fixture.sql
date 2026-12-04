INSERT INTO rentnerproxy.users (id, display_name, email, status)
VALUES ('ba22fdd6-b5aa-4ac6-844a-477cd466072d', 'Fixture Owner', 'fixture@example.invalid', 'active')
ON CONFLICT (id) DO NOTHING;

INSERT INTO rentnerproxy.roles (key, name)
VALUES ('owner', 'Owner')
ON CONFLICT (key) DO NOTHING;

INSERT INTO rentnerproxy.user_roles (user_id, role_id)
SELECT 'ba22fdd6-b5aa-4ac6-844a-477cd466072d', id
FROM rentnerproxy.roles WHERE key = 'owner'
ON CONFLICT DO NOTHING;

INSERT INTO rentnerproxy.sessions (id, user_id, token_hash, expires_at, oidc_proof)
VALUES (:'session', 'ba22fdd6-b5aa-4ac6-844a-477cd466072d', repeat('a', 64), now() + interval '1 hour', NULL)
ON CONFLICT (id) DO NOTHING;

INSERT INTO rentnerproxy.app_runtime_installations (id, app_id, uid)
VALUES (:'installation', :'app', :'uid')
ON CONFLICT (id) DO UPDATE SET app_id = EXCLUDED.app_id, uid = EXCLUDED.uid;

UPDATE rentnerproxy.app_runtime_generations SET state = 'revoked'
WHERE installation_id = :'installation' AND generation <> :'generation' AND state = 'active';

INSERT INTO rentnerproxy.app_runtime_generations
    (installation_id, generation, state, lease_expires_at, capabilities, permission_keys, has_ui)
VALUES (:'installation', :'generation', 'active', now() + interval '15 minutes', '[]', :'permissions', true)
ON CONFLICT (installation_id, generation) DO UPDATE
SET state = EXCLUDED.state, lease_expires_at = EXCLUDED.lease_expires_at,
    permission_keys = EXCLUDED.permission_keys, has_ui = EXCLUDED.has_ui;
