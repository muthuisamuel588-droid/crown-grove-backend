# Deploying the Crown & Grove Backend

The backend is a single Node.js service (`server.js`) with two modes:

- **Mode A** — database-backed. Active when `DATABASE_URL` is set and reachable. Owner dashboard, remote activation, sync and analytics read/write Supabase Postgres.
- **Mode B** — demo/offline fallback (automatic if the database is unreachable). Same API, in-memory data.

## 1. Supabase (one-time, ~10 minutes)

1. **Run the migrations** in Supabase → SQL Editor, in order:
   - `supabase/20261219_01_extensions.sql` … `20261219_08_view_current_state.sql` (Phase 2 schema)
   - `supabase/20261220_09_rls_app_policies.sql` (Phase 6 `pos_*` tables + RLS)
   - `supabase/20261220_10_installations_shop_code.sql` (adds `shop_code` to `installations` — required for Mode A owner grouping)
2. **Get the connection string** — Project Settings → Database → Connection string (URI). Replace `[YOUR-PASSWORD]` with the database password you set at project creation.
3. **Copy keys** — Project Settings → API:
   - Project URL → `SUPABASE_URL`
   - `sb_publishable_…` → `SUPABASE_PUBLISHABLE_KEY`
   - `sb_secret_…` → `SUPABASE_SECRET_KEY`
4. **(Optional) Google sign-in** — Auth → Providers → Google: enable, paste your Google Cloud OAuth client ID/secret, and add `crowngrove://auth/callback` to Auth → URL Configuration → Redirect URLs. Works with the already-installed app, no rebuild.

## 2. Push to GitHub (~5 minutes)

Render/Railway deploy from a Git repository.

```bash
cd crown-grove-backend
git init
git add server.js package.json supabase/ .env.example DEPLOY.md
git commit -m "Crown & Grove backend v1.6.1"
# create an empty repo on github.com first, then:
git remote add origin https://github.com/<you>/crown-grove-backend.git
git push -u origin main
```

> Do **not** commit `.env` or any real keys. `.env.example` documents the variables only.

## 3. Deploy on Render (free tier, ~5 minutes)

1. dashboard.render.com → **New → Web Service** → connect the GitHub repo
2. Settings:
   - **Runtime:** Node
   - **Build command:** `npm install`
   - **Start command:** `npm start`
3. **Environment variables** (from `.env.example`):
   - `DATABASE_URL` — the Supabase Postgres URI
   - `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_PUBLISHABLE_KEY`
   - `RESEND_API_KEY` / `BREVO_API_KEY` (optional, for real email OTP delivery)
4. Deploy → note the public URL, e.g. `https://crown-grove-api.onrender.com`

(Railway is equivalent: New Project → Deploy from repo → add the same variables.)

## 4. Connect the app

On any device running the APK:

1. Sign in as **system**
2. Settings → Integrations → **Backend Server URL** → paste the Render URL
3. Owner tab → **Test Connection** → should report `Mode A (database-backed)`
4. Send one remote activation to a registered device to verify end-to-end

## 5. Verify

```bash
curl https://<your-render-url>/api/health
# {"status":"ok","mode":"Mode A (database-backed)",...}

curl -X POST https://<your-render-url>/api/login \
  -H "Content-Type: application/json" \
  -d '{"username":"system","password":"crown-grove-system"}'
# → {"ok":true,"systemToken":"sys-..."} — use as Authorization: Bearer for /api/owner/*
```

## Notes

- Free tiers sleep when idle — the first request after inactivity may take ~30s to wake.
- All secrets are server-side only. The app ships with the publishable key (public by design, protected by RLS).
- If the database is unreachable, the server automatically degrades to Mode B and logs the error — the API never hard-fails.
