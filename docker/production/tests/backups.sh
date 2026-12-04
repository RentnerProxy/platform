#!/usr/bin/env bash

# Local disposable fixtures only; never start databases, agents, or appliances.
set -Eeuo pipefail

readonly production_directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
readonly entrypoint="$production_directory/entrypoint.sh"
readonly backup_supervisor="$production_directory/backups/supervisor.sh"

load_function() {
    local file=$1 name=$2 definition
    definition=$(sed -n "/^$name() {$/,/^}$/p" "$file")
    [[ -n $definition ]] || { printf 'missing function: %s\n' "$name" >&2; exit 1; }
    source /dev/stdin <<< "$definition"
}

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
fatal() { printf '%s\n' "$*" >&2; exit 1; }
log() { :; }

test_unknown_consumer_scan() (
    load_function "$backup_supervisor" backup_assert_consumers_stopped
    declare -a child_pids=(2147483647) child_names=(valkey)
    backup_assert_state_children_running() { :; }
    appliance_supervision() { return 1; }
    local result=0
    (backup_assert_consumers_stopped) >/dev/null 2>&1 || result=$?
    [[ $result != 0 ]] || fail 'consumer scan admitted an unknown live identity'
    printf 'PASS: consumer scan blocks export and recovery on unknown live identity\n'
)

test_consumer_scan_exceptions() (
    local scratch backup_caddy_pid=$$ backup_maintenance_id=fixture-operation backup_exporter=fixture-exporter
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-backup-scan.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    load_function "$backup_supervisor" backup_assert_consumers_stopped
    declare -a child_pids=(2147483647) child_names=(valkey)
    backup_assert_state_children_running() { :; }
    appliance_supervision() {
        [[ $* == "verify-backup preserve-web 2147483647 $backup_caddy_pid" ]] || fail 'invalid native scan scope'
    }
    bun() {
        [[ $* == "--no-env-file fixture-exporter --assert-retained-caddy fixture-operation $backup_caddy_pid" ]] \
            || fail 'retained Caddy was not bound to the exact maintenance operation'
        printf 'verified\n' >> "$scratch/verified"
    }
    backup_assert_consumers_stopped preserve-web
    [[ $(wc -l < "$scratch/verified") == 2 ]] || fail 'retained Caddy ownership must bracket the writer scan'
    bun() { return 1; }
    local result=0
    (backup_assert_consumers_stopped preserve-web) >/dev/null 2>&1 || result=$?
    [[ $result != 0 ]] || fail 'failed retained Caddy ownership check was accepted'
    printf 'PASS: consumer scan preserves restore mode and requires exact retained Caddy ownership\n'
)

test_maintenance() (
    local scratch scenario status
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-backup-maintenance.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    for scenario in success execution_failed recovery_failed forced orphan interrupted; do
        mkdir "$scratch/$scenario"
        if (
            local backup_control_directory="$scratch/$scenario"
            local crowdsec_control_directory="$scratch/$scenario/crowdsec"
            local backup_exporter=dummy-exporter app_directory=dummy-app backup_recovery_job='' backup_maintenance_id=''
            local fixture_request_id=12345678-1234-4234-8234-123456789abc
            declare -a child_pids=() child_names=()
            mkdir "$crowdsec_control_directory"
            printf '{"id":"%s"}\n' "$fixture_request_id" > "$backup_control_directory/request.json"
            load_function "$backup_supervisor" perform_managed_backup
            load_function "$backup_supervisor" backup_write_result
            load_function "$entrypoint" shutdown_children
            load_function "$entrypoint" on_shutdown_signal
            trap shutdown_children EXIT
            trap on_shutdown_signal TERM INT
            record() { printf '%s\n' "$*" >> "$backup_control_directory/events"; }
            bun() {
                case $3 in
                    --request-id) printf '%s\n' "$fixture_request_id" ;;
                    --result) record "result $4 $5" ;;
                    *) fail 'unexpected fixture command' ;;
                esac
            }
            backup_stop_consumer_phase() {
                record "drain $1"
                [[ $scenario != forced ]]
            }
            backup_quiesce_controller() { backup_maintenance_id=$1; record retain-controller; }
            backup_stop_retained_caddy() {
                [[ -n $backup_maintenance_id ]] || return 0
                record stop-retained-caddy
                backup_maintenance_id=''
            }
            backup_assert_consumers_stopped() {
                record writer-check
                [[ $scenario != orphan ]] || fatal 'surviving writer fixture'
            }
            backup_assert_state_children_running() { record state-check; }
            backup_run_exporter() {
                record export
                [[ $scenario != interrupted ]] || on_shutdown_signal
                [[ $scenario != execution_failed ]]
            }
            start_crowdsec_supervisor() { record restart-crowdsec; }
            start_controller() {
                record restart-controller
                [[ $scenario != recovery_failed ]] || fatal 'failed recovery fixture'
            }
            start_app_manager() { record apps; }
            start_management_ingress() { record restart-ingress; }
            start_web() { record restart-web; }
            wait_for_web_readiness() { record ready; }
            perform_managed_backup
            [[ ! -e $backup_control_directory/request.json && -f $backup_control_directory/active.json ]] \
                || fail 'request was not claimed'
            [[ -z $backup_recovery_job ]] || fail 'completed recovery retained a pending failure'
        ); then status=0; else status=$?; fi

        local events
        events=$(<"$scratch/$scenario/events")
        case $scenario in
            success|execution_failed)
                ((status == 0)) || fail "$scenario maintenance failed"
                [[ $events == "drain apps
drain web
retain-controller
drain crowdsec
writer-check
export
state-check
stop-retained-caddy
writer-check
restart-crowdsec
restart-controller
restart-ingress
restart-web
ready
result 12345678-1234-4234-8234-123456789abc $scenario
apps" ]] || fail "$scenario ordering or result changed"
                ;;
            recovery_failed)
                ((status != 0)) || fail 'failed recovery was accepted'
                [[ $events == *'result 12345678-1234-4234-8234-123456789abc recovery_failed'* ]] \
                    || fail 'recovery failure was not reported before shutdown'
                [[ $events != *restart-web* ]] || fail 'failed recovery continued startup'
                ;;
            forced|orphan)
                ((status != 0)) || fail "$scenario quiescing was accepted"
                [[ $events != *export* && $events != *restart-* && $events != *result* ]] \
                    || fail "$scenario quiescing executed backup or reported success"
                ;;
            interrupted)
                ((status == 0)) || fail 'shutdown signal exit failed'
                [[ $events != *restart-* && $events != *result* ]] || fail 'interrupted maintenance restarted consumers'
                ;;
        esac
    done
    printf 'PASS: maintenance ordering, failed export recovery, failed restart, forced/orphan rejection, interruption\n'
)

test_drain() (
    load_function "$backup_supervisor" backup_stop_consumer_phase
    local mode index
    for mode in graceful forced abnormal; do
        (
            declare -a child_pids=(101 102 103 104 105 106 107)
            declare -a child_names=(web postgres controller valkey crowdsec-supervisor backups ingress)
            appliance_drain() {
                [[ $* == "application 101 103 107 -- 102 104 106" ]] || fail 'drain selected incorrect targets or critical processes'
                [[ $mode != forced ]]
            }
            wait() { [[ $mode != abnormal ]]; }
            if backup_stop_consumer_phase application; then
                [[ $mode == graceful ]] || fail "$mode stop was accepted"
            else
                [[ $mode != graceful ]] || fail 'graceful drain was rejected'
            fi
            if [[ $mode == forced ]]; then
                [[ ${#child_pids[@]} == 7 ]] || fail 'unsafe drain lost child ownership before teardown'
            else
                [[ ${child_names[*]} == 'postgres valkey crowdsec-supervisor backups' ]] || fail 'reaped children still owned'
            fi
        )
    done
    (
        declare -a child_pids=(101 102 103 104 105 106)
        declare -a child_names=(web postgres ingress app-manager valkey backups)
        appliance_drain() {
            case $1 in
                apps) [[ $* == 'apps 104 -- 102 105 106' ]] || fail 'restore stopped a management status consumer' ;;
                web) [[ $* == 'web 101 103 -- 102 105 106' ]] || fail 'management ingress outlived full web drain' ;;
                *) fail 'unexpected backup phase' ;;
            esac
        }
        wait() { :; }
        backup_stop_consumer_phase apps
        [[ ${child_names[*]} == 'web postgres ingress valkey backups' ]] || fail 'management status unavailable during restore'
        backup_stop_consumer_phase web
        [[ ${child_names[*]} == 'postgres valkey backups' ]] || fail 'full backup retained management consumers'
    )
    printf 'PASS: bounded consumer drain preserves state services and removes only reaped children\n'
)

test_export_interruption() (
    local scratch supervisor_pid attempt
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-backup-cancellation.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    (
        declare -a child_pids=() child_names=()
        local backup_exporter=dummy-exporter backup_recovery_job=''
        backup_stop_retained_caddy() { :; }
        load_function "$entrypoint" start_child
        load_function "$entrypoint" shutdown_children
        load_function "$entrypoint" on_shutdown_signal
        load_function "$backup_supervisor" backup_run_exporter
        trap shutdown_children EXIT
        trap on_shutdown_signal INT TERM
        backup_assert_state_children_running() { :; }
        timeout() {
            [[ $* == '--signal=TERM --kill-after=5s 14700s bun --no-env-file dummy-exporter --run dummy-id' ]] \
                || fail 'export escaped the fixed command and timeout'
            exec bash -c '
                trap '\''touch "$1/exporter-stopped"; exit 0'\'' TERM
                touch "$1/exporter-ready"
                while :; do sleep 0.02; done
            ' fixture "$scratch"
        }
        backup_run_exporter dummy-id
        touch "$scratch/export-returned"
    ) &
    supervisor_pid=$!
    for attempt in $(seq 1 100); do
        [[ ! -e $scratch/exporter-ready ]] || break
        sleep 0.02
    done
    [[ -e $scratch/exporter-ready ]] || fail 'export fixture did not start'
    kill -TERM "$supervisor_pid"
    wait "$supervisor_pid" || fail 'export cancellation did not stop supervisor cleanly'
    [[ -e $scratch/exporter-stopped && ! -e $scratch/export-returned ]] \
        || fail 'SIGTERM did not cancel the owned exporter before returning'
    printf 'PASS: SIGTERM interrupts export polling and drains the owned exporter\n'
)

test_export_outcome() (
    local fixture_status
    load_function "$backup_supervisor" backup_run_exporter
    for fixture_status in 0 1 2 124 137 143; do
        if (
            declare -a child_pids=() child_names=()
            local backup_exporter=dummy-exporter status=0
            start_child() { child_pids+=(999); child_names+=(backup-export); }
            kill() { return 1; }
            wait() { return "$fixture_status"; }
            backup_assert_state_children_running() { :; }
            backup_run_exporter dummy-id || status=$?
            ((fixture_status < 2 && status == fixture_status)) || fail 'unsafe exporter termination returned to maintenance'
            [[ ${#child_pids[@]} == 0 ]] || fail 'exporter was not reaped and removed'
        ); then
            ((fixture_status < 2)) || fail 'unsafe exporter exit was accepted'
        else
            ((fixture_status >= 2)) || fail 'normal exporter exit was rejected'
        fi
    done
    printf 'PASS: exporter timeout and signal exits stop the appliance before consumer recovery\n'
)

test_process_guard() (
    [[ $(uname -s) == Linux && $(id -u) == 0 ]] \
        || { printf 'SKIP: process guard requires disposable Linux namespace root\n'; exit 77; }
    command -v setpriv >/dev/null && command -v setsid >/dev/null \
        || { printf 'SKIP: process guard requires setpriv and setsid\n'; exit 77; }
    local valkey_pid='' survivor_pid=''
    cleanup() {
        local owned_pid
        for owned_pid in "$valkey_pid" "$survivor_pid"; do
            [[ -z $owned_pid ]] || kill -KILL "$owned_pid" 2>/dev/null || true
            [[ -z $owned_pid ]] || wait "$owned_pid" 2>/dev/null || true
        done
    }
    trap cleanup EXIT
    load_function "$production_directory/fault-supervisor.sh" appliance_supervision
    load_function "$backup_supervisor" backup_assert_consumers_stopped
    load_function "$backup_supervisor" backup_assert_state_children_running
    setpriv --reuid=10001 --regid=10001 --clear-groups -- sleep 30 &
    valkey_pid=$!
    declare -a child_pids=("$valkey_pid") child_names=(valkey)
    backup_assert_consumers_stopped || fail 'the owned Valkey PID was not exempted'
    setpriv --reuid=10004 --regid=10004 --clear-groups -- sleep 30 &
    survivor_pid=$!
    local attempt
    for attempt in $(seq 1 100); do
        if grep -q $'^Uid:\t10004\t' "/proc/$survivor_pid/status"; then break; fi
        sleep 0.01
    done
    grep -q $'^Uid:\t10004\t' "/proc/$survivor_pid/status" || fail 'ingress fixture did not drop identity'
    appliance_supervision verify-backup preserve-web "$valkey_pid" 0 || fail 'restore status lost ingress'
    if appliance_supervision verify-backup all "$valkey_pid" 0; then fail 'full backup admitted ingress'; fi
    kill -KILL "$survivor_pid"
    wait "$survivor_pid" 2>/dev/null || true
    survivor_pid=''
    setsid setpriv --reuid=10001 --regid=10001 --clear-groups -- sleep 30 &
    survivor_pid=$!
    for attempt in $(seq 1 100); do
        if grep -q $'^Uid:\t10001\t' "/proc/$survivor_pid/status"; then break; fi
        sleep 0.01
    done
    grep -q $'^Uid:\t10001\t' "/proc/$survivor_pid/status" || fail 'survivor fixture did not drop identity'
    if appliance_supervision verify-backup all "$valkey_pid" 0; then
        fail 'an independent surviving consumer was accepted'
    fi
    printf 'PASS: actual detached consumer identity blocks export while the owned Valkey PID is preserved\n'
)

test_startup_admission() (
    local scratch
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-backup-startup.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    (
        local backup_control_directory="$scratch" app_directory=dummy-app backup_exporter=dummy-exporter readiness_probes=0
        declare -a child_pids=() child_names=()
        load_function "$entrypoint" wait_for_command
        load_function "$entrypoint" wait_for_web_readiness
        load_function "$entrypoint" monitor_children
        load_function "$entrypoint" assert_children_running
        # The dispatcher runs the real startup guard around the stubbed migration step.
        load_function "$entrypoint" migrate_or_hold_proxy
        load_function "$entrypoint" hold_proxy_only
        source /dev/stdin <<< "$(grep -E '^database_newer_than_image_status=[0-9]+$' "$entrypoint")"
        require_public_origin() { :; }
        initialize_layout() { :; }
        initialize_secrets() { :; }
        start_backup_agent() {
            # Catch-up is admitted before database and web startup complete.
            printf '{"id":"12345678-1234-4234-8234-123456789abc"}\n' > "$scratch/request.json"
        }
        start_crowdsec_supervisor() { :; }
        start_controller() { :; }
        initialize_postgres_data_directory() { :; }
        start_postgres() { :; }
        start_valkey() { :; }
        run_migrations() { touch "$scratch/migrated"; }
        apply_app_ui_authority() { [[ -e $scratch/migrated ]] || fail 'provisioned authority before migrations'; touch "$scratch/authority"; }
        start_management_ingress() { [[ -e $scratch/authority ]] || fail 'ingress admitted before authority provisioning'; touch "$scratch/ingress"; }
        start_web() { [[ -e $scratch/ingress ]] || fail 'web started before ingress'; touch "$scratch/web-started"; }
        start_app_manager() { [[ -e $scratch/restore-confirmed ]] || fail 'apps resumed before restore completion'; }
        timeout() {
            [[ $1 == --signal=TERM && $2 == --kill-after=1s && $3 == 5s ]] \
                || fail 'web readiness probe lost its timeout'
            shift 3
            "$@"
        }
        bun() {
            if [[ $* == '--no-env-file dummy-exporter --confirm-restarted-restore' ]]; then
                [[ -e $scratch/web-ready && $readiness_probes == 3 ]] \
                    || fail 'restore recovery was confirmed before web readiness'
                touch "$scratch/restore-confirmed"
                return
            fi
            if [[ $* == '--no-env-file dummy-exporter --request-kind' ]]; then
                printf 'backup\n'
                return
            fi
            [[ $* == '--no-env-file dummy-app/docker/web/healthcheck.ts' ]] \
                || fail 'startup used a different readiness check'
            readiness_probes=$((readiness_probes + 1))
            ((readiness_probes >= 3)) || return 1
            touch "$scratch/web-ready"
        }
        sleep() { :; }
        perform_managed_backup() {
            [[ -e $scratch/web-started && -e $scratch/web-ready && -e $scratch/restore-confirmed && $readiness_probes == 3 ]] \
                || fail 'queued maintenance entered before initial web readiness'
            touch "$scratch/maintenance-started"
            exit 0
        }
        # Execute the actual normal-startup dispatcher with isolated role stubs.
        source /dev/stdin <<< "$(sed -n '/^require_public_origin$/,$p' "$entrypoint")"
    )
    [[ -e $scratch/maintenance-started ]] || fail 'queued catch-up was not processed after readiness'
    printf 'PASS: queued catch-up waits for initial web readiness before maintenance admission\n'
)

test_authority_provisioning() (
    local applications=0 migrations=0
    load_function "$entrypoint" migrate_or_hold_proxy
    load_function "$entrypoint" apply_app_ui_authority
    run_migrations() { migrations=$((migrations + 1)); }
    gosu() {
        [[ $* == 'postgres psql --no-psqlrc --no-password --host=/var/run/postgresql --username=postgres --dbname=rentnerproxy --set=ON_ERROR_STOP=1 --single-transaction --file=/usr/local/etc/rentnerproxy/ui-authority.sql' ]] \
            || fail 'authority grants escaped their atomic local provisioning command'
        [[ $migrations == $((applications + 1)) ]] || fail 'authority provisioning did not follow migrations'
        applications=$((applications + 1))
    }
    migrate_or_hold_proxy
    migrate_or_hold_proxy
    [[ $applications == 2 ]] || fail 'a current schema skipped authority provisioning'
    printf 'PASS: repeated startup reprovisions the asset authority after migrations\n'
)

test_readiness_polling() (
    local role scenario status
    for role in command web controller; do
        for scenario in ready timeout late children_failed; do
            status=0
            (
                local SECONDS=0 probes=0 sleeps=0 checks=0 app_directory=dummy-app
                load_function "$entrypoint" wait_for_command
                load_function "$entrypoint" wait_for_web_readiness
                load_function "$production_directory/fault-supervisor.sh" wait_for_controller_progress
                fatal() { exit 77; }
                assert_children_running() {
                    checks=$((checks + 1))
                    [[ $scenario != children_failed ]] || fatal 'child stopped'
                }
                sleep() {
                    [[ $1 == 0.2 ]] || fail 'readiness polling lost its subsecond interval'
                    sleeps=$((sleeps + 1))
                    SECONDS=$((sleeps / 5))
                }
                probe() {
                    probes=$((probes + 1))
                    if [[ $scenario == late ]]; then SECONDS=61; return 0; fi
                    [[ $scenario == ready && $probes -ge 3 ]]
                }
                bun() { probe; }
                gosu() { probe; }
                timeout() {
                    [[ $1 == --signal=TERM && $2 == --kill-after=1s ]] || fail 'readiness probe lost termination bounds'
                    [[ $3 =~ ^[1-5]s$ ]] || fail 'readiness probe exceeded remaining budget'
                    shift 3
                    "$@"
                }
                case $role in
                    command) wait_for_command fixture probe ;;
                    web) wait_for_web_readiness ;;
                    controller) wait_for_controller_progress ;;
                esac
                [[ $scenario == ready && $probes == 3 && $sleeps == 2 && $checks -ge 2 ]] \
                    || fail 'readiness admitted work without live children and successful probe'
            ) || status=$?
            if [[ $scenario == ready ]]; then
                ((status == 0)) || fail "$role readiness rejected a ready process"
            else
                ((status == 77)) || fail "$role readiness accepted $scenario"
            fi
        done
    done
    printf 'PASS: subsecond readiness polling retains deadlines and child-failure fences\n'
)

test_restore_maintenance() (
    local scratch scenario scenario_pid
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-restore-maintenance.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    for scenario in success execution_failed controller_failed layout_failed authority_failed web_failed; do
        mkdir "$scratch/$scenario"
        (
            set -e
            local backup_control_directory="$scratch/$scenario" crowdsec_control_directory="$scratch/$scenario/crowdsec"
            local backup_exporter=dummy-exporter backup_recovery_job='' backup_maintenance_id=''
            declare -a child_pids=() child_names=()
            mkdir "$crowdsec_control_directory"
            printf '{"id":"12345678-1234-4234-8234-123456789abc","kind":"restore"}\n' > "$backup_control_directory/request.json"
            load_function "$backup_supervisor" perform_managed_restore
            load_function "$entrypoint" shutdown_children
            trap shutdown_children EXIT
            record() { printf '%s\n' "$*" >> "$backup_control_directory/events"; }
            bun() { [[ $3 == --request-id ]] || fail 'unexpected restore fixture command'; printf '12345678-1234-4234-8234-123456789abc\n'; }
            backup_stop_consumer_phase() {
                record "drain $1"
                [[ $scenario != controller_failed || $1 != controller ]]
            }
            backup_quiesce_controller() {
                backup_maintenance_id=$1
                backup_stop_consumer_phase controller 23 || fatal 'controller failed to quiesce'
            }
            backup_stop_retained_caddy() {
                [[ -n $backup_maintenance_id ]] || return 0
                record stop-retained-caddy
                backup_maintenance_id=''
            }
            backup_assert_consumers_stopped() {
                if [[ ${1:-} == preserve-web ]]; then record writer-check
                else
                    [[ -z $backup_maintenance_id ]] || fail 'retained proxy survived final replacement'
                    record final-writer-check
                fi
            }
            backup_assert_state_children_running() { record state-check; }
            backup_run_exporter() { [[ $2 == --restore ]] || fail 'restore invoked backup capture'; record restore; [[ $scenario != execution_failed ]]; }
            backup_write_result() { record "result $2"; }
            initialize_layout() { record layout; [[ $scenario != layout_failed ]]; }
            initialize_secrets() { record secrets; }
            start_crowdsec_supervisor() { record crowdsec; }
            start_controller() { record controller; }
            run_migrations() { record migrations; }
            apply_app_ui_authority() { record authority; [[ $scenario != authority_failed ]]; }
            start_management_ingress() { record ingress; }
            start_app_manager() { record apps; }
            start_web() { record web; }
            wait_for_web_readiness() { record ready; [[ $scenario != web_failed ]] || fatal 'restored web failed readiness'; }
            perform_managed_restore
        ) &
        scenario_pid=$!
        if wait "$scenario_pid"; then
            [[ $scenario == success ]] || fail "restore failure was accepted: $scenario"
        else
            [[ $scenario != success ]] || fail 'valid restore fixture failed'
        fi
        case $scenario in
            success)
                [[ $(cat "$scratch/$scenario/events") == $'drain apps\ndrain controller\ndrain crowdsec\nwriter-check\nrestore\nstate-check\ndrain web\nstop-retained-caddy\nfinal-writer-check\nlayout\nsecrets\ncrowdsec\ncontroller\nmigrations\nauthority\ningress\nweb\nready\nresult success\napps' ]] \
                    || fail 'restore lost writer fences, maintenance web continuity, key reload or verified success ordering'
                ;;
            execution_failed)
                [[ $(cat "$scratch/$scenario/events") != *$'drain web'* ]] || fail 'failed replacement restarted consumers'
                ;;
            authority_failed)
                [[ $(cat "$scratch/$scenario/events") == *$'migrations\nauthority\nresult recovery_failed' ]] \
                    || fail 'failed restore authorization provisioning admitted management or app-manager'
                ;;
            layout_failed)
                [[ $(cat "$scratch/$scenario/events") == $'drain apps\ndrain controller\ndrain crowdsec\nwriter-check\nrestore\nstate-check\ndrain web\nstop-retained-caddy\nfinal-writer-check\nlayout\nresult recovery_failed' ]] \
                    || fail 'unsafe restored layout continued service startup'
                ;;
        esac
        if [[ $scenario != success ]]; then
            [[ $(cat "$scratch/$scenario/events") != *'result success'* ]] || fail 'restore emitted false success'
        fi
    done
    printf 'PASS: restore preserves maintenance web, fences all state writers, reloads keys and proves readiness before success\n'
)

test_restart_proof_reset() (
    local scratch
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-restore-proof.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    local backup_control_directory="$scratch" backup_state_directory="$scratch" app_directory=dummy-app
    touch "$scratch/agent.sock" "$scratch/restore-restarted.json" "$scratch/app-ui-admission.json"
    load_function "$backup_supervisor" start_backup_agent
    initialize_backup_lock() { :; }
    install() { :; }
    start_child() {
        [[ ! -e $scratch/agent.sock && ! -e $scratch/restore-restarted.json && ! -e $scratch/app-ui-admission.json ]] \
            || fail 'new agent accepted readiness evidence from the previous boot'
        touch "$scratch/new-agent"
    }
    wait_for_command() { :; }
    start_backup_agent
    [[ -e $scratch/new-agent ]] || fail 'fresh backup agent was not started'
    printf 'PASS: each agent boot discards stale restore readiness evidence before startup\n'
)

test_lock_filesystem() (
    [[ $(uname -s) == Linux && $(id -u) == 0 ]] \
        || { printf 'SKIP: backup lock cases require disposable Linux namespace root\n'; exit 77; }
    local scratch variant before lock_inode
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-backup-lock.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    local backup_state_directory="$scratch/backups" protected="$scratch/protected"
    load_function "$backup_supervisor" initialize_backup_lock
    printf 'protected fixture\n' > "$protected"
    chmod 0644 "$protected"
    before=$(stat -c '%u:%g:%a:%h' -- "$protected")
    for variant in symlink file permissions owner; do
        case $variant in
            symlink) ln -s "$scratch" "$backup_state_directory" ;;
            file) touch "$backup_state_directory" ;;
            permissions) mkdir -m 0755 "$backup_state_directory" ;;
            owner)
                mkdir -m 0700 "$backup_state_directory"
                chown 10001:10001 "$backup_state_directory"
                ;;
        esac
        if (initialize_backup_lock); then fail "accepted unsafe backup state directory: $variant"; fi
        [[ ! -e $scratch/agent.lock ]] || fail 'backup lock followed a directory selector'
        rm -rf -- "$backup_state_directory"
    done
    for variant in symlink hardlink directory owner; do
        mkdir -m 0700 "$backup_state_directory"
        case $variant in
            symlink) ln -s "$protected" "$backup_state_directory/agent.lock" ;;
            hardlink) ln "$protected" "$backup_state_directory/agent.lock" ;;
            directory) mkdir "$backup_state_directory/agent.lock" ;;
            owner)
                touch "$backup_state_directory/agent.lock"
                chown 10001:10001 "$backup_state_directory/agent.lock"
                ;;
        esac
        if (initialize_backup_lock); then fail "accepted unsafe backup agent lock: $variant"; fi
        [[ $(stat -c '%a' -- "$protected") == 644 ]] || fail 'backup lock changed a protected target'
        rm -rf -- "$backup_state_directory"
    done
    [[ $(stat -c '%u:%g:%a:%h' -- "$protected") == "$before" ]] || fail 'backup lock changed protected metadata'
    initialize_backup_lock
    [[ $(stat -c '%u:%a' -- "$backup_state_directory") == 0:700 ]] || fail 'backup state directory is not private'
    [[ $(stat -c '%u:%a:%h' -- "$backup_state_directory/agent.lock") == 0:600:1 ]] || fail 'backup lock metadata is unsafe'
    lock_inode=$(stat -c '%d:%i' -- "$backup_state_directory/agent.lock")
    initialize_backup_lock
    [[ $(stat -c '%d:%i' -- "$backup_state_directory/agent.lock") == "$lock_inode" ]] || fail 'backup lock inode was replaced'
    printf 'PASS: private persistent lock rejects unsafe directories/selectors and preserves its inode\n'
)

if [[ ${1:-} == --linux-processes ]]; then
    test_lock_filesystem
    test_process_guard
    exit
fi

test_unknown_consumer_scan
test_consumer_scan_exceptions
test_maintenance
test_drain
test_export_outcome
test_export_interruption
test_startup_admission
test_authority_provisioning
test_readiness_polling
test_restart_proof_reset
test_restore_maintenance
