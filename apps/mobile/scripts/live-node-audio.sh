#!/usr/bin/env bash
# Live check of the phone's microphone pipeline (real Kotlin gate -> real Mate node gateway + a fake mate-voice-vad link).
#   MATE_REPO=/path/to/Mate  npm run live:node-audio
# Needs the Mate repo with MP-N11 merged (protocol 1.1) and a JVM + Kotlin compiler (see scripts/kotlin-jvm-lib.sh).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
MATE_REPO="${MATE_REPO:-/mnt/data/projects/Mate}"
if [ ! -f "$MATE_REPO/src/outputs/node_audio.py" ]; then
  echo "node audio gateway not found under MATE_REPO=$MATE_REPO (needs MP-N11 merged): skipped" >&2
  exit 0
fi
export MATE_REPO
exec /usr/bin/python3 "$HERE/live-node-audio.py"
