#!/bin/bash
# Test: a leftover, world-readable .env.new from an interrupted run must NOT leave the token readable.
# Runs set-token.sh in a temp folder with a fake `docker`, then checks the new .env is owner-only (0600).
# Usage: bash tests/set-token-perms.sh [path/to/set-token.sh]   (CI runs it in a bash container)
set -euo pipefail
SCRIPT=$(realpath "${1:-$(dirname "$0")/../set-token.sh}")
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
cp "$SCRIPT" "$T/set-token.sh"
mkdir "$T/bin"; printf '#!/bin/sh\nexit 0\n' > "$T/bin/docker"; chmod +x "$T/bin/docker"   # fake docker
umask 022
TOKEN=test-token-0123456789-abcdefghij   # fake test value, not a secret  guard:allow
echo "GATEWAY_KEY=example" > "$T/.env"
echo "leftover" > "$T/.env.new"; chmod 644 "$T/.env.new"          # leftover from an interrupted run
echo "$TOKEN" | PATH="$T/bin:$PATH" bash "$T/set-token.sh" >/dev/null
mode=$(stat -c %a "$T/.env")
grep -qx "CLAUDE_CODE_OAUTH_TOKEN=$TOKEN" "$T/.env" || { echo "FAIL: token not saved"; exit 1; }
grep -q '^GATEWAY_KEY=example$' "$T/.env" || { echo "FAIL: other settings lost"; exit 1; }
[ "$mode" = 600 ] || { echo "FAIL: .env mode is $mode, expected 600 (token readable by others)"; exit 1; }
echo "PASS: .env is 0600 with the token, other settings kept"
