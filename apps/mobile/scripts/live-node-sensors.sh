#!/usr/bin/env bash
# Live check of the phone sensors channel: the app's own NodeChannel (sendSensors, picked_up) -> a REAL Mate node gateway.
#   MATE_REPO=/path/to/Mate  npm run live:node-sensors
# Needs the Mate repo with MATE-A4-GW merged (src/outputs/node_sensors.py: features.sensors, fact.sensor.node, picked_up).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
MATE_REPO="${MATE_REPO:-/mnt/data/projects/Mate}"
if [ ! -f "$MATE_REPO/src/outputs/node_sensors.py" ]; then
  echo "node sensors gateway not found under MATE_REPO=$MATE_REPO (needs MATE-A4-GW merged): skipped" >&2
  exit 0
fi
export MATE_REPO
exec /usr/bin/python3 "$HERE/live-node-sensors.py"
