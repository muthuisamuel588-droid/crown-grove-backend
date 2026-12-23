-- Grant the app's publishable (anon) key access to POS sync tables.
-- Without table-level GRANTs, PostgREST returns "permission denied for table ..."
-- even when RLS policies permit the operation.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_profiles, public.pos_products, public.pos_sales, public.pos_expenses, public.pos_credit_payments TO anon, authenticated;

-- Ensure RLS permits app sync (SELECT + INSERT) on all POS data tables.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_profiles','pos_products','pos_sales','pos_expenses','pos_credit_payments'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "pos read all" ON %I', t);
    EXECUTE format('CREATE POLICY "pos read all" ON %I FOR SELECT TO anon, authenticated USING (true)', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos insert" ON %I', t);
    EXECUTE format('CREATE POLICY "pos insert" ON %I FOR INSERT TO anon, authenticated WITH CHECK (true)', t);
  END LOOP;
END $$;

-- Allow the Shop Owner (admin) to verify/activate or reject pending cashier
-- accounts via the app's Supabase REST sync path.
DROP POLICY IF EXISTS "pos update profiles" ON pos_profiles;
CREATE POLICY "pos update profiles" ON pos_profiles FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "pos delete profiles" ON pos_profiles;
CREATE POLICY "pos delete profiles" ON pos_profiles FOR DELETE TO anon, authenticated USING (true);
