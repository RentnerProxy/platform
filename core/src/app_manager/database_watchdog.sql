-- The runtime role can set the session timeouts, so measure activity from an admin backend.
SELECT pg_catalog.pg_terminate_backend(activity.pid)
FROM pg_catalog.pg_stat_activity AS activity
WHERE activity.backend_type = 'client backend'
  AND activity.usename ~ '^rp_app_[2-5][0-9]{4}$'
  AND (
      (activity.state = 'active'
          AND activity.query_start < statement_timestamp() - interval '10 seconds')
      OR (activity.state IN ('idle in transaction', 'idle in transaction (aborted)')
          AND activity.state_change < statement_timestamp() - interval '15 seconds')
  )
  -- The exception requires both an active manager-owned migration and its paired role grant.
  AND NOT (
      activity.usename = 'rp_app_' || :'migrating_uid'
      AND EXISTS (
          SELECT
          FROM pg_catalog.pg_auth_members AS membership
          JOIN pg_catalog.pg_roles AS owner ON owner.oid = membership.roleid
          WHERE membership.member = activity.usesysid
            AND membership.set_option
            AND owner.rolname = 'rp_migrate_' || substr(activity.usename, 8)
      )
  );
