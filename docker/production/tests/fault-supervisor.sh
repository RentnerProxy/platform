#!/usr/bin/env bash

# Disposable process fixtures; no application, database, or production state.
set -Eeuo pipefail
readonly production_directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
readonly supervisor="$production_directory/fault-supervisor.sh"

# Distinguish a broken regression assertion from the expected production fail-stop status.
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# Model appliance teardown with a recognizable status that rejection fixtures can assert.
fatal() { printf '%s\n' "$*" >&2; exit 77; }
# Keep production progress messages out of the fixture's admission-order evidence.
log() { :; }

# Isolate lifecycle state and scratch files while preserving real kernel process identity checks.
setup() {
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/rentnerproxy-fault-supervisor.XXXXXX")
    cleanup_pids=()
    trap cleanup EXIT
    source "$supervisor"
    if [[ ! -x /usr/local/bin/rentnerproxy-controller ]]; then
        appliance_drain() { fixture_drain "$@"; }
        appliance_supervision() {
            case $1 in
                verify-web) return 0 ;;
                reserve-web-restart)
                    # Supply only the next fixture timestamp for shell orchestration.
                    shift
                    local now=$1
                    shift
                    (($# < 3)) || return 1
                    printf '%d.000' "$((1 << $#))"
                    printf ' %s' "$@" "$now"
                    printf '\n' ;;
                *) fail 'unexpected supervisor command' ;;
            esac
        }
    fi
    # source executes inside this setup function; make its declared arrays
    # available to the functions exercised after setup returns.
    declare -ga web_restart_times=()
    declare -gA dependency_health_failures=()
    supervisor_phase=running
    backup_control_directory="$scratch"
    management_web_socket="$scratch/management/web.sock"
    backup_exporter=fixture-exporter
    backup_recovery_job=''
    backup_maintenance_id=''
    fixture_fence=0
    fixture_controller=0
    fixture_live=0
    fixture_dependency_role=''
    fixture_dependency_failure=0
    fixture_valkey_reply=PONG
    valkey_directory=/fixture-valkey
    fixture_request_during_backoff=false
    child_pids=()
    child_names=()
    SECONDS=0
}

# Resume, kill and reap only fixture-owned processes, including children intentionally stopped by tests.
cleanup() {
    local pid
    for pid in "${cleanup_pids[@]}"; do
        kill -CONT "$pid" 2>/dev/null || true
        kill -KILL "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
    rm -rf -- "$scratch"
}

# Keep the actual /proc, kill and wait implementation. Only deadlines and
# external application probes are accelerated/stubbed.
sleep() {
    case $1 in
        0.1) SECONDS=$((SECONDS + 20)); command sleep 0.02 ;;
        *)
            [[ $1 =~ ^[124]\.[0-9]{3}$ ]] || fail "unexpected backoff: $1"
            ((10#${1#*.} <= 249)) || fail 'jitter exceeds 249ms'
            printf '%s\n' "$1" >> "$scratch/backoffs"
            if $fixture_request_during_backoff; then touch "$scratch/request.json"; fi
            ;;
    esac
}

# Verify every external probe retains its production timeout contract before invoking its stub.
timeout() {
    [[ $1 == --signal=TERM && $2 == --kill-after=1s && ( $3 == 4s || $3 == 2s ) ]] || fail 'unbounded probe'
    shift 3
    "$@"
}

# Record private-journal admission checks and reject any command that bypasses the restart-safety contract.
bun() {
    [[ $1 == --no-env-file && $2 == "$backup_exporter" && $3 == --assert-web-restart-safe ]] \
        || fail 'recovery did not consult the private journal'
    printf 'fence\n' >> "$scratch/events"
    return "$fixture_fence"
}

# Model controller progress and functional database/cache probes independently of web readiness.
gosu() {
    case $* in
        'rentnerproxy /usr/local/bin/rentnerproxy-controller --healthcheck progress') return "$fixture_controller" ;;
        'postgres psql --no-psqlrc --no-password --host=/var/run/postgresql --username=rentnerproxy --dbname=rentnerproxy --set=ON_ERROR_STOP=1 --command=SELECT 1')
            [[ $fixture_dependency_role != PostgreSQL ]] || return "$fixture_dependency_failure" ;;
        "rentnerproxy $valkey_directory/bin/valkey-cli -e -h 127.0.0.1 ping")
            if [[ $fixture_dependency_role == Valkey && $fixture_dependency_failure != 0 ]]; then
                return "$fixture_dependency_failure"
            fi
            printf '%s\n' "$fixture_valkey_reply" ;;
        *) fail 'unexpected role or readiness-dependent probe' ;;
    esac
    return 0
}

# Keep backup-agent socket health distinct from web liveness and reject readiness-dependent polling.
curl() {
    case "$*" in
        "--silent --fail --max-time 2 --output /dev/null --unix-socket $backup_control_directory/agent.sock http://localhost/status")
            [[ $fixture_dependency_role != backups ]] || return "$fixture_dependency_failure" ;;
        "--silent --fail --max-time 2 --output /dev/null --unix-socket $management_web_socket http://localhost/health/live")
            return "$fixture_live" ;;
        '--silent --fail --max-time 2 --output /dev/null http://127.0.0.1:3000/health/live')
            [[ $fixture_dependency_role != ingress ]] || return "$fixture_dependency_failure" ;;
        *) fail 'unexpected liveness probe or socket' ;;
    esac
}

# Exercise shell admission order on runners without the production controller.
# Rust tests exercise the native deadlines with short synthetic durations.
fixture_drain() {
    [[ $1 == web-recovery && $3 == -- ]] || fail 'invalid native recovery invocation'
    local target=${2%:*} critical count
    shift 3
    for critical in "$@"; do supervisor_process_live "$critical" || return 1; done
    kill -TERM "$target" 2>/dev/null || :
    command sleep 0.01
    if supervisor_process_live "$target"; then kill -KILL "$target"; fi
    for ((count=0; count<100; count++)); do
        supervisor_process_live "$target" || return 0
        command sleep 0.01
    done
    return 1
}

# Launch a real child with normal, ignored-TERM or stopped signal behavior and retain its exact start time.
spawn_web() {
    local mode=${1:-term} pid attempts
    if [[ $mode == ignore || $mode == stopped ]]; then appliance_drain() { fixture_drain "$@"; }; fi
    case $mode in
        term|stopped) command sleep 120 & ;;
        ignore)
            bash -c 'trap "" TERM; touch "$1"; exec sleep 120' fixture "$scratch/ignoring" &
            ;;
        *) fail "unknown fixture mode: $mode" ;;
    esac
    pid=$!
    cleanup_pids+=("$pid")
    child_pids+=("$pid")
    child_names+=(web)
    web_process_start=$(supervisor_process_start "$pid") || fail 'missing real starttime'
    if [[ $mode == ignore ]]; then
        for ((attempts=0; attempts<100; attempts++)); do
            [[ ! -e $scratch/ignoring ]] || break
            command sleep 0.01
        done
        [[ -e $scratch/ignoring ]] || fail 'TERM-ignoring child did not initialize'
    fi
    if [[ $mode == stopped ]]; then kill -STOP "$pid"; fi
}

# Record replacement admission before creating its real child so ordering assertions detect overlapping writers.
start_web() {
    printf 'start\n' >> "$scratch/events"
    spawn_web
}

# Mark the readiness boundary without launching application services or depending on a real database.
wait_for_web_readiness() { printf 'ready\n' >> "$scratch/events"; }

# Require the production fail-stop path in a subshell while leaving parent-owned fixture cleanup intact.
expect_rejected() {
    local status=0
    (trap - EXIT; "$@") > "$scratch/rejection" 2>&1 || status=$?
    [[ $status == 77 ]] || fail "expected fail-stop, got $status: $(cat "$scratch/rejection")"
}

# Prove exited, TERM-responsive, TERM-ignoring and stopped web children are reaped before replacement admission.
# The retained controller child must keep its original ownership and remain alive.
test_real_termination() (
    local mode old_pid critical_pid
    for mode in term ignore stopped exited; do
        (
            setup
            command sleep 120 &
            critical_pid=$!
            cleanup_pids+=("$critical_pid")
            child_pids+=("$critical_pid")
            child_names+=(controller)
            if [[ $mode == exited ]]; then
                spawn_web
                kill -KILL "${child_pids[1]}"
                wait "${child_pids[1]}" 2>/dev/null || true
            else
                spawn_web "$mode"
            fi
            old_pid=${child_pids[1]}
            recover_web 1 "$mode"
            [[ ! -e /proc/$old_pid ]] || fail "$mode old child was not reaped"
            supervisor_process_live "$critical_pid" || fail 'controller was disturbed'
            [[ ${child_pids[0]} == "$critical_pid" && ${#child_pids[@]} == 2 ]] || fail 'child ownership changed'
            [[ $(cat "$scratch/events") == $'fence\nfence\nfence\nstart\nready' ]] || fail 'admission order changed'
            [[ $web_recovery_active == false && $web_health_failures == 0 ]] || fail 'recovery did not finish'
        )
    done
    printf 'PASS: crashed, TERM, ignored TERM and STOP web children are reaped before isolated admission\n'
)

# Reject recovery across lifecycle transitions, maintenance selectors, unsafe journals and unknown process ownership.
# A request arriving during backoff must still prevent replacement admission.
test_recovery_fences() (
    local variant pid
    for variant in starting maintenance stopping request active request-link recovery backup journal unknown-identity mismatched-identity delayed-request; do
        (
            setup
            spawn_web
            pid=${child_pids[0]}
            case $variant in
                starting|maintenance|stopping) supervisor_phase=$variant ;;
                request) touch "$scratch/request.json" ;;
                active) touch "$scratch/active.json" ;;
                request-link) ln -s "$scratch/missing" "$scratch/request.json" ;;
                recovery) backup_recovery_job=42 ;;
                backup) backup_maintenance_id=fixture ;;
                journal) fixture_fence=1 ;;
                unknown-identity) web_process_start='' ;;
                mismatched-identity) web_process_start=0 ;;
                delayed-request) fixture_request_during_backoff=true ;;
            esac
            expect_rejected recover_web 0 "$variant"
            [[ ! -f $scratch/events ]] || ! command grep -q '^start$' "$scratch/events" || fail "$variant admitted web"
            if [[ $variant != delayed-request ]]; then
                supervisor_process_live "$pid" || fail "$variant signaled an unproven process"
            fi
        )
    done
    printf 'PASS: lifecycle, maintenance, persisted journal and exact process identity fences reject recovery\n'
)

# Verify successful replacements retain the three-attempt budget and use 1/2/4-second backoff with at most 249ms jitter.
test_restart_budget() (
    local attempt index
    setup
    spawn_web
    for attempt in 1 2 3; do
        index=${!child_pids[*]}
        recover_web "$index" repeated-crash
        [[ ${#web_restart_times[@]} == "$attempt" ]] || fail 'successful start reset the retry budget'
    done
    [[ $(cut -d. -f1 "$scratch/backoffs") == $'1\n2\n4' ]] || fail 'backoff is not exponential'
    index=${!child_pids[*]}
    expect_rejected recover_web "$index" fourth-crash
    [[ $(command grep -c '^start$' "$scratch/events") == 3 ]] || fail 'exhausted budget started web'
    SECONDS=400
    recover_web "$index" expired-window
    [[ ${#web_restart_times[@]} == 1 ]] || fail 'expired budget was not reclaimed'
    printf 'PASS: three successful admissions retain the rolling budget and bounded jitter/backoff\n'
)

# Prove rolling-window expiry removes only attempts that have reached 300 seconds.
test_budget_boundary() (
    setup
    web_restart_times=(100 101 102)
    SECONDS=399
    expect_rejected reserve_web_restart
    SECONDS=400
    reserve_web_restart
    [[ ${web_restart_times[*]} == '101 102 400' ]] || fail 'rolling window expired the wrong attempts'
    printf 'PASS: retry attempts expire individually at the 300-second boundary\n'
)

# A real controller exit during web termination must fail the appliance before replacement admission.
test_critical_child_failure() (
    setup
    local critical
    command sleep 120 &
    critical=$!
    cleanup_pids+=("$critical")
    child_pids+=("$critical")
    child_names+=(controller)
    spawn_web ignore
    kill -KILL "$critical"
    wait "$critical" 2>/dev/null || true
    expect_rejected recover_web 1 critical-child-exit
    [[ $(cat "$scratch/events") == fence ]] || fail 'critical process loss admitted web'
    printf 'PASS: critical process exit during web termination fails the appliance boundary\n'
)

# Keep healthy web liveness independent of readiness and recover after three liveness misses.
# Controller progress failures must reset after success and fail-stop after three consecutive misses.
test_health() (
    setup
    spawn_web
    # Readiness/dependencies may be unavailable: neither probe is allowed to
    # ask for readiness, and healthy liveness must not consume restart budget.
    local attempt
    for attempt in 1 2 3 4; do
        next_health_check=0
        monitor_runtime_health
    done
    [[ ${#web_restart_times[@]} == 0 ]] || fail 'healthy liveness restarted the web'
    fixture_live=1
    for attempt in 1 2 3; do next_health_check=0; monitor_runtime_health; done
    [[ ${#web_restart_times[@]} == 1 ]] || fail 'three liveness misses did not recover web'
    fixture_live=0
    fixture_controller=1
    for attempt in 1 2; do next_health_check=0; monitor_runtime_health; done
    fixture_controller=0
    next_health_check=0
    monitor_runtime_health
    [[ $controller_health_failures == 0 ]] || fail 'controller success did not reset consecutive misses'
    fixture_controller=1
    for attempt in 1 2; do next_health_check=0; monitor_runtime_health; done
    next_health_check=0
    expect_rejected monitor_runtime_health
    [[ ${#web_restart_times[@]} == 1 ]] || fail 'controller failure restarted web'
    printf 'PASS: independent liveness recovers web; three consecutive controller progress misses fail-stop\n'
)

# Verify database, cache and backup-agent failures never spend the web restart budget.
# Consecutive misses reset after success, while a RESP error remains unhealthy despite CLI exit success.
test_dependency_health() (
    local role attempt
    for role in PostgreSQL Valkey backups ingress; do
        (
            setup
            spawn_web
            fixture_dependency_role=$role
            fixture_dependency_failure=1
            for attempt in 1 2; do next_health_check=0; monitor_runtime_health; done
            [[ ${#web_restart_times[@]} == 0 ]] || fail "$role misses restarted web"
            fixture_dependency_failure=0
            next_health_check=0
            monitor_runtime_health
            [[ ${dependency_health_failures[$role]} == 0 ]] || fail "$role success did not reset misses"
            fixture_dependency_failure=1
            for attempt in 1 2; do next_health_check=0; monitor_runtime_health; done
            next_health_check=0
            expect_rejected monitor_runtime_health
            [[ ${#web_restart_times[@]} == 0 ]] || fail "$role failure restarted web"
        )
    done
    (
        setup
        spawn_web
        # A RESP error may have a successful CLI exit code. Only PONG proves
        # this server can execute the cache command used by the application.
        fixture_valkey_reply='BUSY script is running'
        for attempt in 1 2; do next_health_check=0; monitor_runtime_health; done
        next_health_check=0
        expect_rejected monitor_runtime_health
        [[ ${#web_restart_times[@]} == 0 ]] || fail 'RESP error restarted web'
    )
    printf 'PASS: dependency misses reset on success and fail-stop after three misses without restarting web\n'
)

# Ensure health polling cannot initiate recovery during startup, maintenance, shutdown or an existing recovery.
test_monitor_lifecycle() (
    local phase
    setup
    fixture_controller=1
    fixture_live=1
    for phase in starting maintenance stopping; do
        supervisor_phase=$phase
        monitor_runtime_health
    done
    supervisor_phase=running
    web_recovery_active=true
    monitor_runtime_health
    [[ $web_health_failures == 0 && $controller_health_failures == 0 ]] || fail 'monitor ran during lifecycle transition'
    printf 'PASS: runtime health supervision is suppressed during startup, maintenance, shutdown and active recovery\n'
)

test_app_manager_restart() (
    setup
    source <(sed -n -e '/^assert_children_running() {$/,/^}$/p' \
        -e '/^start_app_manager() {$/,/^}$/p' -e '/^monitor_children() {$/,/^}$/p' \
        "$production_directory/entrypoint.sh")
    RENTNERPROXY_APP_INSTALLER_CONFIG=fixture
    controller_token_file=fixture
    controller_app_key_file=fixture-key
    start_child() {
        if [[ $1 == app-manager ]]; then
            [[ $* == 'app-manager env APP_ENCRYPTION_KEY_FILE=fixture-key RENTNERPROXY_CONTROLLER_TOKEN_FILE=fixture /usr/local/bin/rentnerproxy-controller --app-manager' ]] \
                || fail 'app manager launched without its own sealed frame key source'
        fi
        command sleep 120 &
        cleanup_pids+=("$!")
        child_pids+=("$!")
        child_names+=("$1")
    }
    log() { printf '%s\n' "$*" >> "$scratch/events"; }
    local old_pid controller_pid delay attempt marker checks=0
    start_child controller
    controller_pid=${child_pids[0]}
    start_app_manager
    for delay in 1 2 4 8 16 30 30 1; do
        old_pid=${child_pids[-1]}
        kill -KILL "$old_pid"
        for ((attempt=0; attempt<100; attempt++)); do
            supervisor_process_live "$old_pid" || break
            command sleep 0.01
        done
        supervisor_process_live "$old_pid" && fail 'killed manager remained live'
        if [[ $delay == 1 && $app_manager_restart_delay == 30 ]]; then
            SECONDS=$((app_manager_started_at + 60))
            assert_children_running
            [[ $app_manager_restart_delay == 1 ]] || fail 'stable uptime did not reset the backoff'
            break
        fi
        assert_children_running
        [[ ! -e /proc/$old_pid && ${child_names[*]} == controller ]] || fail 'app manager was not reaped'
        [[ $app_manager_restart_delay == "$delay" ]] || fail 'app manager restart delay changed'
        SECONDS=$app_manager_restart_at
        if [[ $delay == 1 ]]; then
            for marker in request.json active.json; do
                ln -s "$scratch/missing" "$scratch/$marker"
                restart_app_manager_if_due
                [[ ${child_names[*]} == controller ]] || fail "app manager launched during $marker"
                rm -- "$scratch/$marker"
            done
            supervisor_phase=maintenance
            restart_app_manager_if_due
            [[ ${child_names[*]} == controller ]] || fail 'app manager launched during maintenance'
            supervisor_phase=running
            backup_recovery_job=42
            restart_app_manager_if_due
            [[ ${child_names[*]} == controller ]] || fail 'app manager launched during backup recovery'
            backup_recovery_job=''
            backup_maintenance_id=fixture
            restart_app_manager_if_due
            [[ ${child_names[*]} == controller ]] || fail 'app manager launched during retained controller maintenance'
            backup_maintenance_id=''
            fixture_fence=1
            restart_app_manager_if_due
            [[ ${child_names[*]} == controller && $(< "$scratch/events") == *fence* ]] \
                || fail 'app manager ignored the persisted maintenance fence'
            ((app_manager_restart_at > SECONDS)) || fail 'app manager did not defer the next journal probe'
            fixture_fence=0
            SECONDS=$app_manager_restart_at
        fi
        restart_app_manager_if_due
        [[ ${child_pids[0]} == "$controller_pid" && ${child_pids[-1]} != "$old_pid" \
            && ${child_names[*]} == 'controller app-manager' ]] || fail 'replacement child ownership changed'
        supervisor_process_live "${child_pids[-1]}" || fail 'replacement app manager did not start'
    done
    [[ $(< "$scratch/events") == *'app manager stopped repeatedly (exit 137)'* ]] \
        || fail 'repeated app manager crashes were not logged'

    monitor_runtime_health() { checks=$((checks + 1)); }
    sleep() {
        [[ $1 == 0.2 ]] || fail 'app manager backoff blocked steady-state polling'
        if ((checks == 1)); then
            [[ ${child_names[*]} == controller ]] || fail 'app manager launched during backoff'
            SECONDS=$app_manager_restart_at
            return
        fi
        [[ $checks == 2 && ${child_names[*]} == 'controller app-manager' ]] \
            || fail 'steady-state poll did not replace the killed manager'
        printf 'PASS: killed app manager is reaped and replaced with bounded backoff outside maintenance\n'
        exit 0
    }
    SECONDS=$((app_manager_restart_at - 1))
    monitor_children
)

# Verify the full process scan blocks admission for a real untracked UID 10002 writer without signaling it.
test_orphan_writer() (
    setup
    if [[ ! -x /usr/local/bin/rentnerproxy-controller || $(id -u) != 0 ]] || ! command -v setpriv >/dev/null; then
        printf 'SKIP: real UID 10002 orphan fixture requires disposable Linux root and setpriv\n'
        return
    fi
    local orphan attempts
    setpriv --reuid=10002 --regid=10002 --clear-groups sleep 120 &
    orphan=$!
    cleanup_pids+=("$orphan")
    for ((attempts=0; attempts<100; attempts++)); do
        if command grep -q $'^Uid:\t10002\t' "/proc/$orphan/status"; then break; fi
        command sleep 0.01
    done
    command grep -q $'^Uid:\t10002\t' "/proc/$orphan/status" || fail 'orphan fixture did not drop identity'
    spawn_web
    expect_rejected recover_web 0 orphan-writer
    [[ $(cat "$scratch/events") == fence ]] || fail 'orphan writer passed admission'
    supervisor_process_live "$orphan" || fail 'unowned writer was signaled'
    printf 'PASS: full process scan blocks admission for an unowned UID 10002 writer\n'
)

[[ $(uname -s) == Linux ]] || { printf 'SKIP: fault supervisor fixtures require Linux /proc\n'; exit 77; }
test_real_termination
test_recovery_fences
if [[ -x /usr/local/bin/rentnerproxy-controller ]]; then
    test_restart_budget
    test_budget_boundary
fi
test_critical_child_failure
test_health
test_dependency_health
test_monitor_lifecycle
test_app_manager_restart
test_orphan_writer
