-- ============================================================
-- Phase 6: app-shaped tables + RLS policies
-- The app syncs directly via PostgREST using the publishable key.
-- These tables mirror the app's local shapes (text ids, plain numbers).
-- Privileged operations (owner dashboard, activation) go through the
-- Node server using the SECRET key and the Phase 2 tables.
-- ============================================================

-- ---------- profiles (app accounts) ----------
CREATE TABLE IF NOT EXISTS pos_profiles (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  display_name TEXT,
  role TEXT DEFAULT 'cashier',
  active BOOLEAN DEFAULT TRUE,
  permissions JSONB DEFAULT '{}',
  phone TEXT,
  email TEXT,
  provider TEXT DEFAULT 'email',
  shop_code TEXT,
  synced_at TIMESTAMP DEFAULT NOW()
);

-- ---------- sales ----------
CREATE TABLE IF NOT EXISTS pos_sales (
  id TEXT PRIMARY KEY,
  receipt_no TEXT,
  device_id TEXT,
  shop_code TEXT,
  date TIMESTAMPTZ,
  category_name TEXT,
  status TEXT DEFAULT 'completed',
  cashier TEXT,
  customer_name TEXT,
  customer_phone TEXT,
  payment TEXT DEFAULT 'Cash',
  subtotal NUMERIC DEFAULT 0,
  vat NUMERIC DEFAULT 0,
  discount NUMERIC DEFAULT 0,
  total NUMERIC DEFAULT 0,
  points_earned INTEGER DEFAULT 0,
  points_redeemed INTEGER DEFAULT 0,
  items JSONB DEFAULT '[]'
);

-- ---------- expenses ----------
CREATE TABLE IF NOT EXISTS pos_expenses (
  id TEXT PRIMARY KEY,
  device_id TEXT,
  shop_code TEXT,
  date TIMESTAMPTZ,
  description TEXT,
  category TEXT,
  amount NUMERIC DEFAULT 0,
  created_by TEXT
);

-- ---------- credit payments ----------
CREATE TABLE IF NOT EXISTS pos_credit_payments (
  id TEXT PRIMARY KEY,
  sale_id TEXT,
  receipt_no TEXT,
  customer_name TEXT,
  customer_phone TEXT,
  amount NUMERIC DEFAULT 0,
  date TIMESTAMPTZ,
  recorded_by TEXT,
  shop_code TEXT
);

-- ---------- products ----------
CREATE TABLE IF NOT EXISTS pos_products (
  id TEXT PRIMARY KEY,
  device_id TEXT,
  shop_code TEXT,
  category_id INTEGER,
  name TEXT,
  price NUMERIC DEFAULT 0,
  cost NUMERIC DEFAULT 0,
  stock INTEGER DEFAULT 0,
  unit TEXT DEFAULT 'pcs',
  min_stock INTEGER DEFAULT 0,
  barcode TEXT,
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ============================================================
-- RLS: publishable key may insert + select its own POS data.
-- No update/delete via publishable key (server-only with secret key).
-- ============================================================
ALTER TABLE pos_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_credit_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_products ENABLE ROW LEVEL SECURITY;

-- Public read for POS data (shop data is low-sensitivity; the publishable
-- key is embedded in the app by design). Write = insert only.
CREATE POLICY "pos read all" ON pos_profiles FOR SELECT USING (true);
CREATE POLICY "pos insert" ON pos_profiles FOR INSERT WITH CHECK (true);

CREATE POLICY "pos read all" ON pos_sales FOR SELECT USING (true);
CREATE POLICY "pos insert" ON pos_sales FOR INSERT WITH CHECK (true);

CREATE POLICY "pos read all" ON pos_expenses FOR SELECT USING (true);
CREATE POLICY "pos insert" ON pos_expenses FOR INSERT WITH CHECK (true);

CREATE POLICY "pos read all" ON pos_credit_payments FOR SELECT USING (true);
CREATE POLICY "pos insert" ON pos_credit_payments FOR INSERT WITH CHECK (true);

CREATE POLICY "pos read all" ON pos_products FOR SELECT USING (true);
CREATE POLICY "pos insert" ON pos_products FOR INSERT WITH CHECK (true);

-- NOTE: sign-up also creates a Supabase auth user via /auth/v1/otp email flow.
-- No policy grants UPDATE/DELETE through the publishable key: corrections and
-- owner actions (remote activation, user role changes) run on the Node server
-- with the secret key against these tables.
