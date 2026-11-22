#!/usr/bin/env bash
# Compiles the REAL speaker code (NodeSpeakerCore.kt + NodeAudioCore.kt for the shared JSON helpers) with
# scripts/jvm/SpeakerHarness.kt and runs it on a JVM: `tts.*` frames on stdin, `tts.state` frames on stdout.
# Used by live-node-speaker.py. No Gradle, no Android SDK. See kotlin-jvm-lib.sh for where the Kotlin compiler comes from.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/kotlin-jvm-lib.sh"
kjvm_setup >&2
OUT="$CACHE/classes-speaker"
if [ ! -f "$OUT/.built" ] || [ -n "$(find "$SRC_MAIN_DIR" "$HERE/jvm" -name '*.kt' -newer "$OUT/.built" 2>/dev/null)" ]; then
  kjvm_compile "$OUT" "" "$SRC_MAIN_DIR/NodeAudioCore.kt" "$SRC_MAIN_DIR/NodeSpeakerCore.kt" "$HERE/jvm/SpeakerHarness.kt" >&2
  touch "$OUT/.built"
fi
exec java -cp "$OUT:$STDLIB" expo.modules.hermesbackground.SpeakerHarnessKt "$@"
