#!/usr/bin/env bash
# Live check of the phone presence pipeline: the app's own NodeChannel + NodePresenceController (scripted camera) -> a REAL Mate node gateway.
#   MATE_REPO=/path/to/Mate  npm run live:node-presence
# Needs the Mate repo with MP-N11 and MP-N14 merged (protocol 1.1, presence on the PC).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
MATE_REPO="${MATE_REPO:-/mnt/data/projects/Mate}"
if [ ! -f "$MATE_REPO/src/outputs/node_audio.py" ] || [ ! -f "$MATE_REPO/src/core/camera_view.py" ]; then
  echo "node presence gateway not found under MATE_REPO=$MATE_REPO (needs MP-N11 and MP-N14 merged): skipped" >&2
  exit 0
fi
export MATE_REPO
exec /usr/bin/python3 "$HERE/live-node-presence.py"
