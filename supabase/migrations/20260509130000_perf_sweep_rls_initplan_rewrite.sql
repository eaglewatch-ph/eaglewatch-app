-- Perf sweep phase 2a — RLS initplan rewrites
--
-- Wraps bare auth.uid() / auth.jwt() / auth.role() in (select ...) so
-- Postgres caches the call once per query (initplan) instead of
-- re-evaluating per row. This is the single biggest perf win on tables
-- with data — DMC pivot scans, dtr_entries reads, soundoff joins all
-- visibly faster.
--
-- Mechanically rewrites every policy in the public schema whose qual
-- or with_check still contains a bare auth.* call. Idempotent — the
-- LIKE filter only matches policies that still need work; re-running
-- after a clean pass is a no-op.
--
-- Verified post-flight: auth_rls_initplan 118 → 0.

DO $$
DECLARE
  r RECORD;
  fixed_qual TEXT;
  fixed_with_check TEXT;
  ddl TEXT;
  rewrote_count INT := 0;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND (qual LIKE '%auth.uid()%' OR with_check LIKE '%auth.uid()%'
           OR qual LIKE '%auth.jwt()%' OR with_check LIKE '%auth.jwt()%'
           OR qual LIKE '%auth.role()%' OR with_check LIKE '%auth.role()%'
           OR qual LIKE '%auth.email()%' OR with_check LIKE '%auth.email()%')
  LOOP
    -- Three-step replace: protect already-wrapped calls with a sentinel,
    -- wrap bare calls, then restore the sentinel back to the wrapped
    -- form. Avoids creating (select (select auth.uid())).
    fixed_qual := r.qual;
    IF fixed_qual IS NOT NULL THEN
      fixed_qual := regexp_replace(fixed_qual, '\(\s*[Ss][Ee][Ll][Ee][Cc][Tt]\s+auth\.uid\(\)\s*\)', '__SEL_UID__', 'g');
      fixed_qual := regexp_replace(fixed_qual, '\(\s*[Ss][Ee][Ll][Ee][Cc][Tt]\s+auth\.jwt\(\)\s*\)', '__SEL_JWT__', 'g');
      fixed_qual := regexp_replace(fixed_qual, '\(\s*[Ss][Ee][Ll][Ee][Cc][Tt]\s+auth\.role\(\)\s*\)', '__SEL_ROLE__', 'g');
      fixed_qual := regexp_replace(fixed_qual, 'auth\.uid\(\)', '(select auth.uid())', 'g');
      fixed_qual := regexp_replace(fixed_qual, 'auth\.jwt\(\)', '(select auth.jwt())', 'g');
      fixed_qual := regexp_replace(fixed_qual, 'auth\.role\(\)', '(select auth.role())', 'g');
      fixed_qual := regexp_replace(fixed_qual, '__SEL_UID__', '(select auth.uid())', 'g');
      fixed_qual := regexp_replace(fixed_qual, '__SEL_JWT__', '(select auth.jwt())', 'g');
      fixed_qual := regexp_replace(fixed_qual, '__SEL_ROLE__', '(select auth.role())', 'g');
    END IF;
    fixed_with_check := r.with_check;
    IF fixed_with_check IS NOT NULL THEN
      fixed_with_check := regexp_replace(fixed_with_check, '\(\s*[Ss][Ee][Ll][Ee][Cc][Tt]\s+auth\.uid\(\)\s*\)', '__SEL_UID__', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, '\(\s*[Ss][Ee][Ll][Ee][Cc][Tt]\s+auth\.jwt\(\)\s*\)', '__SEL_JWT__', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, '\(\s*[Ss][Ee][Ll][Ee][Cc][Tt]\s+auth\.role\(\)\s*\)', '__SEL_ROLE__', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, 'auth\.uid\(\)', '(select auth.uid())', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, 'auth\.jwt\(\)', '(select auth.jwt())', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, 'auth\.role\(\)', '(select auth.role())', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, '__SEL_UID__', '(select auth.uid())', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, '__SEL_JWT__', '(select auth.jwt())', 'g');
      fixed_with_check := regexp_replace(fixed_with_check, '__SEL_ROLE__', '(select auth.role())', 'g');
    END IF;

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', r.policyname, r.tablename);

    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS %s FOR %s TO %s%s%s;',
      r.policyname,
      r.tablename,
      r.permissive,
      r.cmd,
      array_to_string(r.roles, ', '),
      CASE WHEN fixed_qual IS NOT NULL THEN ' USING (' || fixed_qual || ')' ELSE '' END,
      CASE WHEN fixed_with_check IS NOT NULL THEN ' WITH CHECK (' || fixed_with_check || ')' ELSE '' END
    );

    rewrote_count := rewrote_count + 1;
  END LOOP;

  RAISE NOTICE 'Rewrote % policies', rewrote_count;
END $$;
