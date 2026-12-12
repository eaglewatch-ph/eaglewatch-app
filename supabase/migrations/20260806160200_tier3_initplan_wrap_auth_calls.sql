-- Tier 3 item 15a: 29 policies call auth.uid()/auth.jwt()/auth.role() bare,
-- which Postgres re-evaluates per row. Wrapping each call as
-- (select auth.<fn>()) turns it into an InitPlan evaluated once per query
-- (Supabase advisor auth_rls_initplan remediation). Semantics identical.
-- Generic sweep: rewrite every public-schema policy whose expression contains
-- a bare auth.<fn>() call and no already-wrapped occurrence. Zero iterations
-- on databases where the policies are already wrapped or absent (replay-safe).

DO $$
DECLARE
  r       record;
  v_qual  text;
  v_check text;
  v_sql   text;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname, qual, with_check
      FROM pg_policies
     WHERE schemaname = 'public'
       AND (
             (qual IS NOT NULL
              AND qual ~ 'auth\.(uid|jwt|role)\(\)'
              AND qual !~* '\(\s*select\s+auth\.(uid|jwt|role)\(\)')
          OR (with_check IS NOT NULL
              AND with_check ~ 'auth\.(uid|jwt|role)\(\)'
              AND with_check !~* '\(\s*select\s+auth\.(uid|jwt|role)\(\)')
           )
  LOOP
    v_qual  := regexp_replace(r.qual,       'auth\.(uid|jwt|role)\(\)', '(select auth.\1())', 'g');
    v_check := regexp_replace(r.with_check, 'auth\.(uid|jwt|role)\(\)', '(select auth.\1())', 'g');

    v_sql := format('ALTER POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
    IF r.qual IS NOT NULL THEN
      v_sql := v_sql || format(' USING (%s)', v_qual);
    END IF;
    IF r.with_check IS NOT NULL THEN
      v_sql := v_sql || format(' WITH CHECK (%s)', v_check);
    END IF;

    EXECUTE v_sql;
    RAISE NOTICE 'initplan-wrapped policy % on %.%', r.policyname, r.schemaname, r.tablename;
  END LOOP;
END $$;
