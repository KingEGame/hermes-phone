#!/usr/bin/env bash
# Shared by kotlin-jvm-test.sh and kotlin-jvm-harness.sh: find a Kotlin compiler (the jars of a Gradle distribution, no
# Gradle run, no Android SDK), cache JUnit and, on request, the desktop ONNX Runtime jar.
#   KOTLIN_COMPILER_DIR  a directory with kotlin-compiler-embeddable-*.jar and its siblings (optional)
#   KOTLIN_JVM_CACHE     where compiled classes and downloaded jars go (default $TMPDIR/hermes-kotlin-jvm)
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOD="$HERE/../modules/hermes-background/android"
SRC_MAIN_DIR="$MOD/src/main/java/expo/modules/hermesbackground"
CACHE="${KOTLIN_JVM_CACHE:-${TMPDIR:-/tmp}/hermes-kotlin-jvm}"
mkdir -p "$CACHE"

kjvm_setup() {
  local lib jar extra
  if [ -n "${KOTLIN_COMPILER_DIR:-}" ]; then
    lib="$KOTLIN_COMPILER_DIR"
  else
    jar="$(ls -1 "$HOME"/.gradle/wrapper/dists/*/*/gradle-*/lib/kotlin-compiler-embeddable-*.jar 2>/dev/null | sort -V | tail -1 || true)"
    lib="${jar:+$(dirname "$jar")}"
  fi
  if [ -z "${lib:-}" ] || ! ls "$lib"/kotlin-compiler-embeddable-*.jar >/dev/null 2>&1; then
    echo "no kotlin-compiler-embeddable jar found (set KOTLIN_COMPILER_DIR)" >&2
    return 2
  fi
  CP_COMPILER="$(ls "$lib"/kotlin-compiler-embeddable-*.jar "$lib"/kotlin-stdlib-*.jar "$lib"/kotlin-script-runtime-*.jar \
    "$lib"/kotlin-reflect-*.jar "$lib"/kotlin-daemon-embeddable-*.jar | tr '\n' ':')"
  for extra in "$(find "$HOME/.gradle/caches/modules-2" -name 'trove4j-*.jar' 2>/dev/null | head -1)" \
               "$(find "$HOME/.gradle/caches/modules-2" -name 'annotations-13*.jar' 2>/dev/null | head -1)" \
               "$(find "$HOME/.gradle/caches/modules-2" -name 'kotlinx-coroutines-core-jvm-*.jar' 2>/dev/null | head -1)"; do
    [ -n "$extra" ] && CP_COMPILER="$CP_COMPILER$extra:"
  done
  STDLIB="$(ls "$lib"/kotlin-stdlib-*.jar | head -1)"
  JUNIT="$CACHE/junit-4.13.2.jar"
  HAM="$CACHE/hamcrest-core-1.3.jar"
  if [ ! -s "$JUNIT" ]; then curl -fsS -m 60 -o "$JUNIT" https://repo1.maven.org/maven2/junit/junit/4.13.2/junit-4.13.2.jar || { rm -f "$JUNIT"; echo "cannot download JUnit" >&2; return 3; }; fi
  if [ ! -s "$HAM" ]; then curl -fsS -m 60 -o "$HAM" https://repo1.maven.org/maven2/org/hamcrest/hamcrest-core/1.3/hamcrest-core-1.3.jar || { rm -f "$HAM"; echo "cannot download hamcrest" >&2; return 3; }; fi
}

# The desktop ONNX Runtime has the same `ai.onnxruntime` API as the Android AAR (and the Linux natives inside).
ORT_VERSION="${ORT_VERSION:-1.22.0}"
kjvm_ort() {
  ORT_JAR="$CACHE/onnxruntime-$ORT_VERSION.jar"
  if [ ! -s "$ORT_JAR" ]; then
    curl -fsS -m 300 -o "$ORT_JAR" "https://repo1.maven.org/maven2/com/microsoft/onnxruntime/onnxruntime/$ORT_VERSION/onnxruntime-$ORT_VERSION.jar"
  fi
}

# kjvm_compile <out dir> <extra classpath> <sources...>
kjvm_compile() {
  local out="$1" cp="$2"
  shift 2
  rm -rf "$out" && mkdir -p "$out"
  java -cp "$CP_COMPILER" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect -nowarn ${KOTLINC_FLAGS:-} \
    -cp "$STDLIB:$cp" -d "$out" "$@"
}
