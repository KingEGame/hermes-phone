#!/usr/bin/env bash
# Live multi-hub check: two bridge servers (two HERMES_HOMEs → two hubIds), paired and switched
# with the app's own pairing store + client. No APK, no build.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SCRIPT="$HERE/live-multi-hub.ts"
KV="$(mktemp -u /tmp/hermes-hubs-XXXXXX.json)"

RUN=()
if [ -n "${HERMES_PY:-}" ]; then
  RUN=("$HERMES_PY")
elif command -v hermes >/dev/null 2>&1; then
  mapfile -t RUN < <(hermes --print-runtime-command 2>/dev/null | python3 -c '
import json, sys
cmd = json.load(sys.stdin)
cmd[-1] = cmd[-1].replace("runpy.run_module(\x27hermes_cli.main\x27, run_name=\x27__main__\x27, alter_sys=True)",
                          "sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name=\x27__main__\x27)")
print("\n".join(cmd))' 2>/dev/null)
fi
[ ${#RUN[@]} -gt 0 ] || RUN=(python3)

LOGA=$(mktemp)
LOGB=$(mktemp)
PORTA=18110
PORTB=18111

"${RUN[@]}" "$ROOT/server/phone_bridge/e2e_server.py" "$PORTA" >"$LOGA" 2>&1 &
SRVA=$!
"${RUN[@]}" "$ROOT/server/phone_bridge/e2e_server.py" "$PORTB" >"$LOGB" 2>&1 &
SRVB=$!
trap 'kill $SRVA $SRVB 2>/dev/null; rm -f "$LOGA" "$LOGB"' EXIT

for _ in $(seq 1 120); do
  grep -q '^PAIR' "$LOGA" && grep -q '^PAIR' "$LOGB" && break
  sleep 0.5
done
read -r _ PAIR_A CODE_A < <(grep '^PAIR' "$LOGA") || { echo "server A did not start:"; cat "$LOGA"; exit 2; }
read -r _ PAIR_B CODE_B < <(grep '^PAIR' "$LOGB") || { echo "server B did not start:"; cat "$LOGB"; exit 2; }
echo "servers: A=:$PORTA B=:$PORTB  (stores: $KV)"

# T16 bridge is TLS-only with a self-signed leaf; this check is loopback-only (127.0.0.1), exactly like
# apps/mobile/scripts/e2e-bridge.sh, so certificate verification is skipped for the node client only.
export NODE_TLS_REJECT_UNAUTHORIZED=0
cd "$ROOT/apps/mobile" || exit 2
node --import tsx "$SCRIPT" \
  "https://127.0.0.1:$PORTA" "$PAIR_A" "$CODE_A" \
  "https://127.0.0.1:$PORTB" "$PAIR_B" "$CODE_B" \
  "$KV"
RC=$?
echo "--- store contents ($KV) ---"
cat "$KV" 2>/dev/null
rm -f "$KV"
exit $RC
