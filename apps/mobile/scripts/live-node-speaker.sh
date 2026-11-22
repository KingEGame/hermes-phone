#!/usr/bin/env bash
# Live check of the phone's speaker engine (real Kotlin queue/stop/duck -> simulated real-time speaker) against a real Mate node gateway.
#   MATE_REPO=/path/to/Mate  npm run live:node-speaker
# Needs the Mate repo with the speaker side merged (MP-N11, protocol 1.1) and a JVM + Kotlin compiler (see scripts/kotlin-jvm-lib.sh).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
MATE_REPO="${MATE_REPO:-/mnt/data/projects/Mate}"
if ! grep -q "cmd.node.speak" "$MATE_REPO/src/outputs/node_audio.py" 2>/dev/null; then
  echo "node speaker gateway not found under MATE_REPO=$MATE_REPO (needs MP-N11 merged): skipped" >&2
  exit 0
fi
export MATE_REPO
exec /usr/bin/python3 "$HERE/live-node-speaker.py"
