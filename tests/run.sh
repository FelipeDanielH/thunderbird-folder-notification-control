#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source_dir=$(mktemp -d)
trap 'rm -rf -- "$source_dir"' EXIT
python3 - "${TB_OMNI:-/snap/thunderbird/current/usr/lib/thunderbird/omni.ja}" "$source_dir" <<'PY'
import pathlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    for name in ("MailNotificationService.sys.mjs", "MailNotificationManager.sys.mjs"):
        pathlib.Path(sys.argv[2], name).write_bytes(archive.read(f"modules/{name}"))
PY
TB_SERVICE_SOURCE="$source_dir/MailNotificationService.sys.mjs" \
TB_MANAGER_SOURCE="$source_dir/MailNotificationManager.sys.mjs" \
node --test --test-isolation=none tests/native-service.test.cjs tests/build.test.cjs
