#!/usr/bin/env bash
# Release gate — everything that must be green before code leaves this PC.
# Run by .githooks/pre-push and by CI (GATE_CI=1). Manual: npm run gate
#
# Steps stop at the first red one; later steps are reported as skipped.
# Full output: .gate/last-run.log
set -uo pipefail

# Run from a git hook (pre-push), git exports GIT_DIR & co.; any test that runs `git init` in a
# temp dir would then write into the repository being pushed (it once set core.bare=true and
# committed onto the pushed branch). Tests get a clean git environment.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
      GIT_COMMON_DIR GIT_NAMESPACE GIT_PREFIX

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p .gate
LOG=".gate/last-run.log"
: >"$LOG"

if [ -t 1 ]; then G=$'\e[32m'; R=$'\e[31m'; D=$'\e[2m'; B=$'\e[1m'; N=$'\e[0m'; else G=; R=; D=; B=; N=; fi

# The theme watcher reads config.yaml with PyYAML. On this PC `python3` in agent shells can be a venv
# without it, so take the first interpreter that has it (stays `python3` where nothing does: the step
# then fails with the real ModuleNotFoundError instead of being skipped).
PY_YAML=python3
for cand in python3 /usr/bin/python3; do
  if "$cand" -c 'import yaml' >/dev/null 2>&1; then PY_YAML="$cand"; break; fi
done

STEPS=(
  # Mobile: tsc --noEmit + node:test suites (bridge client, mirror, format, markdown, lock policy).
  "test:mobile|npm test"
  # The node microphone's pure Kotlin (gate, chunker, 2 s queue, frame builders) as JUnit on a JVM. Skips (exit 0) on a
  # machine with no Kotlin compiler / JUnit; Gradle runs the same tests as testDebugUnitTest.
  "test:kotlin|KOTLIN_JVM_OPTIONAL=1 bash apps/mobile/scripts/kotlin-jvm-test.sh"
  "test:release-scripts|node --test scripts/release-scripts.test.mjs"
  # Server-side transcript mapping (state.db rows -> what the phone renders). stdlib only.
  "test:server-display|python3 server/phone_bridge/display_test.py"
  # Audio attachment -> 🎙 text + VoiceCorpus copy (fake STT, stand-in corpus; stdlib only).
  "test:server-voice|python3 server/phone_bridge/voice_test.py"
  "test:server-artifacts|python3 server/phone_bridge/artifacts_test.py"
  # Git view of a project folder: read-only status/diff (throwaway repos built with the real git).
  "test:server-git|python3 server/phone_bridge/gitview_test.py"
  "test:server-search|python3 server/phone_bridge/search_test.py"
  # Long-term memory screen: read-only search over the brain vault (fixture vaults only).
  "test:server-memory|python3 server/phone_bridge/memory_test.py"
  # MATE-L1: model files the phone downloads for its own LLM (fixture folders only).
  "test:server-localmodels|python3 server/phone_bridge/localmodels_test.py"
  # Memory graph: vault -> Supermemory-style documents/memories/relations (fixture vault only).
  "test:server-memgraph|python3 server/phone_bridge/memgraph_test.py"
  "test:server-approvals|python3 server/phone_bridge/approvals_test.py"
  # Cron view + CLI actions (fixture jobs.json, stub CLI — no real job is touched).
  "test:server-cronjobs|python3 server/phone_bridge/cronjobs_test.py"
  # Kanban boards: read-only projection of <hermes home>/kanban/boards/<slug>/kanban.db.
  "test:server-boards|python3 server/phone_bridge/boards_test.py"
  # Kanban writes (comment / move / create) via `hermes kanban`: fake CLI on PATH + a throw-away kanban home.
  "test:server-kanban-actions|python3 server/phone_bridge/kanban_actions_test.py"
  # PC theme sync over WS: config.yaml reader + change watcher (fixture config only).
  "test:server-theme|$PY_YAML server/phone_bridge/theme_sync_test.py"
  # Agent phone tools (MATE-A3): arguments, the hub on a fake socket, runtime file, registration (stdlib only).
  "test:server-phone-tools|python3 server/phone_bridge/phone_tools_test.py"
  # T16+: a release must embed the PC's real bridge root CA, never the placeholder.
  "tls:root-ca|! openssl x509 -in apps/mobile/bridge_root_ca.pem -noout -subject | grep -q PLACEHOLDER"
)
# Steps below need the Hermes checkout + its venv on this PC — never in CI.
if [ "${GATE_CI:-0}" != "1" ] && [ -d "$HOME/.hermes/hermes-agent" ]; then
  # Live client ↔ bridge E2E.
  STEPS+=("e2e:bridge|npm run e2e")
  # Agent phone tools through the REAL adapter: loopback endpoint + secret, a fake phone on a WebSocket (temp HERMES_HOME).
  STEPS+=("test:server-phone-tools-adapter|bash scripts/run-on-hermes.sh server/phone_bridge/phone_tools_adapter_test.py")
  # VOICE-T1 adapter acceptance: multipart audio/wav + fake STT -> TEXT with the transcript reaches the gateway;
  # STT down -> stub, message still delivered. Needs aiohttp + `gateway`, so it runs on Hermes' interpreter
  # ($HERMES_PY or `hermes --print-runtime-command`, see scripts/run-on-hermes.sh). Copies state.db to a temp dir.
  STEPS+=("test:server-voice-adapter|bash scripts/run-on-hermes.sh server/phone_bridge/voice_adapter_test.py")
  # Session-store compatibility (Hermes 1.0 storage interface vs SessionDB): cwd writer + resume resolver.
  STEPS+=("test:server-session-store|bash scripts/run-on-hermes.sh server/phone_bridge/session_store_compat_test.py")
  # Admin revoke: cli.py against a temp devices.json, a live DeviceStore that picks the change up, and the REAL adapter
  # closing the revoked phone's WebSocket and answering 401 (temp HERMES_HOME; never the operator's devices.json).
  STEPS+=("test:server-revoke|bash scripts/run-on-hermes.sh server/phone_bridge/revoke_test.py")
fi

echo "${D}release gate · $(git rev-parse --short HEAD 2>/dev/null || echo '?') · log: $LOG${N}"
failed=""
passed_tests=0
start=$(date +%s)
for entry in "${STEPS[@]}"; do
  name="${entry%%|*}"
  cmd="${entry#*|}"
  if [ -n "$failed" ]; then
    echo "${D}– $name skipped${N}"
    continue
  fi
  printf '%s\n' "===== $name: $cmd" >>"$LOG"
  t0=$(date +%s)
  out_file="$(mktemp)"
  if bash -c "$cmd" >"$out_file" 2>&1; then
    cat "$out_file" >>"$LOG"
    # vitest "Tests  N passed" and node:test "# pass N"
    n=$(grep -Eo 'Tests +[0-9]+ passed|^# pass [0-9]+|ℹ pass [0-9]+' "$out_file" | grep -Eo '[0-9]+' | awk '{s+=$1} END {print s+0}')
    passed_tests=$((passed_tests + n))
    echo "${G}✓${N} $name ${D}$(( $(date +%s) - t0 ))s${N}"
  else
    cat "$out_file" >>"$LOG"
    failed="$name"
    echo "${R}✗ $name${N}"
    echo "${D}---- last lines ----${N}"
    tail -n 25 "$out_file"
  fi
  rm -f "$out_file"
done

if [ -n "$failed" ]; then
  # A red run must never leave a count a release could pick up.
  rm -f .gate/tests-passed
  echo
  echo "${R}${B}Gate RED at $failed.${N} Nothing should ship. Full log: $LOG"
  echo "${D}Rerun: npm run gate${N}"
  exit 1
fi
echo "$passed_tests" >.gate/tests-passed
echo "${G}${B}Gate GREEN${N} · $passed_tests tests · $(( $(date +%s) - start ))s"
