#!/usr/bin/env bash

set -Eeuo pipefail

# Retain mail credentials in this shell, but export them only in the web child.
export -n SMTP_USER SMTP_PASSWORD

readonly app_directory=/opt/rentnerproxy/web
readonly data_directory=/var/lib/rentnerproxy
readonly postgres_directory="$data_directory/postgres-data"
readonly proxy_directory="$data_directory/proxy"
readonly access_log_file="$proxy_directory/logs/access.log"
readonly crowdsec_directory="$data_directory/crowdsec"
readonly crowdsec_control_directory=/run/rentnerproxy/crowdsec
readonly crowdsec_status_staging_directory=/run/rentnerproxy/crowdsec-supervisor
readonly crowdsec_bouncer_staging_directory="$data_directory/crowdsec-supervisor"
readonly bootstrap_directory="$data_directory/bootstrap"
readonly app_key_file=/run/rentnerproxy/app-key/value
readonly controller_app_key_file=/run/rentnerproxy/controller-app-key/value
readonly controller_token_file=/run/rentnerproxy/controller-token/value
readonly database_url_file=/run/rentnerproxy/database-url/value
readonly postgres_password_file=/run/rentnerproxy/postgres/value
readonly management_web_socket=/run/rentnerproxy/management/web.sock
readonly valkey_directory=/opt/rentnerproxy/valkey

declare -a child_pids=()
declare -a child_names=()

log() {
    printf '%s\n' "[rentnerproxy] $*" >&2
}

# Enter the stopping phase before draining owned consumers so shutdown cannot trigger isolated recovery.
shutdown_children() {
    local deadline consumer_deadline pid index

    supervisor_phase=stopping
    trap - EXIT INT TERM
    if [[ -n ${backup_recovery_job:-} ]]; then
        backup_write_result "$backup_recovery_job" recovery_failed \
            || log 'could not persist the backup recovery failure'
    fi
    for index in "${!child_names[@]}"; do
        if [[ ${child_names[$index]} == app-manager ]]; then
            backup_stop_consumer_phase apps || log 'app retirement could not be confirmed during shutdown'
            break
        fi
    done
    deadline=$((SECONDS + 25))
    consumer_deadline=$((deadline - 2))
    # Once apps are fenced, stop web/controller admission and the CrowdSec supervisor together.
    # Its helper and engine cleanup can use the consumer window while state services remain available.
    for index in "${!child_pids[@]}"; do
        case ${child_names[$index]} in app-manager|ingress|web|controller|backup-export|crowdsec-supervisor) ;; *) continue ;; esac
        pid=${child_pids[$index]}
        if kill -0 "$pid" 2>/dev/null; then
            kill -TERM "$pid" 2>/dev/null || true
        fi
    done

    while ((SECONDS < consumer_deadline)); do
        local running=false
        for index in "${!child_pids[@]}"; do
            case ${child_names[$index]} in app-manager|ingress|web|controller|backup-export|crowdsec-supervisor) ;; *) continue ;; esac
            pid=${child_pids[$index]}
            if kill -0 "$pid" 2>/dev/null; then
                running=true
                break
            fi
        done
        "$running" || break
        sleep 0.1
    done

    for index in "${!child_pids[@]}"; do
        case ${child_names[$index]} in app-manager|ingress|web|controller|backup-export) ;; *) continue ;; esac
        pid=${child_pids[$index]}
        kill -KILL "$pid" 2>/dev/null || true
    done
    backup_stop_retained_caddy || log 'retained Caddy cleanup could not be confirmed'
    for index in "${!child_pids[@]}"; do
        case ${child_names[$index]} in app-manager|ingress|web|controller|backup-export|crowdsec-supervisor) continue ;; esac
        kill -TERM "${child_pids[$index]}" 2>/dev/null || true
    done
    while ((SECONDS < deadline)); do
        local running=false
        for pid in "${child_pids[@]:-}"; do
            if kill -0 "$pid" 2>/dev/null; then running=true; break; fi
        done
        "$running" || break
        sleep 0.1
    done
    for pid in "${child_pids[@]:-}"; do
        if kill -0 "$pid" 2>/dev/null; then
            kill -KILL "$pid" 2>/dev/null || true
        fi
    done
    for pid in "${child_pids[@]:-}"; do
        wait "$pid" 2>/dev/null || true
    done
}

on_shutdown_signal() {
    log 'shutdown signal received'
    # An external stop interrupts maintenance; the agent reconciles it at boot.
    backup_recovery_job=''
    exit 0
}

fatal() {
    log "fatal: $*"
    exit 1
}

require_public_origin() {
    [[ -n ${PUBLIC_ORIGIN-${RENTNERPROXY_PUBLIC_ORIGIN-}} ]] \
        || fatal 'Set PUBLIC_ORIGIN to the public management URL'
}

start_child() {
    local name=$1
    shift
    "$@" &
    child_pids+=("$!")
    child_names+=("$name")
}

# App manager recovery is scheduled independently of web recovery and appliance teardown.
assert_children_running() {
    local index
    for index in "${!child_pids[@]}"; do
        if [[ ${child_names[$index]} == app-manager ]]; then
            supervisor_process_live "${child_pids[$index]}" || reap_app_manager "$index"
            continue
        fi
        if ! kill -0 "${child_pids[$index]}" 2>/dev/null; then
            if [[ ${child_names[$index]} == web && ${supervisor_phase:-starting} == running && ${web_recovery_active:-false} == false ]]; then
                recover_web "$index" exit
                continue
            fi
            fatal "${child_names[$index]} stopped unexpectedly"
        fi
    done
}

wait_for_command() {
    local label=$1
    shift
    local deadline=$((SECONDS + 60))
    while ((SECONDS < deadline)); do
        if "$@" >/dev/null 2>&1; then
            ((SECONDS <= deadline)) && return
            break
        fi
        assert_children_running
        sleep 0.2
    done
    fatal "timed out waiting for $label"
}

initialize_crowdsec_layout() {
    local directory

    [[ ! -L $crowdsec_directory ]] || fatal 'the CrowdSec state directory is a symbolic link'
    # Freeze entries before inspecting or repairing service-owned children.
    install -d -m 0711 -o root -g root "$crowdsec_directory"
    for directory in credentials data bouncer; do
        if [[ -e $crowdsec_directory/$directory || -L $crowdsec_directory/$directory ]]; then
            [[ -d $crowdsec_directory/$directory && ! -L $crowdsec_directory/$directory ]] \
                || fatal "the CrowdSec $directory directory is not a real directory"
        fi
    done
    install -d -m 0700 -o crowdsec -g crowdsec "$crowdsec_directory/credentials"
    install -d -m 0700 -o crowdsec -g crowdsec "$crowdsec_directory/data"
    install -d -m 0710 -o root -g rentnerproxy "$crowdsec_directory/bouncer"
}

initialize_layout() {
    [[ $(id -u) == 0 ]] || fatal 'the production entrypoint must start as root'

    install -d -m 0711 -o root -g root "$data_directory"
    install -d -m 0700 -o postgres -g postgres "$postgres_directory"
    install -d -m 0710 -o rentnerproxy -g crowdsec "$proxy_directory"
    [[ ! -L $proxy_directory/logs ]] || fatal 'the Caddy log directory is a symbolic link'
    install -d -m 0750 -o rentnerproxy -g crowdsec "$proxy_directory/logs"
    # chown inside install can clear setgid; apply it only after ownership is final.
    chmod 2750 "$proxy_directory/logs"
    if [[ -e $access_log_file || -L $access_log_file ]]; then
        [[ -f $access_log_file && ! -L $access_log_file ]] \
            || fatal 'the existing Caddy access log is not a regular file'
        [[ $(stat -c '%u:%h' -- "$access_log_file") == 10001:1 ]] \
            || fatal 'the existing Caddy access log has unsafe ownership or links'
        chgrp crowdsec -- "$access_log_file"
        chmod 0640 -- "$access_log_file"
    fi
    initialize_crowdsec_layout
    install -d -m 0700 -o root -g root "$crowdsec_bouncer_staging_directory"
    rm -rf -- "$crowdsec_control_directory"
    install -d -m 0700 -o rentnerproxy -g rentnerproxy "$crowdsec_control_directory"
    install -d -m 0700 -o root -g root "$crowdsec_status_staging_directory"
    [[ $(stat -c '%d' -- "$crowdsec_bouncer_staging_directory") == $(stat -c '%d' -- "$crowdsec_directory/bouncer") ]] \
        || fatal 'the CrowdSec bouncer staging directory must share its destination filesystem'
    [[ $(stat -c '%d' -- "$crowdsec_status_staging_directory") == $(stat -c '%d' -- "$crowdsec_control_directory") ]] \
        || fatal 'the CrowdSec status staging directory must share its destination filesystem'
    printf '%s\n' stopped > "$crowdsec_control_directory/desired-mode"
    chown rentnerproxy:rentnerproxy "$crowdsec_control_directory/desired-mode"
    chmod 0600 "$crowdsec_control_directory/desired-mode"
    install -d -m 0700 -o root -g root "$bootstrap_directory"
    [[ ! -L $data_directory/apps && ! -L /run/rentnerproxy/app-api && ! -L /run/rentnerproxy/app-db ]] \
        || fatal 'an app runtime directory is a symbolic link'
    install -d -m 0711 -o root -g root "$data_directory/apps"
    install -d -m 0700 -o rentnerproxy-web -g rentnerproxy-web /run/rentnerproxy/app-api
    install -d -m 0755 -o postgres -g postgres /run/rentnerproxy/app-db
    install -d -m 0700 -o postgres -g postgres /var/run/postgresql
    chmod 00700 /var/run/postgresql
}

initialize_management_layout() {
    local directory=${management_web_socket%/*}
    [[ ! -L $directory && ! -L $directory/web ]] || fatal 'a management socket directory is a symbolic link'
    install -d -m 0755 -o root -g root "$directory"
    install -d -m 2750 -o rentnerproxy-web -g rentnerproxy-ingress "$directory/web"
    if [[ -e $management_web_socket || -L $management_web_socket ]]; then
        [[ -L $management_web_socket && $(readlink -- "$management_web_socket") == web/web.sock ]] \
            || fatal 'unsafe management web socket reference'
    else
        ln -s -- web/web.sock "$management_web_socket"
    fi
}

initialize_controller_app_key() {
    local directory
    directory=$(dirname "$controller_app_key_file")
    [[ ! -L $directory ]] || fatal 'the controller app-key directory is a symbolic link'
    # The controller may read the key, but must never select root's destination.
    install -d -m 0711 -o root -g root "$directory"
    if [[ -e $controller_app_key_file || -L $controller_app_key_file ]]; then
        [[ -f $controller_app_key_file && ! -L $controller_app_key_file ]] \
            || fatal 'the existing controller app key is not a regular file'
        [[ $(stat -c '%u:%h' -- "$controller_app_key_file") == 10001:1 ]] \
            || fatal 'the existing controller app key has unsafe ownership or links'
    fi
    install -T -m 0400 -o rentnerproxy -g rentnerproxy "$app_key_file" "$controller_app_key_file"
}

initialize_secrets() {
    RENTNERPROXY_DATABASE_HOST=127.0.0.1 bun "$app_directory/docker/web/bootstrap-secrets.ts"

    chmod 0711 /run/rentnerproxy
    chown rentnerproxy-web:rentnerproxy-web "$(dirname "$app_key_file")" \
        "$(dirname "$database_url_file")"
    chmod 0700 "$(dirname "$app_key_file")" \
        "$(dirname "$database_url_file")"
    chown rentnerproxy-web:rentnerproxy-web "$app_key_file" "$database_url_file"
    chmod 0400 "$app_key_file" "$database_url_file"
    initialize_controller_app_key
    chown rentnerproxy:rentnerproxy-web "$(dirname "$controller_token_file")"
    chmod 0710 "$(dirname "$controller_token_file")"
    chown rentnerproxy:rentnerproxy-web "$controller_token_file"
    chmod 0440 "$controller_token_file"
    chown postgres:postgres "$(dirname "$postgres_password_file")"
    chmod 0700 "$(dirname "$postgres_password_file")"
    chown postgres:postgres "$postgres_password_file"
    chmod 0400 "$postgres_password_file"
}

initialize_postgres_data_directory() {
    if [[ -e "$postgres_directory/PG_VERSION" ]]; then
        [[ -s "$postgres_directory/PG_VERSION" ]] || fatal 'PostgreSQL data directory is invalid'
        return
    fi

    if [[ -n $(find "$postgres_directory" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
        fatal 'PostgreSQL data directory is non-empty but uninitialized'
    fi

    log 'initializing PostgreSQL data directory'
    gosu postgres initdb \
        --auth-host=scram-sha-256 \
        --auth-local=trust \
        --encoding=UTF8 \
        --no-locale \
        --username=postgres \
        --pgdata="$postgres_directory"
}

ensure_application_database() {
    if ! gosu postgres psql --no-psqlrc --no-password \
        --host=/var/run/postgresql \
        --username=postgres \
        --dbname=postgres \
        --tuples-only --no-align \
        --command='SELECT 1' >/dev/null 2>&1; then
        fatal 'PostgreSQL needs an independent postgres bootstrap role; migrate the existing cluster before restarting'
    fi

    if ! RENTNERPROXY_DATABASE_PASSWORD=$(<"$postgres_password_file") \
        gosu postgres psql --no-psqlrc --no-password --quiet \
        --host=/var/run/postgresql \
        --username=postgres \
        --dbname=postgres \
        --set=ON_ERROR_STOP=1 --set=VERBOSITY=terse >/dev/null 2>&1 <<'SQL'
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_duration_sample = -1;
SET log_transaction_sample_rate = 0;
SET log_min_error_statement = 'panic';
SET password_encryption = 'scram-sha-256';
ALTER ROLE postgres PASSWORD NULL;
DO $role$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rentnerproxy') THEN
        CREATE ROLE rentnerproxy;
    END IF;
END
$role$;
\getenv app_password RENTNERPROXY_DATABASE_PASSWORD
ALTER ROLE rentnerproxy WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'app_password';
\unset app_password
SELECT 'CREATE DATABASE rentnerproxy OWNER rentnerproxy'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'rentnerproxy')
\gexec
ALTER DATABASE rentnerproxy OWNER TO rentnerproxy;
SQL
    then
        fatal 'could not initialize the restricted application database role'
    fi
}

verify_postgres_collations() {
    local database_urls database compatible
    local psql_local=(timeout --kill-after=1s 15s env 'PGOPTIONS=-c search_path=pg_catalog,pg_temp' gosu postgres psql
        --no-psqlrc --no-password --host=/var/run/postgresql --username=postgres
        --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1)

    # Check the existing cluster before migrations or app writers start.
    # PostgreSQL's libc version omits LC_CTYPE, which also affects stored indexes.
    compatible=$("${psql_local[@]}" --dbname=postgres <<'SQL'
        SELECT NOT EXISTS (
            SELECT FROM pg_database
            WHERE datname <> 'template0'
              AND (
                  NOT datallowconn
                  OR (datlocprovider = 'c' AND (datcollate NOT IN ('C', 'POSIX') OR datctype NOT IN ('C', 'POSIX')))
                  OR datcollversion IS DISTINCT FROM pg_database_collation_actual_version(oid)
              )
        );
SQL
    ) || fatal 'could not verify PostgreSQL database collations'
    [[ $compatible == t ]] || fatal 'PostgreSQL database collation is incompatible or a database is unavailable; verify and restore a logical backup with supported collations'

    # Percent-encode every byte so a database name cannot set connection options.
    database_urls=$("${psql_local[@]}" --dbname=postgres <<'SQL'
        SELECT 'postgresql:///' || regexp_replace(encode(convert_to(datname, 'UTF8'), 'hex'), '(..)', '%\1', 'g')
        FROM pg_database WHERE datallowconn ORDER BY oid;
SQL
    ) || fatal 'could not enumerate existing PostgreSQL databases'
    while IFS= read -r database; do
        compatible=$("${psql_local[@]}" --dbname="$database" <<'SQL'
            WITH stored_expressions AS (
                SELECT 'pg_class'::regclass::oid AS classid, indexrelid AS objid,
                       pg_get_expr(indexprs, indrelid) AS expression FROM pg_index WHERE indexprs IS NOT NULL
                UNION ALL
                SELECT 'pg_class'::regclass, indexrelid, pg_get_expr(indpred, indrelid)
                FROM pg_index WHERE indpred IS NOT NULL
                UNION ALL
                SELECT 'pg_attrdef'::regclass, oid, pg_get_expr(adbin, adrelid) FROM pg_attrdef
                UNION ALL
                SELECT 'pg_constraint'::regclass, oid, pg_get_expr(conbin, conrelid)
                FROM pg_constraint WHERE conbin IS NOT NULL
                UNION ALL
                SELECT 'pg_class'::regclass, partrelid, pg_get_expr(partexprs, partrelid)
                FROM pg_partitioned_table WHERE partexprs IS NOT NULL
            ), stored_comparators AS (
                SELECT unnest(indclass) AS oid FROM pg_index
                UNION ALL
                SELECT unnest(partclass) FROM pg_partitioned_table
                UNION ALL
                SELECT rngsubopc FROM pg_range
                UNION ALL
                SELECT unnest(conexclop) FROM pg_constraint
            ), used_collations AS (
                SELECT refobjid AS oid FROM pg_depend WHERE refclassid = 'pg_collation'::regclass
                UNION
                SELECT attcollation FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped
                UNION
                SELECT typcollation FROM pg_type
                UNION
                SELECT rngcollation FROM pg_range
                UNION
                SELECT unnest(indcollation) FROM pg_index
                UNION
                SELECT unnest(partcollation) FROM pg_partitioned_table
                UNION
                -- PostgreSQL does not record pg_depend rows for the pinned ICU collation.
                SELECT 'pg_catalog."unicode"'::regcollation::oid FROM stored_expressions AS stored
                WHERE expression ~* 'COLLATE[[:space:]]+((pg_catalog|"pg_catalog")[.])?(unicode|"unicode")([^[:alnum:]_$]|$)'
                   OR EXISTS (
                       -- Custom routines and operators can use ICU indirectly.
                       -- Only PostgreSQL built-in OIDs are below FirstNormalObjectId (16384).
                       SELECT FROM pg_depend AS dependency
                       WHERE dependency.classid = stored.classid
                         AND dependency.objid = stored.objid
                         AND dependency.refclassid IN ('pg_proc'::regclass, 'pg_operator'::regclass)
                         AND dependency.refobjid >= 16384
                   )
                UNION
                -- Built-in wrappers can reach default classes or I/O on nested array elements
                -- and record fields without a direct dependency from the outer index.
                SELECT 'pg_catalog."unicode"'::regcollation::oid
                WHERE EXISTS (SELECT FROM stored_comparators WHERE oid >= 16384)
                   OR EXISTS (SELECT FROM pg_opclass WHERE opcdefault AND oid >= 16384)
                   OR EXISTS (SELECT FROM pg_type WHERE typinput::oid >= 16384 OR typoutput::oid >= 16384)
            )
            SELECT NOT EXISTS (
                SELECT FROM pg_collation AS col
                WHERE col.collprovider IN ('c', 'i')
                  AND (col.collnamespace <> 'pg_catalog'::regnamespace OR col.oid IN (SELECT oid FROM used_collations))
                  AND (
                      (col.collprovider = 'c' AND (col.collcollate NOT IN ('C', 'POSIX') OR col.collctype NOT IN ('C', 'POSIX')))
                      OR col.collversion IS DISTINCT FROM pg_collation_actual_version(col.oid)
                  )
            );
SQL
        ) || fatal 'could not verify PostgreSQL object collations'
        [[ $compatible == t ]] || fatal 'PostgreSQL object collation changed; restore a logical backup with supported collations'
    done <<< "$database_urls"
}

start_postgres() {
    start_child postgres gosu postgres postgres \
        -D "$postgres_directory" \
        -c listen_addresses=127.0.0.1 \
        -c port=5432 \
        -c unix_socket_directories=/var/run/postgresql,/run/rentnerproxy/app-db \
        -c hba_file=/usr/local/etc/rentnerproxy/pg_hba.conf \
        -c ident_file=/usr/local/etc/rentnerproxy/pg_ident.conf
    wait_for_command 'PostgreSQL' gosu postgres pg_isready \
        --host=/var/run/postgresql \
        --username=postgres \
        --dbname=postgres
    if [[ -f /etc/alpine-release ]]; then
        verify_postgres_collations
    fi
    ensure_application_database
}

start_valkey() {
    start_child valkey gosu rentnerproxy "$valkey_directory/bin/valkey-server" \
        --appendonly no \
        --bind 127.0.0.1 \
        --daemonize no \
        --dir /tmp \
        --logfile '' \
        --port 6379 \
        --protected-mode yes \
        --save ''
    wait_for_command Valkey gosu rentnerproxy "$valkey_directory/bin/valkey-cli" -h 127.0.0.1 ping
}

start_crowdsec_supervisor() {
    start_child crowdsec-supervisor /usr/local/bin/rentnerproxy-crowdsec-supervisor
    wait_for_command 'CrowdSec supervisor' test -s "$crowdsec_control_directory/status.json"
}

start_controller() {
    start_child controller env \
        APP_ENCRYPTION_KEY_FILE="$controller_app_key_file" \
        RENTNERPROXY_INTERNAL_SHARED_CROWDSEC_LOGS=1 \
        RENTNERPROXY_CONTROLLER_LISTEN_ADDR=127.0.0.1:8081 \
        RENTNERPROXY_CONTROLLER_TOKEN_FILE="$controller_token_file" \
        RENTNERPROXY_CADDY_BIN=/usr/bin/caddy \
        RENTNERPROXY_PROXY_HTTP_PORT=8080 \
        RENTNERPROXY_PROXY_HTTPS_PORT=8443 \
        RENTNERPROXY_PROXY_PUBLIC_HTTPS_PORT="${RENTNERPROXY_PROXY_PUBLIC_HTTPS_PORT:-443}" \
        RENTNERPROXY_PROXY_STATE_DIR="$proxy_directory" \
        RENTNERPROXY_SYSTEM_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
        RUST_LOG="${RUST_LOG:-info}" \
        gosu rentnerproxy /usr/local/bin/rentnerproxy-controller
    wait_for_command 'proxy controller' gosu rentnerproxy /usr/local/bin/rentnerproxy-controller \
        --healthcheck ready
    wait_for_controller_progress
}

run_migrations() {
    log 'running database migrations'
    (
        cd "$app_directory"
        exec env DATABASE_URL_FILE="$database_url_file" NODE_ENV=production \
            gosu rentnerproxy-web bun migrate.js
    )
}

# Matches DATABASE_NEWER_THAN_IMAGE_EXIT_CODE in web/src/db/migrate.ts.
database_newer_than_image_status=78

# An older image met a database migrated by a newer one. Keep the retained proxy snapshot
# serving, but start nothing that reads or writes data this image does not understand.
hold_proxy_only() {
    log 'database is newer than this image; serving the retained proxy snapshot only'
    log 'web, background workers and app management stay stopped; start the matching or a newer image'
    supervisor_phase=proxy-only
    while :; do
        assert_children_running
        sleep 1
    done
}

migrate_or_hold_proxy() {
    local status=0
    run_migrations || status=$?
    if ((status == 0)); then
        apply_app_ui_authority
        return
    fi
    ((status == database_newer_than_image_status)) && hold_proxy_only
    fatal "database migrations failed with status $status"
}

apply_app_ui_authority() {
    gosu postgres psql --no-psqlrc --no-password --host=/var/run/postgresql \
        --username=postgres --dbname=rentnerproxy --set=ON_ERROR_STOP=1 --single-transaction \
        --file=/usr/local/etc/rentnerproxy/ui-authority.sql >/dev/null
}

run_web() {
    export SMTP_USER SMTP_PASSWORD
    exec env \
        APP_ENCRYPTION_KEY_FILE="$app_key_file" \
        DATABASE_URL_FILE="$database_url_file" \
        NODE_ENV=production \
        RENTNERPROXY_MANAGEMENT_SOCKET=1 \
        VALKEY_URL=redis://127.0.0.1:6379 \
        RENTNERPROXY_APP_RUNTIME=1 \
        RENTNERPROXY_CONTROLLER_TOKEN_FILE="$controller_token_file" \
        RENTNERPROXY_CONTROLLER_URL=http://127.0.0.1:8081 \
        RENTNERPROXY_TRUST_PROXY_HEADERS="${RENTNERPROXY_TRUST_PROXY_HEADERS:-false}" \
        gosu rentnerproxy-web bun "$app_directory/docker/web/serve.ts"
}

start_management_ingress() {
    initialize_management_layout
    start_child ingress env -i /usr/local/bin/gosu rentnerproxy-ingress \
        /usr/local/bin/rentnerproxy-controller --management-ingress
}

# Capture the new child's kernel start time so recovery cannot signal a recycled PID.
start_web() {
    start_child web run_web
    web_process_start=$(supervisor_process_start "${child_pids[-1]}") || web_process_start=''
}

start_app_manager() {
    app_manager_restart_at=-1
    [[ -n ${RENTNERPROXY_APP_INSTALLER_CONFIG:-} || -f /usr/share/rentnerproxy/app-catalog/root.json ]] || return 0
    start_child app-manager env APP_ENCRYPTION_KEY_FILE="$controller_app_key_file" \
        RENTNERPROXY_CONTROLLER_TOKEN_FILE="$controller_token_file" \
        /usr/local/bin/rentnerproxy-controller --app-manager
    app_manager_started_at=$SECONDS
}

# Allow at most 60 seconds for dependency-aware readiness, with each probe bounded to the remaining budget.
# Continue checking owned children while waiting so startup or recovery cannot hide a service exit.
wait_for_web_readiness() {
    local deadline=$((SECONDS + 60)) remaining budget
    while ((SECONDS < deadline)); do
        remaining=$((deadline - SECONDS))
        ((remaining > 0)) || break
        budget=$remaining
        ((budget <= 5)) || budget=5
        if timeout --signal=TERM --kill-after=1s "${budget}s" \
            bun --no-env-file "$app_directory/docker/web/healthcheck.ts" >/dev/null 2>&1; then
            ((SECONDS <= deadline)) && return
            break
        fi
        assert_children_running
        sleep 0.2
    done
    fatal 'timed out waiting for web readiness within 60 seconds'
}

# Give managed maintenance exclusive lifecycle ownership and run fault health probes only between requests.
monitor_children() {
    while :; do
        assert_children_running
        if [[ -e $backup_control_directory/request.json || -L $backup_control_directory/request.json ]]; then
            supervisor_phase=maintenance
            case $(bun --no-env-file "$backup_exporter" --request-kind) in
                backup) perform_managed_backup ;;
                restore) perform_managed_restore ;;
                *) fatal 'invalid maintenance operation' ;;
            esac
            supervisor_phase=running
        else
            restart_app_manager_if_due
            monitor_runtime_health
        fi
        sleep 0.2
    done
}

initialize_restore_target() {
    # Restore preparation only needs persistent secrets and an application-owned database.
    # Never start consumers of old persisted automation, or apply migrations before replacement.
    initialize_layout
    initialize_secrets
    initialize_postgres_data_directory
    start_postgres
}

# Fixed image-owned lifecycle code; no request selects executable code or paths.
source /usr/local/lib/rentnerproxy-backups.sh
source /usr/local/lib/rentnerproxy-fault-supervisor.sh

trap shutdown_children EXIT
trap on_shutdown_signal INT TERM

if [[ ${1:-} == --initialize-restore-target ]]; then
    initialize_restore_target
    exit 0
fi

require_public_origin
initialize_layout
initialize_secrets
start_backup_agent
start_crowdsec_supervisor
start_controller
# Supported persisted proxy snapshots do not depend on PostgreSQL or Valkey.
# Keep CrowdSec preparation ahead of recovery and database readiness ahead of web startup.
initialize_postgres_data_directory
start_postgres
start_valkey
migrate_or_hold_proxy
start_management_ingress
start_web
# A persisted schedule may already be queued. Let web finish installing its
# shutdown handlers before the maintenance loop is allowed to signal it.
wait_for_web_readiness
# A failed final restart can finish recovery only after this boot proves every
# service ready. The agent records the matching completion and releases web writers.
bun --no-env-file "$backup_exporter" --confirm-restarted-restore
start_app_manager
supervisor_phase=running
monitor_children
