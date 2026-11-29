#!/usr/bin/env bash
# Install the locked platform and fixture dependencies and Chromium, then check remote rendering
# over the real frame transport. The fixture keeps its own package.json and lockfile.
set -euo pipefail

report=${1:?Expected an absolute report path}
fixture=web/src/tests/fixtures/remote-ui-browser

bun install --no-env-file --frozen-lockfile --ignore-scripts
(
    cd "$fixture"
    bun install --no-env-file --frozen-lockfile
    node node_modules/@playwright/test/cli.js install --only-shell chromium
    shell=$(find "$HOME/.cache/ms-playwright" -type f \( -name chrome-headless-shell -o -name headless_shell \) -print -quit)
    if [ -z "$shell" ] || ldd "$shell" | grep -q 'not found'; then
        node node_modules/@playwright/test/cli.js install-deps chromium
    fi
)
bun --no-env-file "$fixture/browser.mts" "$report"
