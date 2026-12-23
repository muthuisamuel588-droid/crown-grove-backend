-- Allow the Shop Owner (admin) to verify/activate or reject pending cashier
-- accounts via the app's Supabase REST sync path.
DO $$ BEGIN
  CREATE POLICY "pos update profiles" ON pos_profiles FOR UPDATE USING (true) WITH CHECK (true);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY "pos delete profiles" ON pos_profiles FOR DELETE USING (true);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
