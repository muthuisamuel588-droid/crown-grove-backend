-- ============================================================
-- Phase 9 (v1.9.0): security hardening — shop-scoped RLS
-- ============================================================
-- Apply this migration in Supabase SQL Editor (or psql) before/while
-- enabling HARDENED_RLS=1 on the backend service. The server bootstrap
-- will not recreate permissive policies once HARDENED_RLS=1 is set.
--
-- The Android app sends the active shop code in the `x-shop-code`
-- request header on every PostgREST call (sync, pull, staff, shop
-- config, audit upload). These policies restrict the publishable
-- (anon) key to rows belonging to that shop only. Privileged actions
-- continue to run through the Node server with the secret key
-- (service role bypasses RLS).
-- ============================================================

CREATE OR REPLACE FUNCTION public.cg_request_header(header_name text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    CASE
      WHEN current_setting('request.headers', true) IS NULL
        OR current_setting('request.headers', true) = '' THEN NULL
      ELSE (current_setting('request.headers', true)::jsonb ->> lower(header_name))
    END,
    ''
  );
$$;

CREATE OR REPLACE FUNCTION public.cg_request_shop()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT replace(upper(btrim(public.cg_request_header('x-shop-code'))), '0', 'O');
$$;

REVOKE ALL ON FUNCTION public.cg_request_header(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cg_request_shop() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cg_request_header(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cg_request_shop() TO anon, authenticated;

-- ------------------------------------------------------------
-- Shared shop data tables: SELECT/INSERT/UPDATE/DELETE scoped
-- to the shop code in x-shop-code. A missing header is denied.
-- ------------------------------------------------------------
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_profiles','pos_products','pos_sales','pos_expenses','pos_credit_payments'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);

    -- Remove permissive policies from earlier phases.
    EXECUTE format('DROP POLICY IF EXISTS "pos read all" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos insert" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos update all" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos delete all" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos update profiles" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "pos delete profiles" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "cg_select_shop" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "cg_insert_shop" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "cg_update_shop" ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS "cg_delete_shop" ON public.%I', t);

    EXECUTE format(
      'CREATE POLICY "cg_select_shop" ON public.%I FOR SELECT TO anon, authenticated
         USING (public.cg_request_shop() <> '''' AND replace(upper(btrim(coalesce(shop_code,''''))), ''0'', ''O'') = public.cg_request_shop())', t);
    EXECUTE format(
      'CREATE POLICY "cg_insert_shop" ON public.%I FOR INSERT TO anon, authenticated
         WITH CHECK (public.cg_request_shop() <> '''' AND replace(upper(btrim(coalesce(shop_code,''''))), ''0'', ''O'') = public.cg_request_shop())', t);
    EXECUTE format(
      'CREATE POLICY "cg_update_shop" ON public.%I FOR UPDATE TO anon, authenticated
         USING (public.cg_request_shop() <> '''' AND replace(upper(btrim(coalesce(shop_code,''''))), ''0'', ''O'') = public.cg_request_shop())
         WITH CHECK (public.cg_request_shop() <> '''' AND replace(upper(btrim(coalesce(shop_code,''''))), ''0'', ''O'') = public.cg_request_shop())', t);
    EXECUTE format(
      'CREATE POLICY "cg_delete_shop" ON public.%I FOR DELETE TO anon, authenticated
         USING (public.cg_request_shop() <> '''' AND replace(upper(btrim(coalesce(shop_code,''''))), ''0'', ''O'') = public.cg_request_shop())', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- Shop list / config
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "pos shop config all" ON public.pos_shop_config;
DROP POLICY IF EXISTS "cg_shop_config_shop" ON public.pos_shop_config;
CREATE POLICY "cg_shop_config_shop" ON public.pos_shop_config FOR ALL TO anon, authenticated
  USING (public.cg_request_shop() <> '' AND replace(upper(btrim(coalesce(shop_code,''))), '0', 'O') = public.cg_request_shop())
  WITH CHECK (public.cg_request_shop() <> '' AND replace(upper(btrim(coalesce(shop_code,''))), '0', 'O') = public.cg_request_shop());

-- ------------------------------------------------------------
-- Server audit log (important business actions only)
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "Audit log is readable" ON public.audit_log;
DROP POLICY IF EXISTS "App can insert audit log" ON public.audit_log;
DROP POLICY IF EXISTS "cg_audit_select_shop" ON public.audit_log;
DROP POLICY IF EXISTS "cg_audit_insert_shop" ON public.audit_log;
CREATE POLICY "cg_audit_select_shop" ON public.audit_log FOR SELECT TO anon, authenticated
  USING (public.cg_request_shop() <> '' AND replace(upper(btrim(coalesce(shop_code,''))), '0', 'O') = public.cg_request_shop());
CREATE POLICY "cg_audit_insert_shop" ON public.audit_log FOR INSERT TO anon, authenticated
  WITH CHECK (public.cg_request_shop() <> '' AND replace(upper(btrim(coalesce(shop_code,''))), '0', 'O') = public.cg_request_shop());

-- ------------------------------------------------------------
-- Regression check (run manually after applying):
--   SELECT schemaname, tablename, policyname, cmd
--   FROM pg_policies
--   WHERE schemaname = 'public'
--     AND tablename IN ('pos_profiles','pos_products','pos_sales',
--                       'pos_expenses','pos_credit_payments',
--                       'pos_shop_config','audit_log')
--   ORDER BY tablename, policyname;
-- Every policy should start with cg_ and no row should show pos read all /
-- pos insert / pos update all / pos delete all / pos shop config all.
-- ------------------------------------------------------------
