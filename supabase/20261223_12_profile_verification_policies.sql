-- Grant the app's publishable (anon) key access to POS sync tables.
-- Without table-level GRANTs, PostgREST returns "permission denied for table ..."
-- even when RLS policies permit the operation.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_profiles, public.pos_products, public.pos_sales, public.pos_expenses, public.pos_credit_payments TO anon, authenticated;

-- Ensure RLS permits app sync (SELECT/INSERT/UPDATE/DELETE) on all POS data tables.
-- shop_name scopes data per shop when an Admin creates a second shop (same Shop Code).
-- category_id lets sales pull back with the right business category.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_profiles','pos_products','pos_sales','pos_expenses','pos_credit_payments'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS shop_name TEXT', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos read all" ON %I', t);
    EXECUTE format('CREATE POLICY "pos read all" ON %I FOR SELECT TO anon, authenticated USING (true)', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos insert" ON %I', t);
    EXECUTE format('CREATE POLICY "pos insert" ON %I FOR INSERT TO anon, authenticated WITH CHECK (true)', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos update all" ON %I', t);
    EXECUTE format('CREATE POLICY "pos update all" ON %I FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true)', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos delete all" ON %I', t);
    EXECUTE format('CREATE POLICY "pos delete all" ON %I FOR DELETE TO anon, authenticated USING (true)', t);
  END LOOP;
  ALTER TABLE public.pos_sales ADD COLUMN IF NOT EXISTS category_id INTEGER;
END $$;

-- Allow the Shop Owner (admin) to verify/activate or reject pending cashier
-- accounts via the app's Supabase REST sync path.
DROP POLICY IF EXISTS "pos update profiles" ON pos_profiles;
CREATE POLICY "pos update profiles" ON pos_profiles FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "pos delete profiles" ON pos_profiles;
CREATE POLICY "pos delete profiles" ON pos_profiles FOR DELETE TO anon, authenticated USING (true);

-- Shop-scoped server audit log (important business actions only).
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS shop_code TEXT;
GRANT SELECT, INSERT ON public.audit_log TO anon, authenticated;

-- Cloud-synced shop list (main + optional second shop under the same Shop Code).
CREATE TABLE IF NOT EXISTS public.pos_shop_config (
  shop_code TEXT PRIMARY KEY,
  shops JSONB NOT NULL DEFAULT '[]'::jsonb,
  active_shop TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.pos_shop_config ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_shop_config TO anon, authenticated;
DROP POLICY IF EXISTS "pos shop config all" ON public.pos_shop_config;
CREATE POLICY "pos shop config all" ON public.pos_shop_config FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

-- Device ID ↔ Shop Code binding: installations.shop_code is authoritative.
-- A device is bound to the first non-empty Shop Code it registers; switching
-- requires Owner/System release or transfer via /api/owner/release-device.
ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS shop_code TEXT;
ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS account_role TEXT;
