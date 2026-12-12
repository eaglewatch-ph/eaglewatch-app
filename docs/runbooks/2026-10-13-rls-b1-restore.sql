-- Restore for admin-tier batch B1: each section puts its unit's policies back to prod's text
-- from docs/rls/batches/b1.prod.json (taken 2026-10-13T10:29:18.740603+00:00) and pins that text. Each section is one T1 unit and runs on its own
-- through apply_migration (its DROP sits inside the DO block). Run A1 before the B units it overlaps.
-- Each section restores PRE-B1 prod text (the pins compare Postgres's deparse), so A1's section also returns U5's two shared
-- policies (employees_name_audit: admin select, website_leads_trash_admin_read) to their literal-admin text: behaviour-neutral
-- while profiles_elevated_implies_admin holds. After an A1-only restore U5 need not be re-asserted for access, but the batch must not merge.
-- A restore of A1 must be followed by a restore of the B unit(s) it shares policies with (U5), so those tables are wholly pre-batch; any restored state = do not merge, start again from Task 10 Step 1 in a later window.
-- On a lock timeout nothing changed: retry after 60 s, at most 3 times, then report.

-- BEGIN RESTORE A1
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "employees_name_audit: admin select" ON public."employees_name_audit";
  CREATE POLICY "employees_name_audit: admin select" ON public."employees_name_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]));

  DROP POLICY IF EXISTS "website_applications_admin_select" ON public."website_applications";
  CREATE POLICY "website_applications_admin_select" ON public."website_applications"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING (( SELECT is_admin() AS is_admin));

  DROP POLICY IF EXISTS "website_applications_admin_update" ON public."website_applications";
  CREATE POLICY "website_applications_admin_update" ON public."website_applications"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING (( SELECT is_admin() AS is_admin))
      WITH CHECK (( SELECT is_admin() AS is_admin));

  DROP POLICY IF EXISTS "website_inquiries_admin_select" ON public."website_inquiries";
  CREATE POLICY "website_inquiries_admin_select" ON public."website_inquiries"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING (( SELECT is_admin() AS is_admin));

  DROP POLICY IF EXISTS "website_inquiries_admin_update" ON public."website_inquiries";
  CREATE POLICY "website_inquiries_admin_update" ON public."website_inquiries"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING (( SELECT is_admin() AS is_admin))
      WITH CHECK (( SELECT is_admin() AS is_admin));

  DROP POLICY IF EXISTS "website_leads_trash_admin_read" ON public."website_leads_trash";
  CREATE POLICY "website_leads_trash_admin_read" ON public."website_leads_trash"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('employees_name_audit', 'employees_name_audit: admin select', 'SELECT'),
      ('website_applications', 'website_applications_admin_select', 'SELECT'),
      ('website_applications', 'website_applications_admin_update', 'UPDATE'),
      ('website_inquiries', 'website_inquiries_admin_select', 'SELECT'),
      ('website_inquiries', 'website_inquiries_admin_update', 'UPDATE'),
      ('website_leads_trash', 'website_leads_trash_admin_read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('employees_name_audit', 'website_applications', 'website_inquiries', 'website_leads_trash'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees_name_audit' AND policyname = 'employees_name_audit: admin select')
     IS DISTINCT FROM '(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employees_name_audit.employees_name_audit: admin select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_applications' AND policyname = 'website_applications_admin_select')
     IS DISTINCT FROM '( SELECT is_admin() AS is_admin) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.website_applications.website_applications_admin_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_applications' AND policyname = 'website_applications_admin_update')
     IS DISTINCT FROM '( SELECT is_admin() AS is_admin) | ( SELECT is_admin() AS is_admin)' THEN
    problems := array_append(problems, 'not restored verbatim: public.website_applications.website_applications_admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_inquiries' AND policyname = 'website_inquiries_admin_select')
     IS DISTINCT FROM '( SELECT is_admin() AS is_admin) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.website_inquiries.website_inquiries_admin_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_inquiries' AND policyname = 'website_inquiries_admin_update')
     IS DISTINCT FROM '( SELECT is_admin() AS is_admin) | ( SELECT is_admin() AS is_admin)' THEN
    problems := array_append(problems, 'not restored verbatim: public.website_inquiries.website_inquiries_admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_leads_trash' AND policyname = 'website_leads_trash_admin_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.website_leads_trash.website_leads_trash_admin_read'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore A1: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE A1

-- BEGIN RESTORE U6
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "employees: admin_delete" ON public."employees";
  CREATE POLICY "employees: admin_delete" ON public."employees"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employees: admin_insert" ON public."employees";
  CREATE POLICY "employees: admin_insert" ON public."employees"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employees: admin_update" ON public."employees";
  CREATE POLICY "employees: admin_update" ON public."employees"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('employees', 'employees: admin_delete', 'DELETE'),
      ('employees', 'employees: admin_insert', 'INSERT'),
      ('employees', 'employees: admin_update', 'UPDATE'),
      ('employees', 'employees: authenticated read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('employees'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees' AND policyname = 'employees: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employees.employees: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees' AND policyname = 'employees: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employees.employees: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees' AND policyname = 'employees: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employees.employees: admin_update'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U6: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U6

-- BEGIN RESTORE U5
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "employees_name_audit: admin select" ON public."employees_name_audit";
  CREATE POLICY "employees_name_audit: admin select" ON public."employees_name_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]));

  DROP POLICY IF EXISTS "employees_status_audit: admin select" ON public."employees_status_audit";
  CREATE POLICY "employees_status_audit: admin select" ON public."employees_status_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "exit_start_backfills: admin all" ON public."exit_start_backfills";
  CREATE POLICY "exit_start_backfills: admin all" ON public."exit_start_backfills"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "prior_stint_skips: admin all" ON public."prior_stint_backfill_skips";
  CREATE POLICY "prior_stint_skips: admin all" ON public."prior_stint_backfill_skips"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "website_leads_trash_admin_read" ON public."website_leads_trash";
  CREATE POLICY "website_leads_trash_admin_read" ON public."website_leads_trash"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('employees_name_audit', 'employees_name_audit: admin select', 'SELECT'),
      ('employees_status_audit', 'employees_status_audit: admin select', 'SELECT'),
      ('exit_start_backfills', 'exit_start_backfills: admin all', 'ALL'),
      ('prior_stint_backfill_skips', 'prior_stint_skips: admin all', 'ALL'),
      ('website_leads_trash', 'website_leads_trash_admin_read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('employees_name_audit', 'employees_status_audit', 'exit_start_backfills', 'prior_stint_backfill_skips', 'website_leads_trash'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees_name_audit' AND policyname = 'employees_name_audit: admin select')
     IS DISTINCT FROM '(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employees_name_audit.employees_name_audit: admin select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees_status_audit' AND policyname = 'employees_status_audit: admin select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employees_status_audit.employees_status_audit: admin select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'exit_start_backfills' AND policyname = 'exit_start_backfills: admin all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.exit_start_backfills.exit_start_backfills: admin all'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'prior_stint_backfill_skips' AND policyname = 'prior_stint_skips: admin all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.prior_stint_backfill_skips.prior_stint_skips: admin all'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_leads_trash' AND policyname = 'website_leads_trash_admin_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.website_leads_trash.website_leads_trash_admin_read'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U5: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U5

-- BEGIN RESTORE U4
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "back_to_duty: read own or higher" ON public."back_to_duty_requests";
  CREATE POLICY "back_to_duty: read own or higher" ON public."back_to_duty_requests"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))));

  DROP POLICY IF EXISTS "back_to_duty: sa admin update" ON public."back_to_duty_requests";
  CREATE POLICY "back_to_duty: sa admin update" ON public."back_to_duty_requests"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "leave_3rd_day: read own or higher" ON public."leave_3rd_day_status";
  CREATE POLICY "leave_3rd_day: read own or higher" ON public."leave_3rd_day_status"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))));

  DROP POLICY IF EXISTS "leave_3rd_day: sa admin delete" ON public."leave_3rd_day_status";
  CREATE POLICY "leave_3rd_day: sa admin delete" ON public."leave_3rd_day_status"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "leave_3rd_day: sa admin update" ON public."leave_3rd_day_status";
  CREATE POLICY "leave_3rd_day: sa admin update" ON public."leave_3rd_day_status"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "leave_applications: read own or higher" ON public."leave_applications";
  CREATE POLICY "leave_applications: read own or higher" ON public."leave_applications"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))));

  DROP POLICY IF EXISTS "leave_applications: supervisor admin update" ON public."leave_applications";
  CREATE POLICY "leave_applications: supervisor admin update" ON public."leave_applications"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['supervisor'::text, 'admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "po_signatories: admin write" ON public."promotion_order_signatories";
  CREATE POLICY "po_signatories: admin write" ON public."promotion_order_signatories"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "supervisor_profile_audit: admin read" ON public."supervisor_profile_audit";
  CREATE POLICY "supervisor_profile_audit: admin read" ON public."supervisor_profile_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "supervisor_profiles: admin write" ON public."supervisor_profiles";
  CREATE POLICY "supervisor_profiles: admin write" ON public."supervisor_profiles"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "uniform_releases_delete" ON public."uniform_releases";
  CREATE POLICY "uniform_releases_delete" ON public."uniform_releases"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "uniform_releases_insert" ON public."uniform_releases";
  CREATE POLICY "uniform_releases_insert" ON public."uniform_releases"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "uniform_releases_select" ON public."uniform_releases";
  CREATE POLICY "uniform_releases_select" ON public."uniform_releases"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "uniform_releases_update" ON public."uniform_releases";
  CREATE POLICY "uniform_releases_update" ON public."uniform_releases"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('back_to_duty_requests', 'back_to_duty: insert', 'INSERT'),
      ('back_to_duty_requests', 'back_to_duty: read own or higher', 'SELECT'),
      ('back_to_duty_requests', 'back_to_duty: sa admin update', 'UPDATE'),
      ('leave_3rd_day_status', 'leave_3rd_day: insert', 'INSERT'),
      ('leave_3rd_day_status', 'leave_3rd_day: read own or higher', 'SELECT'),
      ('leave_3rd_day_status', 'leave_3rd_day: sa admin delete', 'DELETE'),
      ('leave_3rd_day_status', 'leave_3rd_day: sa admin update', 'UPDATE'),
      ('leave_applications', 'leave_applications: insert', 'INSERT'),
      ('leave_applications', 'leave_applications: read own or higher', 'SELECT'),
      ('leave_applications', 'leave_applications: supervisor admin update', 'UPDATE'),
      ('promotion_order_signatories', 'po_signatories: admin write', 'ALL'),
      ('promotion_order_signatories', 'po_signatories: authenticated read', 'SELECT'),
      ('supervisor_profile_audit', 'supervisor_profile_audit: admin read', 'SELECT'),
      ('supervisor_profiles', 'supervisor_profiles: admin write', 'ALL'),
      ('supervisor_profiles', 'supervisor_profiles: authenticated read', 'SELECT'),
      ('uniform_releases', 'uniform_releases_delete', 'DELETE'),
      ('uniform_releases', 'uniform_releases_insert', 'INSERT'),
      ('uniform_releases', 'uniform_releases_select', 'SELECT'),
      ('uniform_releases', 'uniform_releases_update', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('back_to_duty_requests', 'leave_3rd_day_status', 'leave_applications', 'promotion_order_signatories', 'supervisor_profile_audit', 'supervisor_profiles', 'uniform_releases'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'back_to_duty_requests' AND policyname = 'back_to_duty: read own or higher')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.back_to_duty_requests.back_to_duty: read own or higher'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'back_to_duty_requests' AND policyname = 'back_to_duty: sa admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.back_to_duty_requests.back_to_duty: sa admin update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'leave_3rd_day_status' AND policyname = 'leave_3rd_day: read own or higher')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.leave_3rd_day_status.leave_3rd_day: read own or higher'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'leave_3rd_day_status' AND policyname = 'leave_3rd_day: sa admin delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.leave_3rd_day_status.leave_3rd_day: sa admin delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'leave_3rd_day_status' AND policyname = 'leave_3rd_day: sa admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.leave_3rd_day_status.leave_3rd_day: sa admin update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'leave_applications' AND policyname = 'leave_applications: read own or higher')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.leave_applications.leave_applications: read own or higher'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'leave_applications' AND policyname = 'leave_applications: supervisor admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''supervisor''::text, ''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.leave_applications.leave_applications: supervisor admin update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'promotion_order_signatories' AND policyname = 'po_signatories: admin write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.promotion_order_signatories.po_signatories: admin write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'supervisor_profile_audit' AND policyname = 'supervisor_profile_audit: admin read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.supervisor_profile_audit.supervisor_profile_audit: admin read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'supervisor_profiles' AND policyname = 'supervisor_profiles: admin write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.supervisor_profiles.supervisor_profiles: admin write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'uniform_releases' AND policyname = 'uniform_releases_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.uniform_releases.uniform_releases_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'uniform_releases' AND policyname = 'uniform_releases_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.uniform_releases.uniform_releases_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'uniform_releases' AND policyname = 'uniform_releases_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.uniform_releases.uniform_releases_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'uniform_releases' AND policyname = 'uniform_releases_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.uniform_releases.uniform_releases_update'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U4: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U4

-- BEGIN RESTORE U3
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "awol_batches_read" ON public."awol_batches";
  CREATE POLICY "awol_batches_read" ON public."awol_batches"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "awol_cases_read" ON public."awol_cases";
  CREATE POLICY "awol_cases_read" ON public."awol_cases"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "awol_notice_remails_read" ON public."awol_notice_remails";
  CREATE POLICY "awol_notice_remails_read" ON public."awol_notice_remails"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "awol_notices_read" ON public."awol_notices";
  CREATE POLICY "awol_notices_read" ON public."awol_notices"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "disciplinary_records_admin_insert" ON public."disciplinary_records";
  CREATE POLICY "disciplinary_records_admin_insert" ON public."disciplinary_records"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'supervisor'::text]))))));

  DROP POLICY IF EXISTS "disciplinary_records_admin_select" ON public."disciplinary_records";
  CREATE POLICY "disciplinary_records_admin_select" ON public."disciplinary_records"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "disciplinary_records_delete" ON public."disciplinary_records";
  CREATE POLICY "disciplinary_records_delete" ON public."disciplinary_records"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND ((p.roles && ARRAY['admin'::text]) OR ((p.roles && ARRAY['supervisor'::text]) AND (disciplinary_records.issued_by = ( SELECT auth.uid() AS uid)))))))));

  DROP POLICY IF EXISTS "disciplinary_records_update" ON public."disciplinary_records";
  CREATE POLICY "disciplinary_records_update" ON public."disciplinary_records"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND ((p.roles && ARRAY['admin'::text]) OR ((p.roles && ARRAY['supervisor'::text]) AND (disciplinary_records.issued_by = ( SELECT auth.uid() AS uid)))))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND ((p.roles && ARRAY['admin'::text]) OR ((p.roles && ARRAY['supervisor'::text]) AND (disciplinary_records.issued_by = ( SELECT auth.uid() AS uid)))))))));

  DROP POLICY IF EXISTS "ias_records_insert" ON public."ias_records";
  CREATE POLICY "ias_records_insert" ON public."ias_records"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (filed_by = ( SELECT auth.uid() AS uid)) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'discipline_officer'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "ias_records_select_admin" ON public."ias_records";
  CREATE POLICY "ias_records_select_admin" ON public."ias_records"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'discipline_officer'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "ias_records_update" ON public."ias_records";
  CREATE POLICY "ias_records_update" ON public."ias_records"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'discipline_officer'::text])))) AS "exists")))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'discipline_officer'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "ias_records_audit: admin read" ON public."ias_records_audit";
  CREATE POLICY "ias_records_audit: admin read" ON public."ias_records_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('awol_batches', 'awol_batches_read', 'SELECT'),
      ('awol_cases', 'awol_cases_read', 'SELECT'),
      ('awol_notice_remails', 'awol_notice_remails_read', 'SELECT'),
      ('awol_notices', 'awol_notices_read', 'SELECT'),
      ('disciplinary_records', 'disciplinary_records_admin_insert', 'INSERT'),
      ('disciplinary_records', 'disciplinary_records_admin_select', 'SELECT'),
      ('disciplinary_records', 'disciplinary_records_delete', 'DELETE'),
      ('disciplinary_records', 'disciplinary_records_update', 'UPDATE'),
      ('ias_records', 'ias_records_insert', 'INSERT'),
      ('ias_records', 'ias_records_no_delete', 'DELETE'),
      ('ias_records', 'ias_records_select_admin', 'SELECT'),
      ('ias_records', 'ias_records_update', 'UPDATE'),
      ('ias_records_audit', 'ias_records_audit: admin read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('awol_batches', 'awol_cases', 'awol_notice_remails', 'awol_notices', 'disciplinary_records', 'ias_records', 'ias_records_audit'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'awol_batches' AND policyname = 'awol_batches_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.awol_batches.awol_batches_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'awol_cases' AND policyname = 'awol_cases_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.awol_cases.awol_cases_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'awol_notice_remails' AND policyname = 'awol_notice_remails_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.awol_notice_remails.awol_notice_remails_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'awol_notices' AND policyname = 'awol_notices_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.awol_notices.awol_notices_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'disciplinary_records' AND policyname = 'disciplinary_records_admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''supervisor''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.disciplinary_records.disciplinary_records_admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'disciplinary_records' AND policyname = 'disciplinary_records_admin_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.disciplinary_records.disciplinary_records_admin_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'disciplinary_records' AND policyname = 'disciplinary_records_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND ((p.roles && ARRAY[''admin''::text]) OR ((p.roles && ARRAY[''supervisor''::text]) AND (disciplinary_records.issued_by = ( SELECT auth.uid() AS uid)))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.disciplinary_records.disciplinary_records_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'disciplinary_records' AND policyname = 'disciplinary_records_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND ((p.roles && ARRAY[''admin''::text]) OR ((p.roles && ARRAY[''supervisor''::text]) AND (disciplinary_records.issued_by = ( SELECT auth.uid() AS uid)))))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND ((p.roles && ARRAY[''admin''::text]) OR ((p.roles && ARRAY[''supervisor''::text]) AND (disciplinary_records.issued_by = ( SELECT auth.uid() AS uid))))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.disciplinary_records.disciplinary_records_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ias_records' AND policyname = 'ias_records_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (filed_by = ( SELECT auth.uid() AS uid)) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''discipline_officer''::text])))) AS "exists"))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ias_records.ias_records_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ias_records' AND policyname = 'ias_records_select_admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''discipline_officer''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.ias_records.ias_records_select_admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ias_records' AND policyname = 'ias_records_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''discipline_officer''::text])))) AS "exists")) | (( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''discipline_officer''::text])))) AS "exists"))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ias_records.ias_records_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ias_records_audit' AND policyname = 'ias_records_audit: admin read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.ias_records_audit.ias_records_audit: admin read'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U3: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U3

-- BEGIN RESTORE U2
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "employee_appraisals_delete" ON public."employee_appraisals";
  CREATE POLICY "employee_appraisals_delete" ON public."employee_appraisals"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_appraisals_insert" ON public."employee_appraisals";
  CREATE POLICY "employee_appraisals_insert" ON public."employee_appraisals"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_appraisals_select" ON public."employee_appraisals";
  CREATE POLICY "employee_appraisals_select" ON public."employee_appraisals"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "employee_appraisals_update" ON public."employee_appraisals";
  CREATE POLICY "employee_appraisals_update" ON public."employee_appraisals"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "ebi_delete" ON public."employee_background_investigations";
  CREATE POLICY "ebi_delete" ON public."employee_background_investigations"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "ebi_insert" ON public."employee_background_investigations";
  CREATE POLICY "ebi_insert" ON public."employee_background_investigations"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "ebi_select" ON public."employee_background_investigations";
  CREATE POLICY "ebi_select" ON public."employee_background_investigations"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "ebi_update" ON public."employee_background_investigations";
  CREATE POLICY "ebi_update" ON public."employee_background_investigations"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_memorandums_delete" ON public."employee_memorandums";
  CREATE POLICY "employee_memorandums_delete" ON public."employee_memorandums"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_memorandums_insert" ON public."employee_memorandums";
  CREATE POLICY "employee_memorandums_insert" ON public."employee_memorandums"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_memorandums_select" ON public."employee_memorandums";
  CREATE POLICY "employee_memorandums_select" ON public."employee_memorandums"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "employee_memorandums_update" ON public."employee_memorandums";
  CREATE POLICY "employee_memorandums_update" ON public."employee_memorandums"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_offenses_read" ON public."employee_offenses";
  CREATE POLICY "employee_offenses_read" ON public."employee_offenses"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'supervisor'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "employee_offenses_write" ON public."employee_offenses";
  CREATE POLICY "employee_offenses_write" ON public."employee_offenses"
      AS PERMISSIVE FOR ALL TO public
      USING ((is_active_user() AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])))
      WITH CHECK ((is_active_user() AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "experience_milestone_awards_delete" ON public."experience_milestone_awards";
  CREATE POLICY "experience_milestone_awards_delete" ON public."experience_milestone_awards"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "experience_milestone_awards_insert" ON public."experience_milestone_awards";
  CREATE POLICY "experience_milestone_awards_insert" ON public."experience_milestone_awards"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "experience_milestone_awards_select" ON public."experience_milestone_awards";
  CREATE POLICY "experience_milestone_awards_select" ON public."experience_milestone_awards"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "experience_milestone_awards_update" ON public."experience_milestone_awards";
  CREATE POLICY "experience_milestone_awards_update" ON public."experience_milestone_awards"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "placement_matches_delete" ON public."placement_matches";
  CREATE POLICY "placement_matches_delete" ON public."placement_matches"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "placement_matches_insert" ON public."placement_matches";
  CREATE POLICY "placement_matches_insert" ON public."placement_matches"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "placement_matches_update" ON public."placement_matches";
  CREATE POLICY "placement_matches_update" ON public."placement_matches"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "screening_criteria_delete" ON public."screening_criteria";
  CREATE POLICY "screening_criteria_delete" ON public."screening_criteria"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "screening_criteria_insert" ON public."screening_criteria";
  CREATE POLICY "screening_criteria_insert" ON public."screening_criteria"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "screening_criteria_update" ON public."screening_criteria";
  CREATE POLICY "screening_criteria_update" ON public."screening_criteria"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('employee_appraisals', 'employee_appraisals_delete', 'DELETE'),
      ('employee_appraisals', 'employee_appraisals_insert', 'INSERT'),
      ('employee_appraisals', 'employee_appraisals_select', 'SELECT'),
      ('employee_appraisals', 'employee_appraisals_update', 'UPDATE'),
      ('employee_background_investigations', 'ebi_delete', 'DELETE'),
      ('employee_background_investigations', 'ebi_insert', 'INSERT'),
      ('employee_background_investigations', 'ebi_select', 'SELECT'),
      ('employee_background_investigations', 'ebi_update', 'UPDATE'),
      ('employee_memorandums', 'employee_memorandums_delete', 'DELETE'),
      ('employee_memorandums', 'employee_memorandums_insert', 'INSERT'),
      ('employee_memorandums', 'employee_memorandums_select', 'SELECT'),
      ('employee_memorandums', 'employee_memorandums_update', 'UPDATE'),
      ('employee_offenses', 'employee_offenses_read', 'SELECT'),
      ('employee_offenses', 'employee_offenses_write', 'ALL'),
      ('experience_milestone_awards', 'experience_milestone_awards_delete', 'DELETE'),
      ('experience_milestone_awards', 'experience_milestone_awards_guard_self_read', 'SELECT'),
      ('experience_milestone_awards', 'experience_milestone_awards_insert', 'INSERT'),
      ('experience_milestone_awards', 'experience_milestone_awards_select', 'SELECT'),
      ('experience_milestone_awards', 'experience_milestone_awards_update', 'UPDATE'),
      ('placement_matches', 'placement_matches_delete', 'DELETE'),
      ('placement_matches', 'placement_matches_insert', 'INSERT'),
      ('placement_matches', 'placement_matches_select', 'SELECT'),
      ('placement_matches', 'placement_matches_update', 'UPDATE'),
      ('screening_criteria', 'screening_criteria_delete', 'DELETE'),
      ('screening_criteria', 'screening_criteria_insert', 'INSERT'),
      ('screening_criteria', 'screening_criteria_select', 'SELECT'),
      ('screening_criteria', 'screening_criteria_update', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('employee_appraisals', 'employee_background_investigations', 'employee_memorandums', 'employee_offenses', 'experience_milestone_awards', 'placement_matches', 'screening_criteria'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_appraisals' AND policyname = 'employee_appraisals_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_appraisals.employee_appraisals_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_appraisals' AND policyname = 'employee_appraisals_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_appraisals.employee_appraisals_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_appraisals' AND policyname = 'employee_appraisals_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_appraisals.employee_appraisals_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_appraisals' AND policyname = 'employee_appraisals_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_appraisals.employee_appraisals_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_background_investigations' AND policyname = 'ebi_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_background_investigations.ebi_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_background_investigations' AND policyname = 'ebi_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_background_investigations.ebi_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_background_investigations' AND policyname = 'ebi_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_background_investigations.ebi_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_background_investigations' AND policyname = 'ebi_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_background_investigations.ebi_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_memorandums' AND policyname = 'employee_memorandums_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_memorandums.employee_memorandums_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_memorandums' AND policyname = 'employee_memorandums_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_memorandums.employee_memorandums_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_memorandums' AND policyname = 'employee_memorandums_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_memorandums.employee_memorandums_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_memorandums' AND policyname = 'employee_memorandums_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_memorandums.employee_memorandums_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_offenses' AND policyname = 'employee_offenses_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''supervisor''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_offenses.employee_offenses_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_offenses' AND policyname = 'employee_offenses_write')
     IS DISTINCT FROM '(is_active_user() AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text])) | (is_active_user() AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_offenses.employee_offenses_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experience_milestone_awards' AND policyname = 'experience_milestone_awards_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.experience_milestone_awards.experience_milestone_awards_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experience_milestone_awards' AND policyname = 'experience_milestone_awards_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.experience_milestone_awards.experience_milestone_awards_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experience_milestone_awards' AND policyname = 'experience_milestone_awards_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.experience_milestone_awards.experience_milestone_awards_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'experience_milestone_awards' AND policyname = 'experience_milestone_awards_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.experience_milestone_awards.experience_milestone_awards_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'placement_matches' AND policyname = 'placement_matches_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.placement_matches.placement_matches_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'placement_matches' AND policyname = 'placement_matches_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.placement_matches.placement_matches_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'placement_matches' AND policyname = 'placement_matches_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.placement_matches.placement_matches_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'screening_criteria' AND policyname = 'screening_criteria_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.screening_criteria.screening_criteria_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'screening_criteria' AND policyname = 'screening_criteria_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.screening_criteria.screening_criteria_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'screening_criteria' AND policyname = 'screening_criteria_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.screening_criteria.screening_criteria_update'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U2: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U2

-- BEGIN RESTORE U1
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "employee_addresses: admin_delete" ON public."employee_addresses";
  CREATE POLICY "employee_addresses: admin_delete" ON public."employee_addresses"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_addresses: admin_insert" ON public."employee_addresses";
  CREATE POLICY "employee_addresses: admin_insert" ON public."employee_addresses"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_addresses: admin_update" ON public."employee_addresses";
  CREATE POLICY "employee_addresses: admin_update" ON public."employee_addresses"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_contacts: admin_delete" ON public."employee_contacts";
  CREATE POLICY "employee_contacts: admin_delete" ON public."employee_contacts"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_contacts: admin_insert" ON public."employee_contacts";
  CREATE POLICY "employee_contacts: admin_insert" ON public."employee_contacts"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_contacts: admin_update" ON public."employee_contacts";
  CREATE POLICY "employee_contacts: admin_update" ON public."employee_contacts"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_dependents: admin_delete" ON public."employee_dependents";
  CREATE POLICY "employee_dependents: admin_delete" ON public."employee_dependents"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_dependents: admin_insert" ON public."employee_dependents";
  CREATE POLICY "employee_dependents: admin_insert" ON public."employee_dependents"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_dependents: admin_update" ON public."employee_dependents";
  CREATE POLICY "employee_dependents: admin_update" ON public."employee_dependents"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "edr_read" ON public."employee_document_records";
  CREATE POLICY "edr_read" ON public."employee_document_records"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING (((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'supervisor'::text])))) AS "exists")) OR (EXISTS ( SELECT 1
   FROM employees e
  WHERE ((e.id = employee_document_records.employee_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)])))))));

  DROP POLICY IF EXISTS "episodes: admin write" ON public."employee_employment_episodes";
  CREATE POLICY "episodes: admin write" ON public."employee_employment_episodes"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_prior_employment_delete" ON public."employee_prior_employment";
  CREATE POLICY "employee_prior_employment_delete" ON public."employee_prior_employment"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_prior_employment_insert" ON public."employee_prior_employment";
  CREATE POLICY "employee_prior_employment_insert" ON public."employee_prior_employment"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_prior_employment_select" ON public."employee_prior_employment";
  CREATE POLICY "employee_prior_employment_select" ON public."employee_prior_employment"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "employee_prior_employment_update" ON public."employee_prior_employment";
  CREATE POLICY "employee_prior_employment_update" ON public."employee_prior_employment"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_training_entries: admin write" ON public."employee_training_entries";
  CREATE POLICY "employee_training_entries: admin write" ON public."employee_training_entries"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "employee_work_experience_delete" ON public."employee_work_experience";
  CREATE POLICY "employee_work_experience_delete" ON public."employee_work_experience"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_work_experience_insert" ON public."employee_work_experience";
  CREATE POLICY "employee_work_experience_insert" ON public."employee_work_experience"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "employee_work_experience_select" ON public."employee_work_experience";
  CREATE POLICY "employee_work_experience_select" ON public."employee_work_experience"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "employee_work_experience_update" ON public."employee_work_experience";
  CREATE POLICY "employee_work_experience_update" ON public."employee_work_experience"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('employee_addresses', 'employee_addresses: admin_delete', 'DELETE'),
      ('employee_addresses', 'employee_addresses: admin_insert', 'INSERT'),
      ('employee_addresses', 'employee_addresses: admin_update', 'UPDATE'),
      ('employee_addresses', 'employee_addresses: authenticated read', 'SELECT'),
      ('employee_contacts', 'employee_contacts: admin_delete', 'DELETE'),
      ('employee_contacts', 'employee_contacts: admin_insert', 'INSERT'),
      ('employee_contacts', 'employee_contacts: admin_update', 'UPDATE'),
      ('employee_contacts', 'employee_contacts: authenticated read', 'SELECT'),
      ('employee_dependents', 'employee_dependents: admin_delete', 'DELETE'),
      ('employee_dependents', 'employee_dependents: admin_insert', 'INSERT'),
      ('employee_dependents', 'employee_dependents: admin_update', 'UPDATE'),
      ('employee_dependents', 'employee_dependents: authenticated read', 'SELECT'),
      ('employee_document_records', 'edr_read', 'SELECT'),
      ('employee_employment_episodes', 'episodes: admin write', 'ALL'),
      ('employee_employment_episodes', 'episodes: authenticated read', 'SELECT'),
      ('employee_prior_employment', 'employee_prior_employment_delete', 'DELETE'),
      ('employee_prior_employment', 'employee_prior_employment_insert', 'INSERT'),
      ('employee_prior_employment', 'employee_prior_employment_select', 'SELECT'),
      ('employee_prior_employment', 'employee_prior_employment_update', 'UPDATE'),
      ('employee_training_entries', 'employee_training_entries: admin write', 'ALL'),
      ('employee_training_entries', 'employee_training_entries: authenticated read', 'SELECT'),
      ('employee_work_experience', 'employee_work_experience_delete', 'DELETE'),
      ('employee_work_experience', 'employee_work_experience_insert', 'INSERT'),
      ('employee_work_experience', 'employee_work_experience_select', 'SELECT'),
      ('employee_work_experience', 'employee_work_experience_update', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('employee_addresses', 'employee_contacts', 'employee_dependents', 'employee_document_records', 'employee_employment_episodes', 'employee_prior_employment', 'employee_training_entries', 'employee_work_experience'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_addresses' AND policyname = 'employee_addresses: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_addresses.employee_addresses: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_addresses' AND policyname = 'employee_addresses: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_addresses.employee_addresses: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_addresses' AND policyname = 'employee_addresses: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_addresses.employee_addresses: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_contacts' AND policyname = 'employee_contacts: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_contacts.employee_contacts: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_contacts' AND policyname = 'employee_contacts: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_contacts.employee_contacts: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_contacts' AND policyname = 'employee_contacts: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_contacts.employee_contacts: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_dependents' AND policyname = 'employee_dependents: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_dependents.employee_dependents: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_dependents' AND policyname = 'employee_dependents: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_dependents.employee_dependents: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_dependents' AND policyname = 'employee_dependents: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_dependents.employee_dependents: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_document_records' AND policyname = 'edr_read')
     IS DISTINCT FROM '((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''supervisor''::text])))) AS "exists")) OR (EXISTS ( SELECT 1 FROM employees e WHERE ((e.id = employee_document_records.employee_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)])))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_document_records.edr_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_employment_episodes' AND policyname = 'episodes: admin write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_employment_episodes.episodes: admin write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_prior_employment' AND policyname = 'employee_prior_employment_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_prior_employment.employee_prior_employment_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_prior_employment' AND policyname = 'employee_prior_employment_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_prior_employment.employee_prior_employment_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_prior_employment' AND policyname = 'employee_prior_employment_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_prior_employment.employee_prior_employment_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_prior_employment' AND policyname = 'employee_prior_employment_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_prior_employment.employee_prior_employment_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_training_entries' AND policyname = 'employee_training_entries: admin write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_training_entries.employee_training_entries: admin write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_work_experience' AND policyname = 'employee_work_experience_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_work_experience.employee_work_experience_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_work_experience' AND policyname = 'employee_work_experience_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_work_experience.employee_work_experience_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_work_experience' AND policyname = 'employee_work_experience_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_work_experience.employee_work_experience_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_work_experience' AND policyname = 'employee_work_experience_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.employee_work_experience.employee_work_experience_update'::text);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U1: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U1
