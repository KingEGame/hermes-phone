#!/usr/bin/env bash
# Live memory check: one real bridge server over THIS PC's brain vault, the app's own client code,
# a real device pairing. Asserts «что Hermes знает про X» comes back as cards (date, project,
# marked snippet) and that the route refuses an unpaired caller. No APK, no build.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SCRIPT="$HERE/live-memory.ts"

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

LOG="$(mktemp)"
PORT=18118

"${RUN[@]}" "$ROOT/server/phone_bridge/e2e_server.py" "$PORT" >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -f "$LOG"' EXIT

for _ in $(seq 1 120); do
  grep -q '^PAIR' "$LOG" && break
  sleep 0.5
done
read -r _ PAIR_ID CODE < <(grep '^PAIR' "$LOG") || { echo "server did not start:"; cat "$LOG"; exit 2; }
echo "server: :$PORT (log: $LOG, real vault)"

# T16 made the bridge TLS-only with a self-signed leaf cert, and this check talks to 127.0.0.1 only
# (no network hop, no untrusted peer) — the same exception the other live scripts make for the Node
# client. The APK itself trusts the embedded root CA.
export NODE_TLS_REJECT_UNAUTHORIZED=0
cd "$ROOT/apps/mobile" || exit 2
node --import tsx "$SCRIPT" "https://127.0.0.1:$PORT" "$PAIR_ID" "$CODE"
RC=$?
exit $RC
