-- Reapply after migrations and logical restore. Backup dumps deliberately omit ACLs and owners.
DO $role$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rentnerproxy_app_ui') THEN
        CREATE ROLE rentnerproxy_app_ui LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
            NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;
    END IF;
END
$role$;

GRANT CONNECT ON DATABASE rentnerproxy TO rentnerproxy_app_ui;
SET LOCAL ROLE rentnerproxy;
GRANT USAGE ON SCHEMA rentnerproxy TO rentnerproxy_app_ui;

GRANT SELECT (id, user_id) ON rentnerproxy.sessions TO rentnerproxy_app_ui;
GRANT SELECT (user_id, role_id) ON rentnerproxy.user_roles TO rentnerproxy_app_ui;
GRANT SELECT (role_id, permission_id) ON rentnerproxy.role_permissions TO rentnerproxy_app_ui;
GRANT SELECT (id, key) ON rentnerproxy.permissions TO rentnerproxy_app_ui;
GRANT SELECT (installation_id, generation, state, lease_expires_at, has_ui, ui_bridge_version, permission_keys)
    ON rentnerproxy.app_runtime_generations TO rentnerproxy_app_ui;
GRANT SELECT (capabilities, provider_profiles, pending_grants)
    ON rentnerproxy.app_runtime_generations TO rentnerproxy_app_ui;
GRANT SELECT (installation_id, capability_id, scope, resource_id, allow_service, permission_key)
    ON rentnerproxy.app_runtime_grants TO rentnerproxy_app_ui;
GRANT SELECT (installation_id, role_id, key) ON rentnerproxy.app_runtime_role_permissions TO rentnerproxy_app_ui;

-- Row locks require UPDATE rights in PostgreSQL. Expose fixed selectors with no arbitrary DML.
CREATE OR REPLACE FUNCTION rentnerproxy.app_ui_lock_user(uuid)
RETURNS TABLE (status text, oidc_provider_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT u.status::text, u.oidc_provider_id::text FROM rentnerproxy.users u
    WHERE u.id = $1 FOR SHARE OF u
$$;

CREATE OR REPLACE FUNCTION rentnerproxy.app_ui_lock_roles(uuid)
RETURNS TABLE (role_id text, role_key text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT r.id::text, r.key::text FROM rentnerproxy.user_roles ur
    JOIN rentnerproxy.roles r ON r.id = ur.role_id
    WHERE ur.user_id = $1 ORDER BY r.id FOR SHARE OF r
$$;

CREATE OR REPLACE FUNCTION rentnerproxy.app_ui_lock_session(uuid, uuid, text)
RETURNS TABLE (expires_at_ms bigint, oidc_proof jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT trunc(extract(epoch FROM s.expires_at) * 1000)::bigint, s.oidc_proof
    FROM rentnerproxy.sessions s
    WHERE s.id = $1 AND s.user_id = $2 AND ($3 IS NULL OR s.token_hash = $3)
    FOR SHARE OF s
$$;

CREATE OR REPLACE FUNCTION rentnerproxy.app_ui_lock_installation(text)
RETURNS TABLE (app_id text, uid bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT i.app_id::text, i.uid FROM rentnerproxy.app_runtime_installations i
    WHERE i.id = $1 FOR SHARE OF i
$$;

CREATE OR REPLACE FUNCTION rentnerproxy.app_ui_touch_session(uuid, uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    UPDATE rentnerproxy.sessions s SET last_seen_at = now()
    WHERE s.id = $1 AND s.user_id = $2 AND s.expires_at > now()
      AND s.last_seen_at <= now() - interval '15 minutes'
$$;

REVOKE ALL ON FUNCTION rentnerproxy.app_ui_lock_user(uuid), rentnerproxy.app_ui_lock_roles(uuid),
    rentnerproxy.app_ui_lock_session(uuid, uuid, text), rentnerproxy.app_ui_lock_installation(text),
    rentnerproxy.app_ui_touch_session(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rentnerproxy.app_ui_lock_user(uuid), rentnerproxy.app_ui_lock_roles(uuid),
    rentnerproxy.app_ui_lock_session(uuid, uuid, text), rentnerproxy.app_ui_lock_installation(text),
    rentnerproxy.app_ui_touch_session(uuid, uuid) TO rentnerproxy_app_ui;

-- Expose identity trust only. Provider client credentials and unrelated settings stay private.
CREATE OR REPLACE VIEW rentnerproxy.app_ui_oidc_trust AS
WITH settings AS (
    SELECT CASE
        WHEN jsonb_typeof(value) = 'object' THEN value
        WHEN jsonb_typeof(value) = 'string' AND pg_input_is_valid(value #>> '{}', 'jsonb')
            THEN (value #>> '{}')::jsonb
    END AS config
    FROM rentnerproxy.system_settings
    WHERE key = 'oidc_providers_v1' AND octet_length(value::text) <= 1048576
), providers AS (
    SELECT p.data, CASE WHEN jsonb_typeof(config->'revision') = 'number'
        THEN (config->>'revision')::numeric END AS revision
    FROM settings
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(config->'providers') = 'array'
        THEN CASE WHEN jsonb_array_length(config->'providers') <= 16 THEN config->'providers' END
    END) p(data)
), bindings AS (
    SELECT p.data AS provider, b.data AS binding, p.revision,
        CASE WHEN jsonb_typeof(p.data->'revision') = 'number'
            THEN (p.data->>'revision')::numeric END AS provider_revision,
        CASE WHEN jsonb_typeof(b.data->'generation') = 'number'
            THEN (b.data->>'generation')::numeric
            WHEN NOT (b.data ? 'generation') THEN 0 END AS binding_generation
    FROM providers p
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.data->'bindings') = 'array'
        THEN CASE WHEN jsonb_array_length(p.data->'bindings') <= 128 THEN p.data->'bindings' END
    END) b(data)
)
SELECT provider->>'id' AS provider_id, provider->'enabled' = 'true'::jsonb AS provider_enabled,
    CASE WHEN provider_revision BETWEEN 1 AND 9007199254740991 AND provider_revision = trunc(provider_revision)
        THEN provider_revision::bigint END AS provider_revision,
    provider->>'issuer' AS issuer, binding->>'subject' AS subject, binding->>'userId' AS user_id,
    CASE WHEN binding_generation BETWEEN 0 AND 9007199254740991 AND binding_generation = trunc(binding_generation)
        THEN binding_generation::bigint END AS binding_generation,
    binding->>'roleSource' AS role_source
FROM bindings
WHERE revision BETWEEN 0 AND 9007199254740991 AND revision = trunc(revision)
  AND provider_revision BETWEEN 1 AND revision AND provider_revision = trunc(provider_revision)
  AND binding_generation BETWEEN 0 AND revision AND binding_generation = trunc(binding_generation)
  AND jsonb_typeof(provider->'enabled') = 'boolean'
  AND jsonb_typeof(provider->'id') = 'string' AND length(provider->>'id') = 36
  AND jsonb_typeof(provider->'issuer') = 'string' AND length(provider->>'issuer') BETWEEN 1 AND 2048
  AND jsonb_typeof(binding->'subject') = 'string' AND length(binding->>'subject') BETWEEN 1 AND 255
  AND jsonb_typeof(binding->'userId') = 'string' AND length(binding->>'userId') = 36
  AND (NOT (binding ? 'roleSource') OR binding->>'roleSource' IN ('local', 'provider'));

REVOKE ALL ON rentnerproxy.app_ui_oidc_trust FROM PUBLIC;
GRANT SELECT ON rentnerproxy.app_ui_oidc_trust TO rentnerproxy_app_ui;
