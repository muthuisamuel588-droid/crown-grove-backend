-- ============================================================
-- Phase 8: branches (shops), system activation/blocking, multi-branch profiles
-- Works with the Render backend (direct Postgres connection) and the app
-- (publishable-key PostgREST reads/writes).
-- ============================================================

-- ---------- shops / branches ----------
CREATE TABLE IF NOT EXISTS pos_shops (
  shop_code TEXT PRIMARY KEY,
  owner_id TEXT,
  business_name TEXT,
  branch_name TEXT DEFAULT 'Main',
  location TEXT,
  owner_name TEXT,
  owner_phone TEXT,
  created_by TEXT DEFAULT 'owner',   -- 'owner' = auto first branch, 'system' = created by APK owner
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS pos_shops_owner_idx ON pos_shops(owner_id);

-- ---------- installations: device block + app version ----------
ALTER TABLE installations ADD COLUMN IF NOT EXISTS blocked BOOLEAN DEFAULT FALSE;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS app_version TEXT;

-- ---------- profiles: usernames may repeat across different shops ----------
-- The record id stays the conflict key; shop_code + username is just an index.
ALTER TABLE pos_profiles DROP CONSTRAINT IF EXISTS pos_profiles_username_key;
CREATE INDEX IF NOT EXISTS pos_profiles_shop_idx ON pos_profiles(shop_code);
CREATE INDEX IF NOT EXISTS pos_profiles_shop_username_idx ON pos_profiles(shop_code, username);

-- Keep password hashes available for cross-device staff sign-in (created by the app).
ALTER TABLE pos_profiles ADD COLUMN IF NOT EXISTS password_hash TEXT;

-- ---------- RLS for pos_shops (app reads branches with publishable key) ----------
ALTER TABLE pos_shops ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY "pos read shops" ON pos_shops FOR SELECT USING (true);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY "pos insert shops" ON pos_shops FOR INSERT WITH CHECK (true);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
