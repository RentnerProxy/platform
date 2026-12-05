#!/usr/bin/env bash
set -euo pipefail

stop_postgres() {
    local status=$?
    if gosu postgres "$postgres/pg_ctl" --pgdata="$database" status >/dev/null 2>&1; then
        if ((status != 0)); then
            cat "$database/server.log" >&2
        fi
        gosu postgres "$postgres/pg_ctl" --pgdata="$database" --mode=fast --wait --timeout=15 stop >/dev/null || status=1
    fi
    exit "$status"
}

if [[ ${1:-} == --container || ${1:-} == --gates || ${1:-} == --migrations || ${1:-} == --grants ||
    ${1:-} == --restore || ${1:-} == --authority ]]; then
    postgres=/usr/lib/postgresql/18/bin
    database=/tmp/greeting-postgres
    install -d -m 0700 -o postgres -g postgres "$database" /var/run/postgresql
    install -d -m 0711 /run/rentnerproxy
    install -d -m 0755 /run/rentnerproxy/management
    install -d -m 0755 -o postgres -g postgres /run/rentnerproxy/app-db
    gosu postgres "$postgres/initdb" --pgdata="$database" --auth-local=peer \
        --auth-host=scram-sha-256 --encoding=UTF8 --no-locale >/dev/null

    trap 'stop_postgres' EXIT
    gosu postgres "$postgres/pg_ctl" --pgdata="$database" --log="$database/server.log" --wait --timeout=15 \
        --options='-c listen_addresses= -c unix_socket_directories=/var/run/postgresql,/run/rentnerproxy/app-db -c hba_file=/fixture/pg_hba.conf -c ident_file=/fixture/pg_ident.conf' start >/dev/null

    psql=(gosu postgres "$postgres/psql" --no-psqlrc --no-password --host=/var/run/postgresql --set=ON_ERROR_STOP=1)
    "${psql[@]}" --username=postgres --dbname=postgres \
        --command='CREATE ROLE rentnerproxy LOGIN' \
        --command='CREATE DATABASE rentnerproxy OWNER rentnerproxy' >/dev/null
    migrations=()
    for migration in /fixture/drizzle/*.sql; do
        migrations+=(--file="$migration")
    done
    "${psql[@]}" --username=rentnerproxy --dbname=rentnerproxy --single-transaction \
        --command='CREATE SCHEMA rentnerproxy' "${migrations[@]}" >/dev/null
    "${psql[@]}" --username=postgres --dbname=rentnerproxy --single-transaction \
        --file=/fixture/ui-authority.sql >/dev/null

    if [[ $1 == --container ]]; then
        /app-tests --ignored --exact app_manager::tests::lifecycle::published_greeting::privileged_published_greeting_lifecycle --nocapture
        test -s "$RP_GREETING_LIFECYCLE_REPORT"
    elif [[ $1 == --gates ]]; then
        /app-tests --ignored --exact app_manager::tests::lifecycle::published_greeting::distribution_gates::privileged_published_greeting_distribution_gates --nocapture
        test -s "$RP_GREETING_GATES_REPORT"
    elif [[ $1 == --migrations ]]; then
        /app-tests --ignored --exact app_manager::tests::lifecycle::published_greeting::data_migrations::privileged_published_greeting_data_migrations --nocapture
        test -s "$RP_GREETING_MIGRATIONS_REPORT"
    elif [[ $1 == --grants ]]; then
        /app-tests --ignored --exact app_manager::tests::lifecycle::published_greeting::grants::privileged_published_greeting_grants --nocapture
        test -s "$RP_GREETING_GRANTS_REPORT"
    elif [[ $1 == --authority ]]; then
        authority_test=app_manager::ui::authority::tests::privileged_postgres_ui_authority_tracks_committed_policy
        /app-tests --ignored --exact "$authority_test" --list | grep -Fx "$authority_test: test" >/dev/null
        RENTNERPROXY_TEST_UI_AUTHORITY_DB=isolated \
            /app-tests --ignored --exact "$authority_test" --nocapture
    else
        /app-tests --ignored --exact app_manager::tests::lifecycle::published_greeting::portable_backup::privileged_restore_published_greeting --nocapture
        test -s "$RP_GREETING_RECOVERY_REPORT"
    fi
    exit
fi

output=${1:?Expected an evidence output directory}
fixture_script=$(realpath "${BASH_SOURCE[0]}")
distribution_network=$(realpath "$(dirname "$fixture_script")/app-distribution-network.sh")
coverage_mount=()
controller=
case $# in
    1) ;;
    4)
        # The coverage job already built both instrumented executables.
        app_tests=$(realpath "$2")
        controller=$(realpath "$3")
        profiles=$(realpath "$4")
        # Child controllers with a cleared environment use the working directory for profiles.
        coverage_mount=(
            --mount "type=bind,source=$profiles,target=/profiles"
            --workdir /profiles
            --env 'LLVM_PROFILE_FILE=/profiles/greeting-%p-%m.profraw'
        )
        ;;
    *) printf 'Expected an output directory and optionally two binaries and a profile directory\n' >&2; exit 1 ;;
esac
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64) native=amd64 ;;
    Linux/aarch64) native=arm64 ;;
    *) printf 'Expected native Linux AMD64 or ARM64\n' >&2; exit 1 ;;
esac
test "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" = "linux/$native"

if [[ ${GREETING_APPLIANCE_IMAGE_ID+x} ]]; then
    appliance=$GREETING_APPLIANCE_IMAGE_ID
    [[ $appliance =~ ^sha256:[a-f0-9]{64}$ ]]
    test "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$appliance")" = "$appliance linux/$native"
else
    # Coverage runs bind prebuilt test executables to the historical fixture image.
    appliance=ghcr.io/rentnerproxy/platform@sha256:fe320f29302a2253296b986962de9d3d84fd6f0abb788a414cc325ca424c74e3
fi

mkdir -p "$output"
output=$(realpath "$output")
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
rm -f -- "$output/greeting-lifecycle.json" "$output/greeting-gates.json" "$output/greeting-migrations.json" \
    "$output/greeting-grants.json" "$output/greeting-recovery.json"
mkdir -m 0700 "$work/portable"

download() {
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --connect-timeout 10 --max-time 90 --retry 2 --retry-max-time 100 \
        --max-filesize "$1" --output "$2" "$3"
}

snapshot() {
    local version=$1 commit=$2 revision=$3 target=$4
    local source="https://raw.githubusercontent.com/RentnerProxy/app-catalog/$commit"
    local destination="$work/v$version" path
    mkdir -p "$destination/metadata" "$destination/targets"
    for path in \
        metadata/1.root.json \
        metadata/timestamp.json \
        "metadata/$revision.snapshot.json" \
        "metadata/$revision.targets.json" \
        "targets/$target.catalog.json"; do
        download 1048576 "$destination/$path" "$source/$path"
    done

    local archive="rentnerproxy.greeting-$version-linux-$native.tar.zst"
    download 55000000 "$work/$archive" \
        "https://github.com/RentnerProxy/app-catalog/releases/download/rentnerproxy.greeting-v$version/$archive"
}

# Use immutable release bytes and exact catalog revisions even after a new app version ships.
snapshot 1.0.0 44557b84bce0a63cb71aadc636f8a9c18efeea22 2 889c8db9e97f1e240ae4488f3b34dd6efb086c3425d6f949a6056a0c06231585
snapshot 1.0.1 37bcec3118a244ff024e9d6f5d92806aeaa2fa0c 3 9872367ede865ddd204520a2880b506644d6ad22461d70c439de2bfc965797be

controller_mount=()
if [[ $# == 1 ]]; then
    artifacts=$(cargo test --locked --manifest-path core/Cargo.toml --lib --no-run --message-format=json-render-diagnostics)
    app_tests=$(jq -er 'select(.reason == "compiler-artifact" and .target.kind == ["lib"] and .profile.test) | .executable // empty' <<< "$artifacts")
    if [[ ! ${GREETING_APPLIANCE_IMAGE_ID+x} ]]; then
        artifacts=$(cargo build --locked --manifest-path core/Cargo.toml --bin rentnerproxy-controller --message-format=json-render-diagnostics)
        controller=$(jq -er 'select(.reason == "compiler-artifact" and .target.name == "rentnerproxy-controller" and .target.kind == ["bin"]) | .executable // empty' <<< "$artifacts")
    fi
fi
[[ -x $app_tests ]]
if [[ -n $controller ]]; then
    [[ -x $controller ]]
    controller_mount=(--mount "type=bind,source=$controller,target=/controller,readonly")
    controller_path=/controller
else
    controller_path=/usr/local/bin/rentnerproxy-controller
fi

run_fixture() {
    local mode=$1 state=1024m
    local -a network_options=() command=(/bin/bash /fixture/run.sh "$mode")
    shift
    # Repackaged releases keep their archives and staged packages in the store.
    if [[ $mode == --migrations || $mode == --grants ]]; then
        state=3072m
    fi
    # The offline restore requires neither aliases nor network setup capabilities.
    if [[ $mode != --restore ]]; then
        network_options=(
            --add-host github.com:93.184.216.35 --add-host raw.githubusercontent.com:93.184.216.34
            --cap-add NET_ADMIN --cap-add SETPCAP
            --mount "type=bind,source=$distribution_network,target=/fixture/network.sh,readonly"
        )
        command=(/bin/bash /fixture/network.sh "${command[@]}")
    fi
    # Signed metadata and release assets use separate aliases assigned to loopback.
    # Marketplace and GitHub API names point at a stand-in that only counts connections.
    docker run --rm --init --no-healthcheck --network none --read-only --user 0:0 \
        --add-host market.rentner.dev:127.0.0.3 --add-host api.github.com:127.0.0.3 \
        --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add KILL \
        --cap-add SETGID --cap-add SETUID --security-opt no-new-privileges \
        "${network_options[@]}" \
        --tmpfs '/run:rw,exec,mode=0755,size=128m' \
        --tmpfs '/tmp:rw,exec,mode=01777,size=1024m' \
        --tmpfs "/var/lib/rentnerproxy:rw,exec,mode=0711,size=$state" \
        --mount "type=bind,source=$app_tests,target=/app-tests,readonly" \
        "${controller_mount[@]}" \
        --mount "type=bind,source=$PWD/web/drizzle,target=/fixture/drizzle,readonly" \
        --mount "type=bind,source=$PWD/docker/production/apps/ui-authority.sql,target=/fixture/ui-authority.sql,readonly" \
        --mount "type=bind,source=$fixture_script,target=/fixture/run.sh,readonly" \
        --mount "type=bind,source=$PWD/docker/production/apps/pg_hba.conf,target=/fixture/pg_hba.conf,readonly" \
        --mount "type=bind,source=$PWD/docker/production/apps/pg_ident.conf,target=/fixture/pg_ident.conf,readonly" \
        --mount "type=bind,source=$output,target=/evidence" \
        --env "RENTNERPROXY_TEST_CONTROLLER=$controller_path" \
        "${coverage_mount[@]}" \
        "$@" \
        --entrypoint "${command[0]}" \
        "$appliance" \
        "${command[@]:1}"
}

# The authority reads PostgreSQL through the production peer role and privileges.
run_fixture --authority

# The source catalog is served over loopback TLS to the regular manager and sandbox.
run_fixture --container \
    --cap-add NET_BIND_SERVICE \
    --mount "type=bind,source=$work,target=/greeting,readonly" \
    --mount "type=bind,source=$work/portable,target=/portable" \
    --env RP_GREETING_FIXTURE=/greeting \
    --env RP_GREETING_CAPTURE_DIRECTORY=/portable \
    --env RP_GREETING_LIFECYCLE_REPORT=/evidence/greeting-lifecycle.json

# A second fresh appliance state checks distribution outages, expired trust metadata,
# capability escalation and generation-bound calls against the same releases.
run_fixture --gates \
    --cap-add NET_BIND_SERVICE \
    --mount "type=bind,source=$work,target=/greeting,readonly" \
    --env RP_GREETING_FIXTURE=/greeting \
    --env RP_GREETING_GATES_REPORT=/evidence/greeting-gates.json

# Another fresh appliance state migrates app data through repackaged signed releases, refuses
# a rollback the migrated data no longer supports and recovers a committed migration.
run_fixture --migrations \
    --cap-add NET_BIND_SERVICE \
    --mount "type=bind,source=$work,target=/greeting,readonly" \
    --env RP_GREETING_FIXTURE=/greeting \
    --env RP_GREETING_MIGRATIONS_REPORT=/evidence/greeting-migrations.json

# Another fresh appliance state installs repackaged signed releases with capabilities only after
# the Owner approves them, carries and revokes grants, and keeps them through rollback, restart
# and reinstall. Coverage runs skip it to stay within the Rust job's time budget; the native
# reference job runs it on both architectures, and the signed lifecycle covers the same paths.
if [[ $# == 1 ]]; then
    run_fixture --grants \
        --cap-add NET_BIND_SERVICE \
        --mount "type=bind,source=$work,target=/greeting,readonly" \
        --env RP_GREETING_FIXTURE=/greeting \
        --env RP_GREETING_GRANTS_REPORT=/evidence/greeting-grants.json
fi

# A fresh volume and PostgreSQL cluster have only the backup and an independent public pin.
run_fixture --restore \
    --mount "type=bind,source=$work/portable,target=/portable,readonly" \
    --env RP_GREETING_RESTORE_DIRECTORY=/portable \
    --env RP_GREETING_RECOVERY_REPORT=/evidence/greeting-recovery.json
