#!/usr/bin/env bash
# Compiles the REAL microphone code (NodeAudioCore.kt + SileroOrt.kt) with scripts/jvm/NodeAudioHarness.kt and runs it
# on the JVM with the desktop ONNX Runtime. All arguments go to the harness:
#
#   bash scripts/kotlin-jvm-harness.sh probs  clip.raw  <model.onnx|rms>
#   bash scripts/kotlin-jvm-harness.sh frames clip.raw  <model.onnx|rms> [--t0 <ms>] [--realtime]
#
# `clip.raw` is 16 kHz mono s16le. Output is one line per probability / per node frame (JSON).
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/kotlin-jvm-lib.sh"
kjvm_setup
kjvm_ort

OUT="$CACHE/classes-harness"
if [ ! -f "$OUT/.built" ] || [ -n "$(find "$SRC_MAIN_DIR" "$HERE/jvm" -name '*.kt' -newer "$OUT/.built" 2>/dev/null)" ]; then
  kjvm_compile "$OUT" "$ORT_JAR" "$SRC_MAIN_DIR/NodeAudioCore.kt" "$SRC_MAIN_DIR/SileroOrt.kt" "$HERE/jvm/NodeAudioHarness.kt" >&2
  touch "$OUT/.built"
fi
exec java -cp "$OUT:$STDLIB:$ORT_JAR" expo.modules.hermesbackground.NodeAudioHarnessKt "$@"
