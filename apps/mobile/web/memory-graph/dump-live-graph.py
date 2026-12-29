#!/usr/bin/env python3
"""Dump the live memory graph (GET /v1/memory/graph?archived=0, without the HTTP) to a json file.

  <gateway venv python> web/memory-graph/dump-live-graph.py /tmp/graph.json

Read-only: memgraph.graph() reads the vault files and writes nothing. The output is the owner's real data -
never commit it. Feed it to shot-live.mjs.
"""
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "server"))
from phone_bridge import memgraph  # noqa: E402

if len(sys.argv) != 2:
    sys.exit(__doc__)
brain = os.environ.get("BRAIN_HOME")
root = os.path.join(brain, "vault") if brain else os.path.expanduser("~/.local/share/brain/vault")
t0 = time.time()
data = memgraph.graph(root, **memgraph.parse_graph_params({"archived": "0"}))
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(data, f, separators=(",", ":"))
docs = data["documents"]
print(
    f"docs {len(docs)} facts {sum(len(d['memories']) for d in docs)} truncated {data.get('truncated')} "
    f"in {time.time() - t0:.2f}s -> {sys.argv[1]}"
)
