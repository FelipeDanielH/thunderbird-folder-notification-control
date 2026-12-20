#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
output=${1:-$(mktemp -d)}
mkdir -p "$output"
output=$(realpath "$output")
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
mkdir "$profile/extensions"
cp tests/integration/profile-prefs.js "$profile/user.js"
python3 build.py --config config/example-work.json --output "$profile/extensions/folder-notification-control@local.invalid.xpi"
python3 - "$profile" <<'PY'
import json, pathlib, sys, zipfile
profile = pathlib.Path(sys.argv[1])
manifest = {
    'manifest_version': 2, 'name': 'Badge integration fixture', 'version': '1.0',
    'browser_specific_settings': {'gecko': {'id': 'badge-probe@local.invalid'}},
    'experiment_apis': {'badgeProbe': {'schema': 'schema.json', 'parent': {
        'script': 'api.js', 'events': ['startup']}}},
}
with zipfile.ZipFile(profile / 'extensions/badge-probe@local.invalid.xpi', 'w') as archive:
    archive.writestr('manifest.json', json.dumps(manifest))
    archive.writestr('schema.json', '[{"namespace":"badgeProbe"}]')
    archive.write('tests/integration/driver.js', 'api.js')
PY

binary=${TB_BINARY:-/snap/thunderbird/current/usr/lib/thunderbird/thunderbird}
for phase in first restart; do
    dbus-run-session -- bash -euc '
        /usr/bin/python3 "$1/tests/integration/receiver.py" > "$2/$4-dbus.jsonl" &
        receiver=$!
        trap '\''kill "$receiver" 2>/dev/null || true'\'' EXIT
        for i in $(seq 1 50); do
            if grep -q READY "$2/$4-dbus.jsonl"; then break; fi
            sleep .1
        done
        grep -q READY "$2/$4-dbus.jsonl"
        MOZ_HEADLESS=1 MOZ_CRASHREPORTER_DISABLE=1 \
        SNAP_APP_DESKTOP_FILE=/var/lib/snapd/desktop/applications/thunderbird_thunderbird.desktop \
        timeout 35s "$5" --headless --no-remote --profile "$3" --offline > "$2/$4-app.log" 2>&1
    ' _ "$root" "$output" "$profile" "$phase" "$binary"
    grep '^BADGE-TEST ' "$output/$phase-app.log" | sed 's/^BADGE-TEST //' > "$output/$phase-checks.jsonl"
    grep -q '"result":"PASS"' "$output/$phase-checks.jsonl"
    if grep -q '"result":"FAIL"' "$output/$phase-checks.jsonl"; then exit 1; fi
done
python3 tests/integration/verify.py "$output"
printf 'Evidence: %s\n' "$output"
