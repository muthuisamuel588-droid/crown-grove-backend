-- Grant the app's publishable (anon) key access to POS sync tables.
-- Without table-level GRANTs, PostgREST returns "permission denied for table ..."
-- even when RLS policies permit the operation.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_profiles, public.pos_products, public.pos_sales, public.pos_expenses, public.pos_credit_payments TO anon, authenticated;

-- Allow the Shop Owner (admin) to verify/activate or reject pending cashier
-- accounts via the app's Supabase REST sync path.
DO $$ BEGIN
  CREATE POLICY "pos update profiles" ON pos_profiles FOR UPDATE USING (true) WITH CHECK (true);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY "pos delete profiles" ON pos_profiles FOR DELETE USING (true);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
