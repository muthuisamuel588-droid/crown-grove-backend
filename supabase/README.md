# Crown & Grove POS — Supabase Reference Adapter (Phase 2)

## Overview

This adapter replaces the in-memory demo stores in `server.js` with a production
Supabase Postgres database. It implements the same API contracts defined in
Phase 1, so the Android app requires no changes when switching from the demo
adapter to the Supabase adapter.

Once Phase 2 is complete, set the feature flag in the app Settings to enable
sync, and the app will automatically use the Supabase endpoints instead of the
in-memory demo stores.

## Supabase Project Setup

```bash
# 1. Create a new Supabase project at https://supabase.io
# 2. Install the CLI: brew install supabase/tap/supabase
# 3. Initialize: supabase init
# 4. Link project: supabase link --project-ref <your-project-ref>
# 5. Start dev: supabase start
```

## Database Schema

Run the SQL migrations in order. Each migration is idempotent.

### 1. Extensions

```sql
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXtension IF NOT EXISTS "uuid-ossp";
```

### 2. Installations Table

Stores the 7-day trial and monthly activation state per device.

```sql
CREATE TABLE IF NOT EXISTS installations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  device_id TEXT NOT NULL UNIQUE,          -- e.g. "CG-abc123def456"
  installation_id TEXT NOT NULL,           -- e.g. "install-xxxxyyyyzzzz"
  trial_start BIGINT NOT NULL,             -- epoch milliseconds
  trial_end BIGINT NOT NULL,               -- epoch milliseconds
  activated_until BIGINT,                  -- epoch milliseconds (0 if trial)
  mode TEXT NOT NULL DEFAULT 'trial',      -- 'trial' | 'monthly' | 'expired' | 'locked'
  status TEXT NOT NULL DEFAULT '7-day trial active',
  days_remaining INTEGER NOT NULL DEFAULT 7,
  hours_remaining INTEGER NOT NULL DEFAULT 168,
  last_seen_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW()) * 1000,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Row Level Security
ALTER TABLE installations ENABLE ROW LEVEL SECURITY;

-- Policies
CREATE POLICY "Users can read own installation" ON installations
  FOR SELECT USING (device_id = current_setting('app.device_id'));

CREATE POLICy "Admins can manage installations" ON installations
  FOR ALL USING (auth.role() = 'service_role');
```

### 3. Profiles Table (Users)

Stores administrator and cashier accounts with permissions.

```sql
CREATE TABLE IF NOT EXISTS profiles (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'cashier',           -- 'admin' | 'cashier' | 'system'
  active BOOLEAN NOT NULL DEFAULT TRUE,
  permissions JSONB NOT NULL DEFAULT '{"sell": true, "addProducts": false, "reports": false, "share": false, "settings": false, "refunds": false}',
  last_login_at BIGINT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

-- Users can read their own profile
CREATE POLICY "Users can read own profile" ON profiles
  FOR SELECT USING (username = current_setting('app.username'));

-- Admins have full access
CREATE POLICY "Admins manage profiles" ON profiles
  FOR ALL USING (auth.role() = 'service_role');

-- Service role can insert on behalf of the app
CREATE POLICY "App can insert profiles" ON profiles
  FOR INSERT WITH CHECK (true);
```

### 4. Categories Table (302 catalog)

Stores the exact 302 business categories with 5 starter products each.

```sql
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,                      -- 1..302
  name TEXT NOT NULL,
  category TEXT NOT NULL,                      -- group name (e.g. "Services")
  benefit TEXT,
  samples JSONB NOT NULL DEFAULT '[]',         -- [5 products]
  created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;

-- Read-only for all authenticated users
CREATE POLICY "Categories are readable" ON categories
  FOR SELECT USING (true);

-- Admin only
CREATE POLICY "Admin manages categories" ON categories
  FOR ALL USING (auth.role() = 'service_role');
```

### 5. Sales Table

Records every completed/sale transaction.

```sql
CREATE TABLE IF NOT EXISTS sales (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  receipt_no TEXT NOT NULL,                    -- e.g. "CG-20261219-ABCD"
  date BIGINT NOT NULL,                        -- epoch milliseconds
  date_label TEXT,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  category_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',    -- 'completed' | 'refunded'
  cashier TEXT NOT NULL,                       -- username
  items JSONB NOT NULL DEFAULT '[]',          -- [ {product_id, name, price, qty} ]
  subtotal INTEGER NOT NULL DEFAULT 0,         -- cents * 100
  vat INTEGER NOT NULL DEFAULT 0,              -- cents * 100
  total INTEGER NOT NULL DEFAULT 0,            -- cents * 100
  payment TEXT NOT NULL DEFAULT 'Cash',        -- 'Cash' | 'M-Pesa' | 'Card' | 'Credit'
  cash_received INTEGER NOT NULL DEFAULT 0,    -- cents * 100
  change INTEGER NOT NULL DEFAULT 0,           -- cents * 100
  customer_phone TEXT DEFAULT '',              -- E.164 format: "254712345678"
  created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE sales ENABLE ROW LEVEL SECURITY;

-- Users can read sales based on their permissions
CREATE POLICY "Users can read sales" ON sales
  FOR SELECT USING (
    auth.role() = 'service_role' OR
    (cashier = current_setting('app.username') AND auth.role() != 'anonymous')
  );

-- Admins can insert/modify
CREATE POLICy "Admins manage sales" ON sales
  FOR ALL USING (auth.role() = 'service_role');
```

### 6. Stock Movements Table

Append-only ledger of all stock changes (creation, adjustment, sale, refund).

```sql
CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  product_id TEXT NOT NULL,                    -- product identifier
  product_name TEXT NOT NULL,
  before_integer NOT NULL DEFAULT 0,
  delta_integer NOT NULL,                      -- positive=add, negative=remove
  after_integer NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,                        -- 'Sale'|'Refund'|'Adjustment'|'Product created'|...
  reference TEXT,                              -- receipt_no or 'Manual' or...
  username TEXT NOT NULL,                      -- who made the change
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW()) * 1000
);

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;

-- Read-based on permissions; append-only for most users
CREATE POLICY "Stock movements are readable" ON stock_movements
  FOR SELECT USING (auth.role() != 'anonymous');

-- Admin/ app can insert
CREATE POLICY "App can insert stock movements" ON stock_movements
  FOR INSERT WITH CHECK (true);
```

### 7. Audit Log Table

Immutable log of all significant events.

```sql
CREATE TABLE IF NOT EXISTS audit_log (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  created_at BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW()) * 1000,
  username TEXT NOT NULL,
  action TEXT NOT NULL,                        -- e.g. 'Sale completed', 'License activated', 'Password changed'
  details TEXT,                                -- free-form description
  PRIMARY KEY (id)
);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

-- Read-based
CREATE POLICY "Audit log is readable" ON audit_log
  FOR SELECT USING (auth.role() != 'anonymous');

-- App inserts via trigger or API
CREATE POLICY "App can insert audit log" ON audit_log
  FOR INSERT WITH CHECK (true);
```

### 8. View: Current State (denormalized)

For the sync download endpoint, a view that aggregates the current state
mirrors the in-memory structure.

```sql
CREATE OR REPLACE VIEW v_current_state AS SELECT
  json_agg(u)                                   AS users,
  json_agg(c)                                   AS categories,
  json_agg(s)                                   AS sales,
  json_agg(m)                                   AS stock_movements,
  json_agg(a)                                   AS audit_log,
  json_build_object(
    'deviceId', i.device_id,
    'mode', i.mode,
    'status', i.status,
    'daysRemaining', i.days_remaining,
    'hoursRemaining', i.hours_remaining
  )                                             AS activation_state,
  json_build_object(
    'businessName', s.business_name,
    'currency', s.currency,
    'vatRate', s.vat_rate,
    'cashier', s.cashier,
    'activeCategoryId', s.active_category_id,
    'shopCode', s.shop_code,
    'theme', s.theme,
    'sessionMinutes', s.session_minutes,
    'setupDone', s.setup_done
  )                                             AS settings
FROM installations i
CROSS JOIN (SELECT * FROM profiles WHERE username = current_setting('app.username')) u
CROSS JOIN (SELECT * FROM categories) c
CROSS JOIN (SELECT * FROM sales ORDER BY date DESC LIMIT 100) s
CROSS JOIN (SELECT * FROM stock_movements ORDER BY created_at DESC LIMIT 50) m
CROSS JOIN (SELECT * FROM settings LIMIT 1) s;
```

> **Note:** The `v_current_state` view is a simplification for demo purposes.
> In production, each entity is fetched separately via the API.

## Sync Service (Go/JavaScript/Node)

The sync endpoint `GET /api/sync/download?since=<epoch_ms>` and
`POST /api/sync/upload` are implemented in `server.js` (Phase 1 demo adapter).
The Supabase adapter replaces the in-memory queries with Postgres queries.

### Sync Download (simplified)

```sql
-- Get all changes since a timestamp
SELECT
  id, username, display_name, role, active, permissions,
  created_at
FROM profiles
WHERE updated_at >= (EXTRACT(EPOCH FROM NOW()) * 1000) - :since

UNION ALL

SELECT
  id, receipt_no, date, category_id, category_name, status, cashier,
  items, subtotal, vat, total, payment, cash_received, change, customer_phone, created_at
FROM sales
WHERE created_at >= (EXTRACT(EPOCH FROM NOW()) * 1000) - :since

UNION ALL

SELECT
  id, product_id, product_name, before_delta, delta, after, reason,
  reference, username, created_at
FROM stock_movements
WHERE created_at >= (EXTRACT(EPOCH FROM NOW()) * 1000) - :since

UNION ALL

SELECT
  id, username, action, details, created_at
FROM audit_log
WHERE created_at >= (EXTRACT(EPOCH FROM NOW()) * 1000) - :since;
```

The client merges these into the local `localStorage` state, tracking
`serverStateEpoch` for the next sync request.

### Sync Upload

The app posts incremental changes:

```json
{
  "since": 1797705000000,
  "changes": {
    "users": [{...}],
    "sales": [{...}],
    "stockMovements": [{...}],
    "auditLog": [{...}],
    "activationState": { ... }
  }
}
```

The server validates, merges (with conflict resolution), and returns
`{ ok: true, serverStateEpoch: <new_epoch> }`.

## Feature Flag

The app contains a setting: **Settings → Sync**.

```
syncEnabled: boolean = false  // stored in localStorage, default false
```

When `syncEnabled` becomes `true`:

1. App performs sync on every startup (`GET /api/sync/download?since=0`)
2. Idle timeout still applies separately
3. Audit log tracks sync events (`INSERT INTO audit_log`)
4. Offline mode degrades gracefully if Supabase is unavailable — the app
   falls back to local `localStorage` mode with a banner:
   "Sync unavailable. Working offline. Changes will be synced when connection is restored."

## Migration from Demo Adapter to Supabase

1. Set up Supabase project and run the SQL migrations above.
2. Update the app's backend base URL to point at your Supabase project
   (e.g. `https://<ref>.supabase.co/rest/v1/` or your own Node proxy).
3. Enable the sync feature flag in Settings.
4. On first sync, the app downloads the current state from Supabase and
   replaces the local `crown_grove_pos_v1` store.
5. Subsequent syncs are incremental (`since` timestamp).

## Development Notes

- Use the Supabase **service_role** key for server-side operations (bypasses RLS
  for admin actions). Never expose this key to the client.
- The anon key is used by the client app for read-only operations (categories,
  own profile, own sales). RLS policies enforce security.
- Set `app.device_id` and `app.username` via Supabase function or Edge function
  middleware so RLS policies can evaluate `current_setting()`.
- Backup/export uses the same JSON structure as the local `crown_grove_pos_v1`
  format, so existing backups are importable.

## Next Phase (Phase 3)

After Supabase is operational, Phase 3 replaces the demo `server.js` entirely
with a Firebase / custom Node.js + PostgreSQL deployment, optionally using
Supabase Edge Functions for the business logic. The app API surface remains
identical.

---

## Phase 9 — security hardening (v1.9.0)

Apply `20261225_15_security_hardening.sql` in addition to the Phase 6–8
migrations listed above. It replaces the permissive `pos read all` / `pos insert`
/ `pos update all` / `pos delete all` / `pos shop config all` policies with
shop-scoped policies that read the `x-shop-code` request header sent by the app
(`public.cg_request_shop()`). A request without a matching shop header is denied.

After applying the migration, set `HARDENED_RLS=1` on the backend service so the
startup bootstrap never recreates the old permissive policies. Server-side
operations (Owner dashboard, activation, verify-user, reports, crash list)
continue to use the secret key over `DATABASE_URL`.

### Backup and restore

```bash
# Backup (custom-format dump + sha256; keeps 14 days locally)
DATABASE_URL="postgres://postgres:PASSWORD@db.<ref>.supabase.co:5432/postgres" \
  bash ../scripts/backup-supabase.sh backups

# Restore (destructive; drops/recreates objects)
CONFIRM_RESTORE=yes DATABASE_URL="postgres://..." \
  bash ../scripts/restore-supabase.sh backups/crown-grove-supabase-YYYYMMDD-HHMMSS.dump
```

`pg_dump` / `pg_restore` / `psql` come from `postgresql-client`. The weekly
`.github/workflows/supabase-backup.yml` workflow runs the same backup script and
uploads the dump as an artifact for 30 days when the `SUPABASE_DB_URL` secret is
configured.
