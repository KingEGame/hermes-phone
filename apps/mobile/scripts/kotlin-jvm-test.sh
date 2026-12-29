#!/usr/bin/env bash
# Runs the pure-Kotlin JVM tests of the node microphone WITHOUT Gradle or an Android SDK:
#   modules/hermes-background/android/src/test/**/*Test.kt  (JUnit 4)  against NodeAudioCore.kt,
# the part of the microphone that has no Android in it (gate, chunker, queue, frames) and NodePresenceCore.kt (the PC posture geometry, the burst rules).
# Gradle runs the same tests as `testDebugUnitTest`; this script is for a PC where only a JDK and the Kotlin compiler
# jars of a Gradle distribution exist. Needs the network only for the first JUnit download.
#
#   bash scripts/kotlin-jvm-test.sh
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/kotlin-jvm-lib.sh"
# KOTLIN_JVM_OPTIONAL=1 (the release gate): a machine without a Kotlin compiler or JUnit skips instead of failing.
if ! kjvm_setup; then
  if [ "${KOTLIN_JVM_OPTIONAL:-0}" = "1" ]; then echo "kotlin tests skipped: no Kotlin compiler / JUnit available here"; exit 0; fi
  exit 2
fi

OUT="$CACHE/classes-test"
SRC_TEST="$(find "$MOD/src/test" -name '*.kt' | tr '\n' ' ')"
# shellcheck disable=SC2086
kjvm_compile "$OUT" "$JUNIT:$HAM" "$SRC_MAIN_DIR/NodeAudioCore.kt" "$SRC_MAIN_DIR/NodeSpeakerCore.kt" "$SRC_MAIN_DIR/NodePresenceCore.kt" "$SRC_MAIN_DIR/NodeSensorsCore.kt" "$SRC_MAIN_DIR/NodeUsageCore.kt" "$SRC_MAIN_DIR/OutboxResumeCore.kt" "$SRC_MAIN_DIR/TokenVaultCore.kt" $SRC_TEST

CLASSES="$(cd "$MOD/src/test/java" && find . -name '*Test.kt' | sed 's#^\./##; s#\.kt$##; s#/#.#g' | tr '\n' ' ')"
# The tests find the shared fixtures by walking up from the working directory: run from the module's android dir.
cd "$MOD"
# shellcheck disable=SC2086
java -cp "$OUT:$STDLIB:$JUNIT:$HAM" org.junit.runner.JUnitCore $CLASSES
