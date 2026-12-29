#!/usr/bin/env bash
# Live git check: one real bridge server over THIS PC's real projects, the app's own client code,
# a real device pairing. Asserts an uncommitted edit inside a project folder shows up on the phone
# (git status row + its unified diff), that a path outside the folder is refused, and that the
# whole-folder diff stays under 200 KB. No APK, no build, nothing staged or committed.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SCRIPT="$HERE/live-git.ts"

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
PORT=18119

# The E2E server runs on a scratch HERMES_HOME (a COPY of state.db), so its own projects.db is empty.
# Feed it THIS PC's real project list from the gateway's projects.db so the check sees real folders.
FIXTURE="$(mktemp)"
python3 - "$FIXTURE" <<'PY'
import json, os, sqlite3, sys
db = os.path.expanduser("~/.hermes/projects.db")
items = []
if os.path.exists(db):
    conn = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
    try:
        for slug, name, path, archived in conn.execute(
                "select slug, name, primary_path, archived from projects"):
            if archived:
                continue
            folders = [r[0] for r in conn.execute(
                "select path from project_folders where project_id ="
                " (select id from projects where slug = ?) order by is_primary desc", (slug,))]
            items.append({"slug": slug, "name": name, "icon": None, "color": None,
                          "description": None, "path": path,
                          "folders": folders or ([path] if path else [])})
    finally:
        conn.close()
json.dump(items, open(sys.argv[1], "w"))
print(f"projects: {len(items)} real folders from ~/.hermes/projects.db")
PY
export PHONE_BRIDGE_PROJECTS_FIXTURE="$FIXTURE"

"${RUN[@]}" "$ROOT/server/phone_bridge/e2e_server.py" "$PORT" >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -f "$LOG" "$FIXTURE"' EXIT

for _ in $(seq 1 120); do
  grep -q '^PAIR' "$LOG" && break
  sleep 0.5
done
read -r _ PAIR_ID CODE < <(grep '^PAIR' "$LOG") || { echo "server did not start:"; cat "$LOG"; exit 2; }
echo "server: :$PORT (log: $LOG, real projects)"

# T16 made the bridge TLS-only with a self-signed leaf cert, and this check talks to 127.0.0.1 only
# (no network hop, no untrusted peer) — the same exception the other live scripts make for the Node
# client. The APK itself trusts the embedded root CA.
export NODE_TLS_REJECT_UNAUTHORIZED=0
cd "$ROOT/apps/mobile" || exit 2
node --import tsx "$SCRIPT" "https://127.0.0.1:$PORT" "$PAIR_ID" "$CODE"
RC=$?
exit $RC
