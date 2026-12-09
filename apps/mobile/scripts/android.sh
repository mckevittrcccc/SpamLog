#!/usr/bin/env bash
# Usage: android.sh build      → release APK
#        android.sh install    → build, install on the USB-connected phone, launch
#
# Needs only the Android SDK (ANDROID_HOME, default ~/Library/Android/sdk).
# JDK 17 is found or downloaded; stale Gradle daemons and CMake state are cleared
# on every run so an interrupted build cannot break the next one. Maven Central
# artifacts come from Google's mirror first (scripts/maven-mirror.init.gradle).
set -euo pipefail

MODE="${1:-build}"
cd "$(dirname "$0")/.."
MOBILE="$PWD"
ROOT="$(cd ../.. && pwd)"
APK="$MOBILE/android/app/build/outputs/apk/release/app-release.apk"
PACKAGE=com.ryanmckevitt.spamlog
JDK_DIR="$HOME/.gradle/jdks/spamlog-temurin-17"
MIN_FREE_GB=6

fail() { echo "android.sh: $*" >&2; exit 1; }

# --- Android SDK -------------------------------------------------------------
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
[ -d "$ANDROID_HOME/platform-tools" ] || fail "Android SDK not found at $ANDROID_HOME (see README: Android APK)."
export PATH="$ANDROID_HOME/platform-tools:$PATH"

# --- JDK 17 ------------------------------------------------------------------
is_jdk17() { [ -x "$1/bin/java" ] && "$1/bin/java" -version 2>&1 | grep -q 'version "17\.'; }

find_jdk17() {
  if [ -n "${JAVA_HOME:-}" ] && is_jdk17 "$JAVA_HOME"; then echo "$JAVA_HOME"; return; fi
  if [ -x /usr/libexec/java_home ]; then
    local h
    h="$(/usr/libexec/java_home -v 17 2>/dev/null || true)"
    if [ -n "$h" ] && is_jdk17 "$h"; then echo "$h"; return; fi
  fi
  for h in "$JDK_DIR/Contents/Home" "$JDK_DIR"; do
    if is_jdk17 "$h"; then echo "$h"; return; fi
  done
}

download_jdk17() {
  local os arch url tmp
  case "$(uname -s)" in Darwin) os=mac ;; Linux) os=linux ;; *) fail "unsupported OS $(uname -s)" ;; esac
  case "$(uname -m)" in arm64 | aarch64) arch=aarch64 ;; x86_64) arch=x64 ;; *) fail "unsupported CPU $(uname -m)" ;; esac
  url="https://api.adoptium.net/v3/binary/latest/17/ga/$os/$arch/jdk/hotspot/normal/eclipse"
  echo "Downloading JDK 17 into $JDK_DIR (one time, ~190 MB)…" >&2
  tmp="$(mktemp -d)"
  curl -fL --progress-bar "$url" -o "$tmp/jdk.tar.gz" || fail "JDK download failed ($url)"
  rm -rf "$JDK_DIR" && mkdir -p "$JDK_DIR"
  tar -xzf "$tmp/jdk.tar.gz" -C "$JDK_DIR" --strip-components=1
  rm -rf "$tmp"
}

JAVA_HOME="$(find_jdk17)"
if [ -z "$JAVA_HOME" ]; then
  download_jdk17
  JAVA_HOME="$(find_jdk17)"
  [ -n "$JAVA_HOME" ] || fail "JDK 17 still not usable at $JDK_DIR"
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

# --- Disk and phone checks (before the long build) ---------------------------
free_gb=$(( $(df -Pk "$MOBILE" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
[ "$free_gb" -ge "$MIN_FREE_GB" ] || fail "only ${free_gb} GB free; the build needs about ${MIN_FREE_GB} GB."

if [ "$MODE" = install ]; then
  states="$(adb devices | awk 'NR > 1 && NF >= 2 {print $2}')"
  case "$states" in
    *device*) ;;
    *unauthorized*) fail "phone is connected but not authorized: unlock it and accept the USB debugging prompt (Samsung: turn off Auto Blocker)." ;;
    *) fail "no phone found: plug it in with USB debugging on, then check \`adb devices\`." ;;
  esac
fi

# --- Clean state left by interrupted builds ----------------------------------
if [ -x "$MOBILE/android/gradlew" ]; then
  (cd "$MOBILE/android" && ./gradlew --stop >/dev/null 2>&1) || true
fi
find "$ROOT/node_modules/.pnpm" -maxdepth 6 -type d -name .cxx -path '*/android/.cxx' -prune -exec rm -rf {} + 2>/dev/null || true

# --- Build -------------------------------------------------------------------
npx expo prebuild -p android --clean
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
# Full Gradle output is kept in android/build.log (generated folder, not source).
(cd android && ./gradlew -Dorg.gradle.java.home="$JAVA_HOME" --init-script "$MOBILE/scripts/maven-mirror.init.gradle" \
  assembleRelease -PreactNativeArchitectures=arm64-v8a 2>&1 | tee build.log; exit "${PIPESTATUS[0]}") ||
  fail "Gradle failed; see apps/mobile/android/build.log"

if [ "$MODE" = install ]; then
  adb install -r "$APK"
  adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 >/dev/null
else
  echo "$APK"
fi
