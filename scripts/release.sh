#!/usr/bin/env bash
# End-to-end Crown & Grove POS release helper.
#
# Default (local): verify versions, run backend smoke tests, rebuild/sign APK,
# and copy the APK to releases/ and the Android project.
#
# Flags:
#   --skip-android    Do not rebuild the APK (backend-only release)
#   --skip-tests      Skip backend syntax/smoke checks
#   --push            Commit all changes in this repo and push to origin
#   --deploy          Trigger a Render deploy (API key or deploy hook)
#   --message "..."   Commit message for --push (default: "Release v<version>")
#
# Environment:
#   ANDROID_DIR             default ../crown-grove-pos-android
#   RENDER_DEPLOY_HOOK_URL  Render deploy hook URL (used when set)
#   RENDER_API_KEY          Render API key (alternative to deploy hook)
#   RENDER_SERVICE_ID       Render service id (alternative to deploy hook)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="${ANDROID_DIR:-$ROOT/../crown-grove-pos-android}"
OUT_APK="$ROOT/releases/CrownAndGrovePOS.apk"

SKIP_ANDROID=0
SKIP_TESTS=0
DO_PUSH=0
DO_DEPLOY=0
COMMIT_MESSAGE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-android) SKIP_ANDROID=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --push) DO_PUSH=1 ;;
    --deploy) DO_DEPLOY=1 ;;
    --message) shift; COMMIT_MESSAGE="${1:-}" ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

cd "$ROOT"

echo "==> Checking version consistency"
VERSION="$(node -e '
const fs = require("fs");
const path = require("path");
const root = process.cwd();
const androidDir = process.argv[1];
const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
const scope = server.match(/const APP_VERSION = '"'"'([^'"'"']+)'"'"'/);
const backendVersion = scope ? scope[1] : "";
let appVersion = "", versionName = "", versionCode = "";
if (fs.existsSync(androidDir)) {
  const html = fs.readFileSync(path.join(androidDir, "app/src/main/assets/index.html"), "utf8");
  const m = html.match(/const APP_VERSION = '"'"'([^'"'"']+)'"'"'/);
  appVersion = m ? m[1] : "";
  const manifest = fs.readFileSync(path.join(androidDir, "app/src/main/AndroidManifest.xml"), "utf8");
  const vn = manifest.match(/android:versionName="([^"]+)"/);
  const vc = manifest.match(/android:versionCode="(\d+)"/);
  versionName = vn ? vn[1] : "";
  versionCode = vc ? vc[1] : "";
}
if (!backendVersion) { console.error("server.js APP_VERSION missing"); process.exit(1); }
if (appVersion && appVersion !== backendVersion) { console.error("Version mismatch: server.js=" + backendVersion + " app=" + appVersion); process.exit(1); }
if (versionName && versionName !== backendVersion) { console.error("Version mismatch: server.js=" + backendVersion + " manifest=" + versionName); process.exit(1); }
console.log(backendVersion + " " + (appVersion || "-") + " " + (versionName || "-") + " " + (versionCode || "-"));
' "$ANDROID_DIR")"
read -r BACKEND_VERSION APP_VERSION MANIFEST_VERSION VERSION_CODE <<< "$VERSION"
echo "    backend=$BACKEND_VERSION app=$APP_VERSION manifest=$MANIFEST_VERSION versionCode=$VERSION_CODE"
echo "$BACKEND_VERSION" > "$ROOT/.release-version"

if [ "$SKIP_TESTS" -ne 1 ]; then
  echo "==> Backend syntax + Phase 9 smoke test"
  node --check server.js
  node scripts/smoke-test.js
else
  echo "==> Skipping backend tests"
fi

if [ "$SKIP_ANDROID" -ne 1 ]; then
  echo "==> Building + signing Android APK"
  ANDROID_DIR="$ANDROID_DIR" OUT_APK="$OUT_APK" bash "$ROOT/scripts/build-android-release.sh"
  if [ -f "$ANDROID_DIR/CrownAndGrovePOS.apk" ]; then
    cp "$OUT_APK" "$ANDROID_DIR/CrownAndGrovePOS.apk"
    echo "    copied APK to $ANDROID_DIR/CrownAndGrovePOS.apk"
  fi
  if [ -d /root/projects ]; then
    cp "$OUT_APK" /root/projects/CrownAndGrovePOS.apk
    echo "    copied APK to /root/projects/CrownAndGrovePOS.apk"
  fi
else
  echo "==> Skipping Android rebuild"
fi

if [ -f "$OUT_APK" ]; then
  APK_BYTES="$(wc -c < "$OUT_APK" | tr -d ' ')"
  APK_SHA="$(sha256sum "$OUT_APK" 2>/dev/null | awk '{print $1}' || openssl dgst -sha256 "$OUT_APK" | awk '{print $NF}')"
  echo "==> Release $BACKEND_VERSION ready"
  echo "    APK: $OUT_APK ($APK_BYTES bytes)"
  echo "    SHA-256: $APK_SHA"
fi

if [ "$DO_PUSH" -eq 1 ]; then
  echo "==> Committing and pushing backend repo"
  if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "ERROR: not a git repository" >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    git add -A
    MSG="${COMMIT_MESSAGE:-Release v$BACKEND_VERSION}"
    git commit -m "$MSG"
  else
    echo "    No changes to commit."
  fi
  git push origin HEAD
fi

if [ "$DO_DEPLOY" -eq 1 ]; then
  echo "==> Triggering Render deploy"
  if [ -n "${RENDER_DEPLOY_HOOK_URL:-}" ]; then
    curl -fsS -X POST "$RENDER_DEPLOY_HOOK_URL" >/dev/null
    echo "    Render deploy hook called"
  elif [ -n "${RENDER_API_KEY:-}" ] && [ -n "${RENDER_SERVICE_ID:-}" ]; then
    curl -fsS -X POST \
      -H "Authorization: Bearer $RENDER_API_KEY" \
      -H "Content-Type: application/json" \
      -d '{}' \
      "https://api.render.com/v1/services/$RENDER_SERVICE_ID/deploys" >/dev/null
    echo "    Render API deploy triggered for $RENDER_SERVICE_ID"
  else
    echo "    No RENDER_DEPLOY_HOOK_URL or RENDER_API_KEY/RENDER_SERVICE_ID set; push to master with auto-deploy enabled instead."
  fi
fi
