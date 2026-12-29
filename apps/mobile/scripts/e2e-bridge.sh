#!/usr/bin/env bash
# Live E2E: start the bridge (real SessionStore, DB copy) and drive it with the app's own client code.
set -u
# Interpreter with the gateway deps: $HERMES_PY, else Hermes' own runtime (`hermes --print-runtime-command`,
# with its entry module swapped for our script), else python3.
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
# Port: $PORT if set, else a free one asked from the kernel (a fixed default clashes with whatever
# already listens on this PC, e.g. a long-running ssh tunnel on 18096-18102). A PORT that is already
# taken fails here with a clear message instead of a bind error buried in the server log.
if [ -z "${PORT:-}" ]; then
  PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])') \
    || { echo "could not pick a free port (set PORT=...)"; exit 2; }
elif python3 -c 'import socket, sys; s = socket.socket(); sys.exit(0 if s.connect_ex(("127.0.0.1", int(sys.argv[1]))) else 1)' "$PORT"; then
  echo "PORT=$PORT is already in use on 127.0.0.1 — unset PORT to pick a free one"; exit 2
fi
LOG=$(mktemp)
"${RUN[@]}" "$(cd "$(dirname "$0")/../../.." && pwd)/server/phone_bridge/e2e_server.py" "$PORT" >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -f "$LOG"' EXIT
# The server seeds a throwaway state.db from a slice of the real one, then prints CACHE last. Allow
# E2E_START_TIMEOUT seconds (default 180), but stop at once if the server dies instead of waiting it out.
WAIT=${E2E_START_TIMEOUT:-180}
for _ in $(seq 1 $((WAIT * 2))); do
  grep -q '^CACHE' "$LOG" && break
  kill -0 $SRV 2>/dev/null || break
  sleep 0.5
done
grep -q '^CACHE' "$LOG" || { echo "server did not start within ${WAIT}s (port $PORT):"; cat "$LOG"; exit 2; }
read -r _ PAIR_ID CODE < <(grep '^PAIR' "$LOG") || { echo "server printed no PAIR line:"; cat "$LOG"; exit 2; }
# The server's throwaway cache root: the E2E client points its fixture paths at it, so a gate/e2e run
# leaves its voice copies in the throwaway dir instead of the operator's real ~/.hermes/cache.
CACHE_DIR=$(sed -n 's/^CACHE //p' "$LOG")
# Proof sources for the project-context checks: the copied state.db and the bridge's chat → project map.
DB_PATH=$(sed -n 's/^DB //p' "$LOG")
PROJECTS_PATH=$(sed -n 's/^PROJECTS //p' "$LOG")
# T16: the bridge listens on TLS with a self-signed cert; e2e is loopback-only, so skip
# certificate verification for the node client (fetch + WebSocket both honor this).
export NODE_TLS_REJECT_UNAUTHORIZED=0
cd "$(dirname "$0")/.." && node --import tsx scripts/e2e-bridge.ts "https://127.0.0.1:$PORT" "$PAIR_ID" "$CODE" "${CACHE_DIR:-}" "${DB_PATH:-}" "${PROJECTS_PATH:-}"
