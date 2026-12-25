# Deploying the Crown & Grove Backend (v1.9.0)

The backend is a single Node.js service (`server.js`) with two modes:

- **Mode A** — database-backed. Active when `DATABASE_URL` is set and reachable. Owner dashboard, remote activation, sync, crash reports, eTIMS queue and reports read/write Supabase Postgres.
- **Mode B** — demo/offline fallback (automatic if the database is unreachable). Same API with in-memory stores; used by `scripts/smoke-test.js`.

## 1. Supabase setup

Apply migrations in order in Supabase → SQL Editor (or with `supabase/run-migrations.sh`):

1. `20261219_01_extensions.sql` … `20261219_08_view_current_state.sql` (Phase 2 schema)
2. `20261220_09_rls_app_policies.sql` (Phase 6 `pos_*` tables)
3. `20261220_10_installations_shop_code.sql`
4. `20261221_11_branches_system.sql`
5. `20261222_11_installations_device_mgmt.sql`
6. `20261223_12_profile_verification_policies.sql`
7. `20261224_13_installation_binding_release.sql`
8. `20261224_14_device_identity_transfer.sql`
9. `20261225_15_security_hardening.sql` — **Phase 9 hardened, shop-scoped RLS**

> **Back up first:** `DATABASE_URL="postgres://..." bash scripts/backup-supabase.sh`
> Restore with `CONFIRM_RESTORE=yes DATABASE_URL="..." bash scripts/restore-supabase.sh backups/<file>.dump`.
> A weekly `Supabase weekly backup` GitHub Actions workflow is included; set the `SUPABASE_DB_URL` secret to enable it.

After applying migration 15, set `HARDENED_RLS=1` in the service environment. From then on the boot bootstrap will not recreate permissive policies. The app sends its active shop code in the `x-shop-code` header on every PostgREST request; the hardened policies restrict anon access to rows for that shop. Privileged server operations continue to use the secret key.

Required project values (Project Settings → API / Database):

- `SUPABASE_URL` — `https://<ref>.supabase.co`
- `SUPABASE_PUBLISHABLE_KEY` — `sb_publishable_…` (baked into the app by design)
- `SUPABASE_SECRET_KEY` — `sb_secret_…` (server-side only)
- `DATABASE_URL` — Postgres connection string (URI)

## 2. Environment variables

See `.env.example` for the full list. Minimum production set:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Supabase Postgres URI (enables Mode A) |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` | Supabase project keys |
| `AUTH_TOKEN_SECRET` | 64-hex HMAC secret for admin/owner tokens (`openssl rand -hex 32`) — **required** so tokens survive restarts |
| `HARDENED_RLS` | `1` after migration 15 is applied |
| `APP_LATEST_VERSION` | Latest APK version advertised by `/api/version` (defaults to `APP_VERSION`) |
| `APP_MIN_VERSION` | Minimum supported version (default `1.8.0`); devices below it get a mandatory blocking update screen |
| `RESEND_API_KEY` / `BREVO_API_KEY` | Optional real email OTP delivery |
| `ETIMS_API_KEY` | Optional eTIMS gateway; without it eTIMS exports queue offline |
| `RATE_LIMIT_*` | Optional per-IP rate-limit overrides |

Token defaults: access tokens last **120 minutes**, refresh tokens **30 days**, refresh tokens rotate on every use and are device-bound via `x-device-id`. `POST /api/auth/logout` is not required: use `POST /api/auth/revoke` with the refresh token.

## 3. Deploy on Render

The existing service is `srv-dckrkhvlot8c73ccfue0` (`https://crown-grove-backend.onrender.com`). `render.yaml` documents the service settings.

1. Enable **Auto-Deploy** on the service (master branch) — or configure a deploy hook and add `RENDER_DEPLOY_HOOK_URL` to GitHub Actions secrets.
2. Add/confirm environment variables from section 2 (especially `AUTH_TOKEN_SECRET` and `HARDENED_RLS=1`).
3. Push to `master` (GitHub Actions workflow `Backend CI & Render deploy` runs `scripts/smoke-test.js` before triggering the deploy hook), or trigger manually:

```bash
RENDER_API_KEY=rnd_... RENDER_SERVICE_ID=srv-dckrkhvlot8c73ccfue0 bash scripts/release.sh --skip-android --skip-tests --deploy
```

## 4. Release order (backend first, then APK)

**Always deploy the backend before publishing a new APK.** Older backends reject the new token auth and lack crash/restore/report endpoints.

Version bump checklist for every app change after 1.8.0:

1. `crown-grove-backend/server.js` → `APP_VERSION` and `appUpdateMeta` notes (if changed)
2. `crown-grove-pos-android/app/src/main/assets/index.html` → `const APP_VERSION`
3. `crown-grove-pos-android/app/src/main/AndroidManifest.xml` → `android:versionName` and increase `android:versionCode` above the previous value (currently `11` for `1.9.0`)
4. Rebuild + sign with the existing keystore, replace `releases/CrownAndGrovePOS.apk`, commit and push, deploy backend.

```bash
# From crown-grove-backend/ (ANDROID_DIR defaults to ../crown-grove-pos-android)
bash scripts/release.sh                 # verify + smoke test + build/sign APK + copy
bash scripts/release.sh --push --deploy # commit/push + trigger Render deploy
```

Local build prerequisites: `javac`, `jar`, `aapt`, `d8` (or `D8_JAR=/path/to/r8.jar`), `zipalign`, `apksigner`, `python3`. Signing defaults use `crown-grove-pos-android/signing/crown-grove-debug.keystore` (alias `crown`, passwords `crown123`); override with `KEYSTORE_FILE`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`, or `KEYSTORE_BASE64` in CI.

### In-app update behavior (all devices)

- Every device re-checks `GET /api/version?v=<installed>` on startup, every 6 hours, on settings open, and whenever the app returns to the foreground.
- `GET /api/version` returns `updateAvailable` and `updateRequired` for the requesting version; devices below `APP_MIN_VERSION` get a full-screen **Update required** lock that auto-starts the download.
- The app downloads `/api/app/download`, verifies SHA-256 and the package/version, then opens Android's installer. Android always asks the user to confirm Install unless the device is Device Owner/MDM or distributed via Play Store.
- Devices on **1.8.0+** receive 1.9.0 automatically through the in-app update banner.
- Devices on **1.7.1 or older** have no in-app updater and need **one manual install**: on the device, open a browser to `https://crown-grove-backend.onrender.com/downloads/crownandgrovepos.apk` (or copy `releases/CrownAndGrovePOS.apk` over and open it), then install. From 1.8.0 onward all updates are in-app.
- The GitHub `Android APK build & publish` workflow can build/sign/publish the APK. The Android source lives in the private repo `muthuisamuel588-droid/crown-grove-pos-android`; set repository secrets `ANDROID_REPO=muthuisamuel588-droid/crown-grove-pos-android`, `ANDROID_REPO_TOKEN` (a fine-grained token with read access to it) plus `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`, then run the workflow from the Actions tab.

## 5. Connect the app

On any device running the APK:

1. Sign in as **system** (username `system`, password `crown-grove-system`)
2. Settings → Integrations → **Backend Server URL** → paste the Render URL (already baked in by default)
3. Owner tab → **Test Connection** → should report `Mode A (database-backed)`
4. Send one remote activation to a registered device to verify end-to-end

## 6. Verify

```bash
BASE=https://crown-grove-backend.onrender.com
curl -s $BASE/api/health
# {"status":"ok","version":"1.9.0","mode":"Mode A (database-backed)",...}

curl -s $BASE/api/version
# {"ok":true,"latest":"1.9.0","apkReady":true,"sha256":"...","apkUrl":"..."}

# Login returns a device-bound token pair (use the same x-device-id afterwards)
TOKEN=$(curl -s -X POST $BASE/api/login \
  -H "Content-Type: application/json" -H "x-device-id: CG-TESTDEVICE01" \
  -d '{"username":"system","password":"crown-grove-system"}' | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).accessToken')
curl -s $BASE/api/owner/devices -H "x-device-id: CG-TESTDEVICE01" -H "Authorization: Bearer $TOKEN"

# Legacy static hash must be rejected with 401 AUTH_REQUIRED
curl -s -o /dev/null -w "%{http_code}\n" $BASE/api/owner/devices \
  -H "x-device-id: CG-TESTDEVICE01" -H "x-system-hash: fnv3f1a98c9"

# Crash endpoint requires no auth (rate-limited; device/shop-scoped diagnostics only)
curl -s -X POST $BASE/api/crash -H "Content-Type: application/json" \
  -d '{"deviceId":"CG-TESTDEVICE01","shopCode":"TEST01","crashes":[{"message":"smoke"}]}'
```

## 7. Notes

- Free tiers sleep when idle — the first request after inactivity may take ~30s to wake.
- All secrets are server-side only. The app ships with the publishable key (public by design, protected by shop-scoped RLS after migration 15).
- If the database is unreachable, the server automatically degrades to Mode B and logs the error.
- Crash reports contain app version, device ID, shop code, username (if signed in), error message and stack trace — never customer names, phone numbers or sale totals.
- M-Pesa automatic activation is intentionally not enabled in this release; payment remains manual via PayBill 522522 / account 1343995795 and Owner verification.
