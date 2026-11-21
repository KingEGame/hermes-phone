#!/usr/bin/env bash
# Live node-channel check: the app's own NodeChannel against a REAL Mate node gateway on a test port
# (temp certificate, devices, config and bus DB — nothing under ~/.hermes or ~/mate-data). Needs the Mate repo:
#   MATE_REPO=/path/to/Mate  npm run live:node
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
MATE_REPO="${MATE_REPO:-/mnt/data/projects/Mate}"
if [ ! -f "$MATE_REPO/src/outputs/node_gateway.py" ]; then
  echo "node gateway not found under MATE_REPO=$MATE_REPO (needs MP-N2a merged): skipped" >&2
  exit 0
fi
export MATE_REPO
exec /usr/bin/python3 "$HERE/live-node.py"
