#!/usr/bin/env bash
# Live offline-queue check: one real bridge server, the app's own client/socket and the app's queue
# code. Sends two messages while the PC address is dead, restarts the "app" from the queue store,
# then reconnects and asserts both arrive in order, once. No APK, no build.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SCRIPT="$HERE/live-queue.ts"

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
PORT=18116
DEAD_PORT=18199

# The "PC is off" address: refuse anything on it, so the client sees a real connection error.
if (exec 3<>/dev/tcp/127.0.0.1/$DEAD_PORT) 2>/dev/null; then
  echo "port $DEAD_PORT is in use — pick another LIVE_QUEUE_DEAD_URL"
  exec 3>&-
  exit 2
fi

"${RUN[@]}" "$ROOT/server/phone_bridge/e2e_server.py" "$PORT" >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -f "$LOG"' EXIT

for _ in $(seq 1 120); do
  grep -q '^PAIR' "$LOG" && break
  sleep 0.5
done
read -r _ PAIR_ID CODE < <(grep '^PAIR' "$LOG") || { echo "server did not start:"; cat "$LOG"; exit 2; }
echo "server: :$PORT (log: $LOG) · dead address: :$DEAD_PORT"

# Same local-only TLS exception as the other live checks: the client talks to 127.0.0.1 and the
# server's certificate is self-signed; the APK itself trusts the embedded bridge root CA.
export NODE_TLS_REJECT_UNAUTHORIZED=0
export LIVE_QUEUE_DEAD_URL="https://127.0.0.1:$DEAD_PORT"
cd "$ROOT/apps/mobile" || exit 2
node --import tsx "$SCRIPT" "https://127.0.0.1:$PORT" "$PAIR_ID" "$CODE"
RC=$?
exit $RC
