INSERT INTO rentnerproxy.users (id, display_name, email, status)
VALUES (:'user', 'Authority Fixture', 'authority@example.test', 'active');

INSERT INTO rentnerproxy.roles (id, key, name)
VALUES (:'role', 'authority-fixture-reader', 'Fixture Reader');
INSERT INTO rentnerproxy.roles (key, name)
VALUES ('owner', 'Owner') ON CONFLICT (key) DO NOTHING;
INSERT INTO rentnerproxy.user_roles (user_id, role_id) VALUES (:'user', :'role');

INSERT INTO rentnerproxy.permissions (key, name)
VALUES ('app.access', 'Read app UI'), ('proxy_hosts.view', 'View proxy hosts')
ON CONFLICT (key) DO NOTHING;
INSERT INTO rentnerproxy.role_permissions (role_id, permission_id)
SELECT :'role', id FROM rentnerproxy.permissions WHERE key IN ('app.access', 'proxy_hosts.view');

INSERT INTO rentnerproxy.sessions (id, user_id, token_hash, expires_at, last_seen_at, oidc_proof)
VALUES (:'session', :'user', :'hash', now() + interval '1 hour', now() - interval '1 hour', NULL);

INSERT INTO rentnerproxy.app_runtime_installations (id, app_id, uid)
VALUES (:'installation', :'app', :'uid');
INSERT INTO rentnerproxy.app_runtime_generations
    (installation_id, generation, state, lease_expires_at, capabilities, permission_keys, has_ui)
VALUES (:'installation', 1, 'active', now() + interval '15 minutes', '["proxy.hosts.read.v1"]', '["read"]', true);
INSERT INTO rentnerproxy.app_runtime_role_permissions (installation_id, role_id, key)
VALUES (:'installation', :'role', 'read');
INSERT INTO rentnerproxy.app_runtime_grants (installation_id, capability_id, scope, resource_id)
VALUES
    (:'installation', 'proxy.hosts.read.v1', 'proxyHosts', :'first_host'),
    (:'installation', 'proxy.hosts.read.v1', 'proxyHosts', :'second_host');
