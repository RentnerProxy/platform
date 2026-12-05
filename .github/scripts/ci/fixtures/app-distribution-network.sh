#!/usr/bin/env bash
set -euo pipefail

/app-tests --ignored --exact app_manager::tests::lifecycle::fixture_network::privileged_prepare_distribution_network
exec setpriv --bounding-set=-net_admin,-setpcap -- "$@"
