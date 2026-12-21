# Phase 6 — Cloud Accounts, Auto-Sync & Shop Manager

## What was built

### A. Common backend for all devices
- `SUPABASE_URL` + publishable key baked into the app (constants in `index.html`)
- Supabase REST used directly for auth + sync — no SDKs, no Firebase this build
- Secret key stays server-side only (env vars on the deployed Node server)

### B. Authentication (Supabase REST email OTP + Google)
- **Sign up** — name, username, password, phone, email → 6-digit email code (`/auth/v1/otp` → `/auth/v1/verify`) → auto-active cashier account
- **Sign in** — local users offline; online accounts verify against `pos_profiles`
- **New-device gate** — trusted devices (per installation ID) skip OTP; a brand-new device requires the email code before completing login
- **Recovery** — username + email → code → password reset (`/api/auth/recover-request|reset` on the server; Mode B echoes the test code)
- **Continue with Google** — Supabase OAuth via Chrome Custom Tabs + `crowngrove://auth/callback` deep link (intent-filter added to AndroidManifest, `MainActivity.handleAuthIntent` injects the callback into `window.__authCallback`). Dormant until Google OAuth credentials are added in the Supabase dashboard — no rebuild needed
- Google-authenticated sessions skip the device OTP gate (identity proven by Google)

### C. Auto-sync engine
- Online/offline detection + 30s tick; pushes unsynced sales, expenses, credit payments, products, users to `pos_*` tables via PostgREST (upsert)
- Header **sync pill**: 🟢 Synced / 🟡 N pending / 🔴 Offline
- Everything stays offline-first; sync is push-based and idempotent

### D. Owner dashboard (system-only, enforced on both sides)
- Server: `/api/owner/*` now requires a **system token** (issued at login for the system account / admins) — everyone else gets 401
- Devices list shows **all** installations grouped by **shop code** (multi-shop view)
- **Remote activation**: owner sends activation (device, days) → server queues it → the target device's sync download applies it (mode → monthly) → owner dashboard reflects it immediately

### E. User-side activation simplified
- Shows status + days left + device ID
- **"Send Device ID to Owner on WhatsApp"** → `wa.me/254729860771` prefilled with device ID, shop, code, status
- Manual code entry removed (activation is remote via sync)

### F. Shop Manager (new tab, admins)
- **Expenses** — log + delete, categories (Stock/Rent/Wages/Utilities/Transport/Other)
- **Credit Book** — outstanding Credit sales, balances per receipt, Record Payment flow
- **Daily Cash-Up** — cash sales, cash expenses, expected cash, M-Pesa, credit issued, estimated profit; counted-cash difference; Close Day → audit summary
- **Restock list** — products at/below their min-stock with suggested order quantities

### G. Products & sales upgrades
- Products: **cost price** (margin shown), **unit** (pcs/kg/g/L/ml/box/pack/m), **min-stock alerts** (LOW badges)
- Checkout: **cart discount** (% or flat, permission-gated), **customer name** (required for Credit) + phone, **loyalty points** (1 pt / KES 100; redeem 1 pt = KES 1 against the customer's phone)
- Receipts: **shop branding** (logo + accent colour), discount line, customer, credit status, loyalty points, units

### H. Shop code from name
- Generated from business-name initials + suffix (`Crown & Grove` → `CG-XXXX`)

## Database
- `supabase/20261220_09_rls_app_policies.sql` — `pos_profiles`, `pos_sales`, `pos_expenses`, `pos_credit_payments`, `pos_products` + RLS (publishable key: SELECT/INSERT only)

## Held for next version
- M-Pesa STK push UI (server endpoints remain), eTIMS export flow

## Post-build to-dos (owner)
1. Run the new migration in Supabase
2. (Optional) Add Google OAuth credentials in Supabase → Auth → Providers
3. Deploy the Node server (Mode A) for cross-device owner features; set `DATABASE_URL` + `SUPABASE_SECRET_KEY`
4. (Optional) Add Brevo/Resend keys server-side for production email OTP delivery
