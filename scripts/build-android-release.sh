#!/usr/bin/env bash
# Build and sign the Crown & Grove POS Android APK from source.
# Works with plain Android SDK tools (no Gradle):
#   javac, jar, aapt, d8 (or D8_JAR=/path/to/r8.jar), zipalign, apksigner, python3
#
# Environment:
#   ANDROID_DIR         Android project directory (default ../crown-grove-pos-android)
#   OUT_APK             Output APK path (default releases/CrownAndGrovePOS.apk)
#   ANDROID_SDK_ROOT / ANDROID_HOME   SDK location (auto-detected)
#   ANDROID_JAR         android.jar override
#   D8_JAR              Optional r8.jar for java -cp ... com.android.tools.r8.D8
#   KEYSTORE_BASE64     Base64-encoded keystore for CI (decoded to a temp file)
#   KEYSTORE_FILE       Keystore path (default $ANDROID_DIR/signing/crown-grove-debug.keystore)
#   KEY_ALIAS           Key alias (default crown)
#   KEYSTORE_PASSWORD   Store password (default crown123 for the local sideload key)
#   KEY_PASSWORD        Key password (defaults to KEYSTORE_PASSWORD)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="${ANDROID_DIR:-$ROOT/../crown-grove-pos-android}"
OUT_APK="${OUT_APK:-$ROOT/releases/CrownAndGrovePOS.apk}"
SDK_ROOT="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-/usr/lib/android-sdk}}"

if [ ! -d "$ANDROID_DIR/app/src/main" ]; then
  echo "ERROR: Android source not found at $ANDROID_DIR" >&2
  exit 1
fi

find_tool() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  local candidate
  for candidate in "$SDK_ROOT"/build-tools/*/"$name"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

if [ -z "${ANDROID_JAR:-}" ]; then
  ANDROID_JAR="$(ls -1 "$SDK_ROOT"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -1 || true)"
fi
if [ -z "${ANDROID_JAR:-}" ] || [ ! -f "$ANDROID_JAR" ]; then
  echo "ERROR: android.jar not found. Set ANDROID_SDK_ROOT/ANDROID_HOME or ANDROID_JAR." >&2
  exit 1
fi

AAPT="$(find_tool aapt || true)"
ZIPALIGN="$(find_tool zipalign || true)"
APKSIGNER="$(find_tool apksigner || true)"
D8_BIN="$(find_tool d8 || true)"
if [ -z "$AAPT" ] || [ -z "$ZIPALIGN" ] || [ -z "$APKSIGNER" ]; then
  echo "ERROR: Android build-tools (aapt, zipalign, apksigner) are required on PATH or in $SDK_ROOT/build-tools." >&2
  exit 1
fi
if [ -z "${D8_JAR:-}" ] && [ -z "$D8_BIN" ]; then
  echo "ERROR: d8 not found. Add Android build-tools to PATH or set D8_JAR=/path/to/r8.jar." >&2
  exit 1
fi

BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/crown-grove-build.XXXXXX")"
cleanup() { rm -rf "$BUILD_DIR"; }
trap cleanup EXIT
mkdir -p "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$(dirname "$OUT_APK")"

KEYSTORE_FILE="${KEYSTORE_FILE:-$ANDROID_DIR/signing/crown-grove-debug.keystore}"
if [ -n "${KEYSTORE_BASE64:-}" ]; then
  printf '%s' "$KEYSTORE_BASE64" | base64 -d > "$BUILD_DIR/keystore.jks"
  KEYSTORE_FILE="$BUILD_DIR/keystore.jks"
fi
if [ ! -f "$KEYSTORE_FILE" ]; then
  echo "ERROR: Keystore not found at $KEYSTORE_FILE (set KEYSTORE_FILE or KEYSTORE_BASE64)." >&2
  exit 1
fi
KEY_ALIAS="${KEY_ALIAS:-crown}"
KEYSTORE_PASSWORD="${KEYSTORE_PASSWORD:-crown123}"
KEY_PASSWORD="${KEY_PASSWORD:-$KEYSTORE_PASSWORD}"

echo "==> Compiling Java sources"
mapfile -t JAVA_FILES < <(find "$ANDROID_DIR/app/src/main/java" -name '*.java' | sort)
javac -encoding UTF-8 -source 8 -target 8 \
  -cp "$ANDROID_JAR:$ANDROID_DIR/app/libs/zxing-core-3.5.3.jar" \
  -d "$BUILD_DIR/classes" "${JAVA_FILES[@]}"

jar cf "$BUILD_DIR/app_classes.jar" -C "$BUILD_DIR/classes" .

echo "==> Dexing"
if [ -n "${D8_JAR:-}" ] && [ -f "$D8_JAR" ]; then
  java -cp "$D8_JAR" com.android.tools.r8.D8 --release --min-api 21 \
    --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex" \
    "$BUILD_DIR/app_classes.jar" "$ANDROID_DIR/app/libs/zxing-core-3.5.3.jar"
else
  "$D8_BIN" --release --min-api 21 --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex" \
    "$BUILD_DIR/app_classes.jar" "$ANDROID_DIR/app/libs/zxing-core-3.5.3.jar"
fi

echo "==> Packaging resources + manifest"
"$AAPT" package -f \
  -M "$ANDROID_DIR/app/src/main/AndroidManifest.xml" \
  -S "$ANDROID_DIR/app/src/main/res" \
  -I "$ANDROID_JAR" \
  -F "$BUILD_DIR/base.apk"

echo "==> Packing dex + assets"
python3 "$ROOT/scripts/pack_apk.py" \
  "$BUILD_DIR/base.apk" \
  "$BUILD_DIR/dex/classes.dex" \
  "$ANDROID_DIR/app/src/main/assets/index.html" \
  "$BUILD_DIR/unsigned.apk"

echo "==> Aligning + signing"
"$ZIPALIGN" -p -f 4 "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/aligned.apk"
rm -f "$OUT_APK"
"$APKSIGNER" sign \
  --ks "$KEYSTORE_FILE" \
  --ks-pass "pass:$KEYSTORE_PASSWORD" \
  --ks-key-alias "$KEY_ALIAS" \
  --key-pass "pass:$KEY_PASSWORD" \
  --out "$OUT_APK" \
  "$BUILD_DIR/aligned.apk"
"$APKSIGNER" verify --print-certs "$OUT_APK"

echo "==> Built $OUT_APK"
ls -l "$OUT_APK"
sha256sum "$OUT_APK" 2>/dev/null || openssl dgst -sha256 "$OUT_APK"
