-- Restore for admin-tier batch B3A: each section puts its unit's policies back to prod's text
-- from docs/rls/batches/b3a.prod.json (taken 2026-11-17T10:54:42.70008+00:00) and pins that text. Each section is one T1 unit and runs on its own
-- through apply_migration (its DROP sits inside the DO block). Run the sections in the order they appear (newest unit first: U8, U7, U6, U5, U4, U3, U2, U1), which is the order the --unit-state recover list prints.
-- Each section restores PRE-B3A prod text (the pins compare Postgres's deparse); the batch has no A unit, so every section stands alone
-- and the restored text is behaviour-neutral while profiles_elevated_implies_admin holds.
-- On a lock timeout nothing changed: retry after 60 s, at most 3 times, then report.

-- BEGIN RESTORE U8
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "dar_cov_read" ON public."dar_supervisor_coverage";
  CREATE POLICY "dar_cov_read" ON public."dar_supervisor_coverage"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = dar_supervisor_coverage.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1
   FROM employees e
  WHERE ((e.id = dar_supervisor_coverage.covering_employee_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))));

  DROP POLICY IF EXISTS "dar_cov_update" ON public."dar_supervisor_coverage";
  CREATE POLICY "dar_cov_update" ON public."dar_supervisor_coverage"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR ((granted_by_user_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = dar_supervisor_coverage.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))))));

  DROP POLICY IF EXISTS "dar_cov_write" ON public."dar_supervisor_coverage";
  CREATE POLICY "dar_cov_write" ON public."dar_supervisor_coverage"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = dar_supervisor_coverage.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('dar_supervisor_coverage', 'dar_cov_read', 'SELECT'),
      ('dar_supervisor_coverage', 'dar_cov_update', 'UPDATE'),
      ('dar_supervisor_coverage', 'dar_cov_write', 'INSERT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('dar_supervisor_coverage'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = dar_supervisor_coverage.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1 FROM employees e WHERE ((e.id = dar_supervisor_coverage.covering_employee_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_supervisor_coverage.dar_cov_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR ((granted_by_user_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = dar_supervisor_coverage.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_supervisor_coverage.dar_cov_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_write')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = dar_supervisor_coverage.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_supervisor_coverage.dar_cov_write'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('dar_supervisor_coverage'::text, 'dar_cov_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_supervisor_coverage'::text, 'dar_cov_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_supervisor_coverage'::text, 'dar_cov_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U8: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U8

-- BEGIN RESTORE U7
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "dar_entries_select_scoped" ON public."dar_entries";
  CREATE POLICY "dar_entries_select_scoped" ON public."dar_entries"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = dar_entries.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1
   FROM (dar_supervisor_coverage cov
     JOIN employees e ON ((e.id = cov.covering_employee_id)))
  WHERE ((cov.detachment_id = dar_entries.detachment_id) AND ((dar_entries.work_date >= cov.covering_from) AND (dar_entries.work_date <= cov.covering_until)) AND (cov.revoked_at IS NULL) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))));

  DROP POLICY IF EXISTS "dar_entries_write_admin" ON public."dar_entries";
  CREATE POLICY "dar_entries_write_admin" ON public."dar_entries"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('dar_entries', 'dar_entries_insert_supervisor_or_coverage', 'INSERT'),
      ('dar_entries', 'dar_entries_select_scoped', 'SELECT'),
      ('dar_entries', 'dar_entries_update_supervisor_or_coverage', 'UPDATE'),
      ('dar_entries', 'dar_entries_write_admin', 'ALL')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('dar_entries'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_entries' AND policyname = 'dar_entries_select_scoped')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = dar_entries.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1 FROM (dar_supervisor_coverage cov JOIN employees e ON ((e.id = cov.covering_employee_id))) WHERE ((cov.detachment_id = dar_entries.detachment_id) AND ((dar_entries.work_date >= cov.covering_from) AND (dar_entries.work_date <= cov.covering_until)) AND (cov.revoked_at IS NULL) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_entries.dar_entries_select_scoped'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_entries' AND policyname = 'dar_entries_write_admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_entries.dar_entries_write_admin'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('dar_entries'::text, 'dar_entries_select_scoped'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_entries'::text, 'dar_entries_write_admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U7: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U7

-- BEGIN RESTORE U6
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "sa_soundoffs: read own or admin" ON public."sa_soundoffs";
  CREATE POLICY "sa_soundoffs: read own or admin" ON public."sa_soundoffs"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (sa_id IN ( SELECT e.id
   FROM employees e
  WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'supervisor'::text]))));

  DROP POLICY IF EXISTS "sa_soundoffs: submitter or admin delete" ON public."sa_soundoffs";
  CREATE POLICY "sa_soundoffs: submitter or admin delete" ON public."sa_soundoffs"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))));

  DROP POLICY IF EXISTS "sa_soundoffs: submitter or admin update" ON public."sa_soundoffs";
  CREATE POLICY "sa_soundoffs: submitter or admin update" ON public."sa_soundoffs"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('sa_soundoffs', 'sa_soundoffs: read own or admin', 'SELECT'),
      ('sa_soundoffs', 'sa_soundoffs: sa insert', 'INSERT'),
      ('sa_soundoffs', 'sa_soundoffs: submitter or admin delete', 'DELETE'),
      ('sa_soundoffs', 'sa_soundoffs: submitter or admin update', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('sa_soundoffs'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND policyname = 'sa_soundoffs: read own or admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text, ''supervisor''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_soundoffs.sa_soundoffs: read own or admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND policyname = 'sa_soundoffs: submitter or admin delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_soundoffs.sa_soundoffs: submitter or admin delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND policyname = 'sa_soundoffs: submitter or admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))) | (( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])))' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_soundoffs.sa_soundoffs: submitter or admin update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('sa_soundoffs'::text, 'sa_soundoffs: read own or admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_soundoffs'::text, 'sa_soundoffs: submitter or admin delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_soundoffs'::text, 'sa_soundoffs: submitter or admin update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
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

  DROP POLICY IF EXISTS "kpi_daily_snapshots_admin_read" ON public."kpi_daily_snapshots";
  CREATE POLICY "kpi_daily_snapshots_admin_read" ON public."kpi_daily_snapshots"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (('admin'::text = ANY (profiles.roles)) OR ('super_admin'::text = ANY (profiles.roles)) OR ('department_manager'::text = ANY (profiles.roles))))
 LIMIT 1))));

  DROP POLICY IF EXISTS "sa_dmc_override: delete own or admin, unlocked" ON public."sa_payroll_cell_overrides";
  CREATE POLICY "sa_dmc_override: delete own or admin, unlocked" ON public."sa_payroll_cell_overrides"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (payroll_dmc_id IN ( SELECT d.id
   FROM sa_payroll_dmcs d
  WHERE ((NOT ((d.review_status = 'approved'::text) OR ((d.review_status = 'pending'::text) AND (d.submitted_at IS NOT NULL)))) AND ((d.sa_id IN ( SELECT e.id
           FROM employees e
          WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
           FROM profiles
          WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])))))));

  DROP POLICY IF EXISTS "sa_dmc_override: insert own or admin, unlocked" ON public."sa_payroll_cell_overrides";
  CREATE POLICY "sa_dmc_override: insert own or admin, unlocked" ON public."sa_payroll_cell_overrides"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (edited_by = ( SELECT auth.uid() AS uid)) AND (payroll_dmc_id IN ( SELECT d.id
   FROM sa_payroll_dmcs d
  WHERE ((NOT ((d.review_status = 'approved'::text) OR ((d.review_status = 'pending'::text) AND (d.submitted_at IS NOT NULL)))) AND ((d.sa_id IN ( SELECT e.id
           FROM employees e
          WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
           FROM profiles
          WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])))))));

  DROP POLICY IF EXISTS "sa_dmc_override: read own or admin" ON public."sa_payroll_cell_overrides";
  CREATE POLICY "sa_dmc_override: read own or admin" ON public."sa_payroll_cell_overrides"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((payroll_dmc_id IN ( SELECT d.id
   FROM sa_payroll_dmcs d
  WHERE (d.sa_id IN ( SELECT e.id
           FROM employees e
          WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text]))));

  DROP POLICY IF EXISTS "sa_dmc: admin delete" ON public."sa_payroll_dmcs";
  CREATE POLICY "sa_dmc: admin delete" ON public."sa_payroll_dmcs"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "sa_dmc: insert own or admin" ON public."sa_payroll_dmcs";
  CREATE POLICY "sa_dmc: insert own or admin" ON public."sa_payroll_dmcs"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id
   FROM employees e
  WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text]))));

  DROP POLICY IF EXISTS "sa_dmc: read own or admin" ON public."sa_payroll_dmcs";
  CREATE POLICY "sa_dmc: read own or admin" ON public."sa_payroll_dmcs"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id
   FROM employees e
  WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text]))));

  DROP POLICY IF EXISTS "sa_dmc: update own or admin" ON public."sa_payroll_dmcs";
  CREATE POLICY "sa_dmc: update own or admin" ON public."sa_payroll_dmcs"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id
   FROM employees e
  WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text]))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id
   FROM employees e
  WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text]))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('kpi_daily_snapshots', 'kpi_daily_snapshots_admin_read', 'SELECT'),
      ('sa_payroll_cell_overrides', 'sa_dmc_override: delete own or admin, unlocked', 'DELETE'),
      ('sa_payroll_cell_overrides', 'sa_dmc_override: insert own or admin, unlocked', 'INSERT'),
      ('sa_payroll_cell_overrides', 'sa_dmc_override: read own or admin', 'SELECT'),
      ('sa_payroll_dmcs', 'sa_dmc: admin delete', 'DELETE'),
      ('sa_payroll_dmcs', 'sa_dmc: insert own or admin', 'INSERT'),
      ('sa_payroll_dmcs', 'sa_dmc: read own or admin', 'SELECT'),
      ('sa_payroll_dmcs', 'sa_dmc: update own or admin', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('kpi_daily_snapshots', 'sa_payroll_cell_overrides', 'sa_payroll_dmcs'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'kpi_daily_snapshots' AND policyname = 'kpi_daily_snapshots_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ((''admin''::text = ANY (profiles.roles)) OR (''super_admin''::text = ANY (profiles.roles)) OR (''department_manager''::text = ANY (profiles.roles)))) LIMIT 1))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.kpi_daily_snapshots.kpi_daily_snapshots_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_cell_overrides' AND policyname = 'sa_dmc_override: delete own or admin, unlocked')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (payroll_dmc_id IN ( SELECT d.id FROM sa_payroll_dmcs d WHERE ((NOT ((d.review_status = ''approved''::text) OR ((d.review_status = ''pending''::text) AND (d.submitted_at IS NOT NULL)))) AND ((d.sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text])))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_cell_overrides.sa_dmc_override: delete own or admin, unlocked'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_cell_overrides' AND policyname = 'sa_dmc_override: insert own or admin, unlocked')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (edited_by = ( SELECT auth.uid() AS uid)) AND (payroll_dmc_id IN ( SELECT d.id FROM sa_payroll_dmcs d WHERE ((NOT ((d.review_status = ''approved''::text) OR ((d.review_status = ''pending''::text) AND (d.submitted_at IS NOT NULL)))) AND ((d.sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text]))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_cell_overrides.sa_dmc_override: insert own or admin, unlocked'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_cell_overrides' AND policyname = 'sa_dmc_override: read own or admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((payroll_dmc_id IN ( SELECT d.id FROM sa_payroll_dmcs d WHERE (d.sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_cell_overrides.sa_dmc_override: read own or admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_dmcs' AND policyname = 'sa_dmc: admin delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_dmcs.sa_dmc: admin delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_dmcs' AND policyname = 'sa_dmc: insert own or admin')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text])))' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_dmcs.sa_dmc: insert own or admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_dmcs' AND policyname = 'sa_dmc: read own or admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_dmcs.sa_dmc: read own or admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_dmcs' AND policyname = 'sa_dmc: update own or admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text]))) | (( SELECT is_active_user() AS is_active_user) AND ((sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text])))' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_payroll_dmcs.sa_dmc: update own or admin'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('kpi_daily_snapshots'::text, 'kpi_daily_snapshots_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_cell_overrides'::text, 'sa_dmc_override: delete own or admin, unlocked'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_cell_overrides'::text, 'sa_dmc_override: insert own or admin, unlocked'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_cell_overrides'::text, 'sa_dmc_override: read own or admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_dmcs'::text, 'sa_dmc: admin delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_dmcs'::text, 'sa_dmc: insert own or admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_dmcs'::text, 'sa_dmc: read own or admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_payroll_dmcs'::text, 'sa_dmc: update own or admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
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

  DROP POLICY IF EXISTS "nctl: admin_delete" ON public."non_conforming_tag_labels";
  CREATE POLICY "nctl: admin_delete" ON public."non_conforming_tag_labels"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "nctl: admin_insert" ON public."non_conforming_tag_labels";
  CREATE POLICY "nctl: admin_insert" ON public."non_conforming_tag_labels"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "nctl: admin_update" ON public."non_conforming_tag_labels";
  CREATE POLICY "nctl: admin_update" ON public."non_conforming_tag_labels"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "nct: admin_delete" ON public."non_conforming_tags";
  CREATE POLICY "nct: admin_delete" ON public."non_conforming_tags"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "nct: admin_insert" ON public."non_conforming_tags";
  CREATE POLICY "nct: admin_insert" ON public."non_conforming_tags"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "nct: admin_update" ON public."non_conforming_tags";
  CREATE POLICY "nct: admin_update" ON public."non_conforming_tags"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('non_conforming_tag_labels', 'nctl: admin_delete', 'DELETE'),
      ('non_conforming_tag_labels', 'nctl: admin_insert', 'INSERT'),
      ('non_conforming_tag_labels', 'nctl: admin_update', 'UPDATE'),
      ('non_conforming_tag_labels', 'nctl: authenticated read', 'SELECT'),
      ('non_conforming_tags', 'nct: admin_delete', 'DELETE'),
      ('non_conforming_tags', 'nct: admin_insert', 'INSERT'),
      ('non_conforming_tags', 'nct: admin_update', 'UPDATE'),
      ('non_conforming_tags', 'nct: authenticated read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('non_conforming_tag_labels', 'non_conforming_tags'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'non_conforming_tag_labels' AND policyname = 'nctl: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.non_conforming_tag_labels.nctl: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'non_conforming_tag_labels' AND policyname = 'nctl: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.non_conforming_tag_labels.nctl: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'non_conforming_tag_labels' AND policyname = 'nctl: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.non_conforming_tag_labels.nctl: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'non_conforming_tags' AND policyname = 'nct: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.non_conforming_tags.nct: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'non_conforming_tags' AND policyname = 'nct: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.non_conforming_tags.nct: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'non_conforming_tags' AND policyname = 'nct: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.non_conforming_tags.nct: admin_update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('non_conforming_tag_labels'::text, 'nctl: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('non_conforming_tag_labels'::text, 'nctl: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('non_conforming_tag_labels'::text, 'nctl: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('non_conforming_tags'::text, 'nct: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('non_conforming_tags'::text, 'nct: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('non_conforming_tags'::text, 'nct: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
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

  DROP POLICY IF EXISTS "beyond_12: read own or higher" ON public."beyond_12_hours";
  CREATE POLICY "beyond_12: read own or higher" ON public."beyond_12_hours"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))));

  DROP POLICY IF EXISTS "dtr_conflict_resolutions_admin_read" ON public."dtr_conflict_resolutions";
  CREATE POLICY "dtr_conflict_resolutions_admin_read" ON public."dtr_conflict_resolutions"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "dtr_source_conflicts_admin_read" ON public."dtr_source_conflicts";
  CREATE POLICY "dtr_source_conflicts_admin_read" ON public."dtr_source_conflicts"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "duty_ext: read own or higher" ON public."duty_extensions";
  CREATE POLICY "duty_ext: read own or higher" ON public."duty_extensions"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))));

  DROP POLICY IF EXISTS "duty_ext: sa admin update" ON public."duty_extensions";
  CREATE POLICY "duty_ext: sa admin update" ON public."duty_extensions"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "guard_fatigue_alerts_admin_read" ON public."guard_fatigue_alerts";
  CREATE POLICY "guard_fatigue_alerts_admin_read" ON public."guard_fatigue_alerts"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "undertime: read own or higher" ON public."undertime_reports";
  CREATE POLICY "undertime: read own or higher" ON public."undertime_reports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))));

  DROP POLICY IF EXISTS "undertime: sa admin update" ON public."undertime_reports";
  CREATE POLICY "undertime: sa admin update" ON public."undertime_reports"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('beyond_12_hours', 'beyond_12: read own or higher', 'SELECT'),
      ('dtr_conflict_resolutions', 'dtr_conflict_resolutions_admin_read', 'SELECT'),
      ('dtr_source_conflicts', 'dtr_source_conflicts_admin_read', 'SELECT'),
      ('duty_extensions', 'duty_ext: guard insert', 'INSERT'),
      ('duty_extensions', 'duty_ext: read own or higher', 'SELECT'),
      ('duty_extensions', 'duty_ext: sa admin update', 'UPDATE'),
      ('guard_fatigue_alerts', 'guard_fatigue_alerts_admin_read', 'SELECT'),
      ('undertime_reports', 'undertime: guard insert', 'INSERT'),
      ('undertime_reports', 'undertime: read own or higher', 'SELECT'),
      ('undertime_reports', 'undertime: sa admin update', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('beyond_12_hours', 'dtr_conflict_resolutions', 'dtr_source_conflicts', 'duty_extensions', 'guard_fatigue_alerts', 'undertime_reports'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'beyond_12_hours' AND policyname = 'beyond_12: read own or higher')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.beyond_12_hours.beyond_12: read own or higher'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dtr_conflict_resolutions' AND policyname = 'dtr_conflict_resolutions_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dtr_conflict_resolutions.dtr_conflict_resolutions_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dtr_source_conflicts' AND policyname = 'dtr_source_conflicts_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dtr_source_conflicts.dtr_source_conflicts_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'duty_extensions' AND policyname = 'duty_ext: read own or higher')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.duty_extensions.duty_ext: read own or higher'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'duty_extensions' AND policyname = 'duty_ext: sa admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.duty_extensions.duty_ext: sa admin update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_fatigue_alerts' AND policyname = 'guard_fatigue_alerts_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_fatigue_alerts.guard_fatigue_alerts_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'undertime_reports' AND policyname = 'undertime: read own or higher')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.undertime_reports.undertime: read own or higher'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'undertime_reports' AND policyname = 'undertime: sa admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.undertime_reports.undertime: sa admin update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('beyond_12_hours'::text, 'beyond_12: read own or higher'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dtr_conflict_resolutions'::text, 'dtr_conflict_resolutions_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dtr_source_conflicts'::text, 'dtr_source_conflicts_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('duty_extensions'::text, 'duty_ext: read own or higher'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('duty_extensions'::text, 'duty_ext: sa admin update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_fatigue_alerts'::text, 'guard_fatigue_alerts_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('undertime_reports'::text, 'undertime: read own or higher'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('undertime_reports'::text, 'undertime: sa admin update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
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

  DROP POLICY IF EXISTS "dar_escalations_admin_all" ON public."dar_escalations";
  CREATE POLICY "dar_escalations_admin_all" ON public."dar_escalations"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "dar_handover_notes_select_scoped" ON public."dar_handover_notes";
  CREATE POLICY "dar_handover_notes_select_scoped" ON public."dar_handover_notes"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = dar_handover_notes.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1
   FROM (dar_supervisor_coverage cov
     JOIN employees e ON ((e.id = cov.covering_employee_id)))
  WHERE ((cov.detachment_id = dar_handover_notes.detachment_id) AND ((dar_handover_notes.work_date >= cov.covering_from) AND (dar_handover_notes.work_date <= cov.covering_until)) AND (cov.revoked_at IS NULL) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))));

  DROP POLICY IF EXISTS "dar_handover_notes_write_admin" ON public."dar_handover_notes";
  CREATE POLICY "dar_handover_notes_write_admin" ON public."dar_handover_notes"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "dar_status_codes_admin_write" ON public."dar_status_codes";
  CREATE POLICY "dar_status_codes_admin_write" ON public."dar_status_codes"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "dar_templates_admin_write" ON public."dar_templates";
  CREATE POLICY "dar_templates_admin_write" ON public."dar_templates"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "dar_templates_select_supervisor_or_admin" ON public."dar_templates";
  CREATE POLICY "dar_templates_select_supervisor_or_admin" ON public."dar_templates"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = dar_templates.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('dar_escalations', 'dar_escalations_admin_all', 'ALL'),
      ('dar_handover_notes', 'dar_handover_notes_delete_supervisor_or_coverage', 'DELETE'),
      ('dar_handover_notes', 'dar_handover_notes_insert_supervisor_or_coverage', 'INSERT'),
      ('dar_handover_notes', 'dar_handover_notes_select_scoped', 'SELECT'),
      ('dar_handover_notes', 'dar_handover_notes_update_supervisor_or_coverage', 'UPDATE'),
      ('dar_handover_notes', 'dar_handover_notes_write_admin', 'ALL'),
      ('dar_status_codes', 'dar_status_codes_admin_write', 'ALL'),
      ('dar_status_codes', 'dar_status_codes_read_all', 'SELECT'),
      ('dar_templates', 'dar_templates_admin_write', 'ALL'),
      ('dar_templates', 'dar_templates_select_supervisor_or_admin', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('dar_escalations', 'dar_handover_notes', 'dar_status_codes', 'dar_templates'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_escalations' AND policyname = 'dar_escalations_admin_all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_escalations.dar_escalations_admin_all'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_handover_notes' AND policyname = 'dar_handover_notes_select_scoped')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = dar_handover_notes.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1 FROM (dar_supervisor_coverage cov JOIN employees e ON ((e.id = cov.covering_employee_id))) WHERE ((cov.detachment_id = dar_handover_notes.detachment_id) AND ((dar_handover_notes.work_date >= cov.covering_from) AND (dar_handover_notes.work_date <= cov.covering_until)) AND (cov.revoked_at IS NULL) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_handover_notes.dar_handover_notes_select_scoped'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_handover_notes' AND policyname = 'dar_handover_notes_write_admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_handover_notes.dar_handover_notes_write_admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_status_codes' AND policyname = 'dar_status_codes_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_status_codes.dar_status_codes_admin_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_templates' AND policyname = 'dar_templates_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_templates.dar_templates_admin_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_templates' AND policyname = 'dar_templates_select_supervisor_or_admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = dar_templates.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.dar_templates.dar_templates_select_supervisor_or_admin'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('dar_escalations'::text, 'dar_escalations_admin_all'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_handover_notes'::text, 'dar_handover_notes_select_scoped'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_handover_notes'::text, 'dar_handover_notes_write_admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_status_codes'::text, 'dar_status_codes_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_templates'::text, 'dar_templates_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('dar_templates'::text, 'dar_templates_select_supervisor_or_admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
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

  DROP POLICY IF EXISTS "biometric_import_batches_admin_read" ON public."biometric_import_batches";
  CREATE POLICY "biometric_import_batches_admin_read" ON public."biometric_import_batches"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "biometric_import_batches_admin_write" ON public."biometric_import_batches";
  CREATE POLICY "biometric_import_batches_admin_write" ON public."biometric_import_batches"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "biometric_scan_events_admin_read" ON public."biometric_scan_events";
  CREATE POLICY "biometric_scan_events_admin_read" ON public."biometric_scan_events"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "biometric_scan_events_admin_write" ON public."biometric_scan_events";
  CREATE POLICY "biometric_scan_events_admin_write" ON public."biometric_scan_events"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "biometric_scans_admin_read" ON public."biometric_scans";
  CREATE POLICY "biometric_scans_admin_read" ON public."biometric_scans"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "biometric_scans_admin_write" ON public."biometric_scans";
  CREATE POLICY "biometric_scans_admin_write" ON public."biometric_scans"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "biometric_unmapped_scans_admin_read" ON public."biometric_unmapped_scans";
  CREATE POLICY "biometric_unmapped_scans_admin_read" ON public."biometric_unmapped_scans"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "biometric_unmapped_scans_admin_write" ON public."biometric_unmapped_scans";
  CREATE POLICY "biometric_unmapped_scans_admin_write" ON public."biometric_unmapped_scans"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "biometric_violations_admin_read" ON public."biometric_violations";
  CREATE POLICY "biometric_violations_admin_read" ON public."biometric_violations"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1
           FROM profiles p
          WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))) AS "exists")));

  DROP POLICY IF EXISTS "biometric_violations_admin_write" ON public."biometric_violations";
  CREATE POLICY "biometric_violations_admin_write" ON public."biometric_violations"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('biometric_import_batches', 'biometric_import_batches_admin_read', 'SELECT'),
      ('biometric_import_batches', 'biometric_import_batches_admin_write', 'ALL'),
      ('biometric_import_batches', 'biometric_import_batches_supervisor_read', 'SELECT'),
      ('biometric_scan_events', 'biometric_scan_events_admin_read', 'SELECT'),
      ('biometric_scan_events', 'biometric_scan_events_admin_write', 'ALL'),
      ('biometric_scan_events', 'biometric_scan_events_supervisor_read', 'SELECT'),
      ('biometric_scans', 'biometric_scans_admin_read', 'SELECT'),
      ('biometric_scans', 'biometric_scans_admin_write', 'ALL'),
      ('biometric_unmapped_scans', 'biometric_unmapped_scans_admin_read', 'SELECT'),
      ('biometric_unmapped_scans', 'biometric_unmapped_scans_admin_write', 'ALL'),
      ('biometric_violations', 'biometric_violations_admin_read', 'SELECT'),
      ('biometric_violations', 'biometric_violations_admin_write', 'ALL'),
      ('biometric_violations', 'biometric_violations_supervisor_read', 'SELECT'),
      ('biometric_violations', 'biometric_violations_supervisor_respond', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('biometric_import_batches', 'biometric_scan_events', 'biometric_scans', 'biometric_unmapped_scans', 'biometric_violations'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_import_batches' AND policyname = 'biometric_import_batches_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_import_batches.biometric_import_batches_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_import_batches' AND policyname = 'biometric_import_batches_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_import_batches.biometric_import_batches_admin_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_scan_events' AND policyname = 'biometric_scan_events_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_scan_events.biometric_scan_events_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_scan_events' AND policyname = 'biometric_scan_events_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_scan_events.biometric_scan_events_admin_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_scans' AND policyname = 'biometric_scans_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_scans.biometric_scans_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_scans' AND policyname = 'biometric_scans_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_scans.biometric_scans_admin_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_unmapped_scans' AND policyname = 'biometric_unmapped_scans_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_unmapped_scans.biometric_unmapped_scans_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_unmapped_scans' AND policyname = 'biometric_unmapped_scans_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_unmapped_scans.biometric_unmapped_scans_admin_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_violations' AND policyname = 'biometric_violations_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) AS "exists")) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_violations.biometric_violations_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'biometric_violations' AND policyname = 'biometric_violations_admin_write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.biometric_violations.biometric_violations_admin_write'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('biometric_import_batches'::text, 'biometric_import_batches_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_import_batches'::text, 'biometric_import_batches_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_scan_events'::text, 'biometric_scan_events_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_scan_events'::text, 'biometric_scan_events_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_scans'::text, 'biometric_scans_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_scans'::text, 'biometric_scans_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_unmapped_scans'::text, 'biometric_unmapped_scans_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_unmapped_scans'::text, 'biometric_unmapped_scans_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_violations'::text, 'biometric_violations_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('biometric_violations'::text, 'biometric_violations_admin_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U1: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U1
