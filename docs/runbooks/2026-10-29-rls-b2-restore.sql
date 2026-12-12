-- Restore for admin-tier batch B2: each section puts its unit's policies back to prod's text
-- from docs/rls/batches/b2.prod.json (taken 2026-10-29T08:31:50.918655+00:00) and pins that text. Each section is one T1 unit and runs on its own
-- through apply_migration (its DROP sits inside the DO block). Run the sections in the order they appear, which is the order the --unit-state recover list prints: the A unit(s) first (A2), then the B units sharing policies with them (U5, U3, U2), then the remaining B units, newest first (U7, U6, U4, U1).
-- Each section restores PRE-B2 prod text (the pins compare Postgres's deparse), so an A unit's section also returns the
-- policies it shares with a B unit to their literal-admin text: behaviour-neutral while profiles_elevated_implies_admin holds.
-- A2 shares 11 policies with U2, U3, U5: public.detachment_ddos.detachment_ddos_read, public.detachment_ddos.detachment_ddos_write, public.detachment_shift_audit.admin_select, public.ddo_bulk_runs.ddo_bulk_runs_read, public.ddo_bulk_runs.ddo_bulk_runs_write, public.ddo_regen_requests.ddo_regen_requests_admin_update, public.ddo_regen_requests.ddo_regen_requests_insert, public.ddo_regen_requests.ddo_regen_requests_read, public.idof_import_aliases.idof_import_aliases_read, public.idof_import_runs.idof_import_runs_read, public.mcdo_store_imports.mcdo_store_imports_read.
-- A restore of A2 must be followed by a restore of the B unit(s) it shares policies with (U2, U3, U5), so those tables are wholly pre-batch; any restored state = do not merge, start again from the apply step in a later window.
-- On a lock timeout nothing changed: retry after 60 s, at most 3 times, then report.

-- BEGIN RESTORE A2
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "ddo_bulk_runs_read" ON public."ddo_bulk_runs";
  CREATE POLICY "ddo_bulk_runs_read" ON public."ddo_bulk_runs"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "ddo_bulk_runs_write" ON public."ddo_bulk_runs";
  CREATE POLICY "ddo_bulk_runs_write" ON public."ddo_bulk_runs"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))
      WITH CHECK ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "ddo_regen_requests_admin_update" ON public."ddo_regen_requests";
  CREATE POLICY "ddo_regen_requests_admin_update" ON public."ddo_regen_requests"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))
      WITH CHECK ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "ddo_regen_requests_insert" ON public."ddo_regen_requests";
  CREATE POLICY "ddo_regen_requests_insert" ON public."ddo_regen_requests"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK (((requested_by = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text]))))));

  DROP POLICY IF EXISTS "ddo_regen_requests_read" ON public."ddo_regen_requests";
  CREATE POLICY "ddo_regen_requests_read" ON public."ddo_regen_requests"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text])))));

  DROP POLICY IF EXISTS "detachment_ddos_read" ON public."detachment_ddos";
  CREATE POLICY "detachment_ddos_read" ON public."detachment_ddos"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text])))));

  DROP POLICY IF EXISTS "detachment_ddos_write" ON public."detachment_ddos";
  CREATE POLICY "detachment_ddos_write" ON public."detachment_ddos"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))
      WITH CHECK ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "admin_select" ON public."detachment_shift_audit";
  CREATE POLICY "admin_select" ON public."detachment_shift_audit"
      AS PERMISSIVE FOR SELECT TO public
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles))))));

  DROP POLICY IF EXISTS "idof_import_aliases_read" ON public."idof_import_aliases";
  CREATE POLICY "idof_import_aliases_read" ON public."idof_import_aliases"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "idof_import_runs_read" ON public."idof_import_runs";
  CREATE POLICY "idof_import_runs_read" ON public."idof_import_runs"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "mcdo_store_imports_read" ON public."mcdo_store_imports";
  CREATE POLICY "mcdo_store_imports_read" ON public."mcdo_store_imports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('ddo_bulk_runs', 'ddo_bulk_runs_read', 'SELECT'),
      ('ddo_bulk_runs', 'ddo_bulk_runs_write', 'ALL'),
      ('ddo_regen_requests', 'ddo_regen_requests_admin_update', 'UPDATE'),
      ('ddo_regen_requests', 'ddo_regen_requests_insert', 'INSERT'),
      ('ddo_regen_requests', 'ddo_regen_requests_read', 'SELECT'),
      ('detachment_ddos', 'detachment_ddos_read', 'SELECT'),
      ('detachment_ddos', 'detachment_ddos_write', 'ALL'),
      ('detachment_shift_audit', 'admin_select', 'SELECT'),
      ('idof_import_aliases', 'idof_import_aliases_read', 'SELECT'),
      ('idof_import_runs', 'idof_import_runs_read', 'SELECT'),
      ('mcdo_store_imports', 'mcdo_store_imports_read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('ddo_bulk_runs', 'ddo_regen_requests', 'detachment_ddos', 'detachment_shift_audit', 'idof_import_aliases', 'idof_import_runs', 'mcdo_store_imports'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_bulk_runs' AND policyname = 'ddo_bulk_runs_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_bulk_runs.ddo_bulk_runs_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_bulk_runs' AND policyname = 'ddo_bulk_runs_write')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_bulk_runs.ddo_bulk_runs_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_regen_requests' AND policyname = 'ddo_regen_requests_admin_update')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_regen_requests.ddo_regen_requests_admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_regen_requests' AND policyname = 'ddo_regen_requests_insert')
     IS DISTINCT FROM ' | ((requested_by = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY[''admin''::text, ''supervisor''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_regen_requests.ddo_regen_requests_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_regen_requests' AND policyname = 'ddo_regen_requests_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY[''admin''::text, ''supervisor''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_regen_requests.ddo_regen_requests_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_ddos' AND policyname = 'detachment_ddos_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY[''admin''::text, ''supervisor''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_ddos.detachment_ddos_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_ddos' AND policyname = 'detachment_ddos_write')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_ddos.detachment_ddos_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_audit' AND policyname = 'admin_select')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_shift_audit.admin_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_import_aliases' AND policyname = 'idof_import_aliases_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_import_aliases.idof_import_aliases_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_import_runs' AND policyname = 'idof_import_runs_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_import_runs.idof_import_runs_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mcdo_store_imports' AND policyname = 'mcdo_store_imports_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.mcdo_store_imports.mcdo_store_imports_read'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('ddo_bulk_runs'::text, 'ddo_bulk_runs_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_bulk_runs'::text, 'ddo_bulk_runs_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_regen_requests'::text, 'ddo_regen_requests_admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_regen_requests'::text, 'ddo_regen_requests_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_regen_requests'::text, 'ddo_regen_requests_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_ddos'::text, 'detachment_ddos_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_ddos'::text, 'detachment_ddos_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_shift_audit'::text, 'admin_select'::text, 'PERMISSIVE'::text, ARRAY['public']::text[]),
      ('idof_import_aliases'::text, 'idof_import_aliases_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('idof_import_runs'::text, 'idof_import_runs_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('mcdo_store_imports'::text, 'mcdo_store_imports_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore A2: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE A2

-- BEGIN RESTORE U5
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "ddo_bulk_runs_read" ON public."ddo_bulk_runs";
  CREATE POLICY "ddo_bulk_runs_read" ON public."ddo_bulk_runs"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "ddo_bulk_runs_write" ON public."ddo_bulk_runs";
  CREATE POLICY "ddo_bulk_runs_write" ON public."ddo_bulk_runs"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))
      WITH CHECK ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "ddo_regen_requests_admin_update" ON public."ddo_regen_requests";
  CREATE POLICY "ddo_regen_requests_admin_update" ON public."ddo_regen_requests"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))
      WITH CHECK ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "ddo_regen_requests_insert" ON public."ddo_regen_requests";
  CREATE POLICY "ddo_regen_requests_insert" ON public."ddo_regen_requests"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK (((requested_by = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text]))))));

  DROP POLICY IF EXISTS "ddo_regen_requests_read" ON public."ddo_regen_requests";
  CREATE POLICY "ddo_regen_requests_read" ON public."ddo_regen_requests"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text])))));

  DROP POLICY IF EXISTS "idof_admin_delete" ON public."idof_entries";
  CREATE POLICY "idof_admin_delete" ON public."idof_entries"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "idof_admin_insert" ON public."idof_entries";
  CREATE POLICY "idof_admin_insert" ON public."idof_entries"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "idof_admin_update" ON public."idof_entries";
  CREATE POLICY "idof_admin_update" ON public."idof_entries"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "idof_import_aliases_read" ON public."idof_import_aliases";
  CREATE POLICY "idof_import_aliases_read" ON public."idof_import_aliases"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "idof_import_runs_read" ON public."idof_import_runs";
  CREATE POLICY "idof_import_runs_read" ON public."idof_import_runs"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "mcdo_store_imports_read" ON public."mcdo_store_imports";
  CREATE POLICY "mcdo_store_imports_read" ON public."mcdo_store_imports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text])))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('ddo_bulk_runs', 'ddo_bulk_runs_read', 'SELECT'),
      ('ddo_bulk_runs', 'ddo_bulk_runs_write', 'ALL'),
      ('ddo_regen_requests', 'ddo_regen_requests_admin_update', 'UPDATE'),
      ('ddo_regen_requests', 'ddo_regen_requests_insert', 'INSERT'),
      ('ddo_regen_requests', 'ddo_regen_requests_read', 'SELECT'),
      ('idof_entries', 'idof_admin_delete', 'DELETE'),
      ('idof_entries', 'idof_admin_insert', 'INSERT'),
      ('idof_entries', 'idof_admin_update', 'UPDATE'),
      ('idof_entries', 'idof_read_all', 'SELECT'),
      ('idof_import_aliases', 'idof_import_aliases_read', 'SELECT'),
      ('idof_import_runs', 'idof_import_runs_read', 'SELECT'),
      ('mcdo_store_imports', 'mcdo_store_imports_read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('ddo_bulk_runs', 'ddo_regen_requests', 'idof_entries', 'idof_import_aliases', 'idof_import_runs', 'mcdo_store_imports'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_bulk_runs' AND policyname = 'ddo_bulk_runs_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_bulk_runs.ddo_bulk_runs_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_bulk_runs' AND policyname = 'ddo_bulk_runs_write')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_bulk_runs.ddo_bulk_runs_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_regen_requests' AND policyname = 'ddo_regen_requests_admin_update')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_regen_requests.ddo_regen_requests_admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_regen_requests' AND policyname = 'ddo_regen_requests_insert')
     IS DISTINCT FROM ' | ((requested_by = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY[''admin''::text, ''supervisor''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_regen_requests.ddo_regen_requests_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ddo_regen_requests' AND policyname = 'ddo_regen_requests_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY[''admin''::text, ''supervisor''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.ddo_regen_requests.ddo_regen_requests_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_entries' AND policyname = 'idof_admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_entries.idof_admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_entries' AND policyname = 'idof_admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_entries.idof_admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_entries' AND policyname = 'idof_admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_entries.idof_admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_import_aliases' AND policyname = 'idof_import_aliases_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_import_aliases.idof_import_aliases_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'idof_import_runs' AND policyname = 'idof_import_runs_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.idof_import_runs.idof_import_runs_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mcdo_store_imports' AND policyname = 'mcdo_store_imports_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.mcdo_store_imports.mcdo_store_imports_read'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('ddo_bulk_runs'::text, 'ddo_bulk_runs_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_bulk_runs'::text, 'ddo_bulk_runs_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_regen_requests'::text, 'ddo_regen_requests_admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_regen_requests'::text, 'ddo_regen_requests_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('ddo_regen_requests'::text, 'ddo_regen_requests_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('idof_entries'::text, 'idof_admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('idof_entries'::text, 'idof_admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('idof_entries'::text, 'idof_admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('idof_import_aliases'::text, 'idof_import_aliases_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('idof_import_runs'::text, 'idof_import_runs_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('mcdo_store_imports'::text, 'mcdo_store_imports_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U5: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U5

-- BEGIN RESTORE U3
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "demand_snapshots: admin/supervisor write" ON public."demand_snapshots";
  CREATE POLICY "demand_snapshots: admin/supervisor write" ON public."demand_snapshots"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'supervisor'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'supervisor'::text])));

  DROP POLICY IF EXISTS "drs_write_admin" ON public."detachment_roster_snapshots";
  CREATE POLICY "drs_write_admin" ON public."detachment_roster_snapshots"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "admin_select" ON public."detachment_shift_audit";
  CREATE POLICY "admin_select" ON public."detachment_shift_audit"
      AS PERMISSIVE FOR SELECT TO public
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles))))));

  DROP POLICY IF EXISTS "admin_update" ON public."detachment_shift_change_requests";
  CREATE POLICY "admin_update" ON public."detachment_shift_change_requests"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "sa_or_admin_insert" ON public."detachment_shift_change_requests";
  CREATE POLICY "sa_or_admin_insert" ON public."detachment_shift_change_requests"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (requested_by = ( SELECT auth.uid() AS uid)) AND ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles))))) OR (EXISTS ( SELECT 1
   FROM (((detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
     JOIN detachments asg_d ON ((asg_d.id = ds.detachment_id)))
     JOIN detachments tgt_d ON ((tgt_d.id = detachment_shift_change_requests.detachment_id)))
  WHERE ((ds."position" = 'Security Assistant'::text) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))) AND (asg_d.client_id = tgt_d.client_id)))) OR (EXISTS ( SELECT 1
   FROM detachments hd
  WHERE ((hd.id = detachment_shift_change_requests.detachment_id) AND (hd.client_id IN ( SELECT sa_head_client_ids() AS sa_head_client_ids))))))));

  DROP POLICY IF EXISTS "sa_or_admin_select" ON public."detachment_shift_change_requests";
  CREATE POLICY "sa_or_admin_select" ON public."detachment_shift_change_requests"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((requested_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles))))))));

  DROP POLICY IF EXISTS "roster_drafts_delete" ON public."roster_drafts";
  CREATE POLICY "roster_drafts_delete" ON public."roster_drafts"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "roster_drafts_insert" ON public."roster_drafts";
  CREATE POLICY "roster_drafts_insert" ON public."roster_drafts"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "roster_drafts_update" ON public."roster_drafts";
  CREATE POLICY "roster_drafts_update" ON public."roster_drafts"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "unmanned_reviews: read sa+" ON public."unmanned_post_reviews";
  CREATE POLICY "unmanned_reviews: read sa+" ON public."unmanned_post_reviews"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "unmanned_reviews: update sa+" ON public."unmanned_post_reviews";
  CREATE POLICY "unmanned_reviews: update sa+" ON public."unmanned_post_reviews"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));

  DROP POLICY IF EXISTS "unmanned_reviews: upsert sa+" ON public."unmanned_post_reviews";
  CREATE POLICY "unmanned_reviews: upsert sa+" ON public."unmanned_post_reviews"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('demand_snapshots', 'demand_snapshots: admin/supervisor write', 'ALL'),
      ('detachment_roster_snapshots', 'drs_select_auth', 'SELECT'),
      ('detachment_roster_snapshots', 'drs_write_admin', 'ALL'),
      ('detachment_shift_audit', 'admin_select', 'SELECT'),
      ('detachment_shift_change_requests', 'admin_update', 'UPDATE'),
      ('detachment_shift_change_requests', 'sa_or_admin_insert', 'INSERT'),
      ('detachment_shift_change_requests', 'sa_or_admin_select', 'SELECT'),
      ('roster_drafts', 'roster_drafts_delete', 'DELETE'),
      ('roster_drafts', 'roster_drafts_insert', 'INSERT'),
      ('roster_drafts', 'roster_drafts_select', 'SELECT'),
      ('roster_drafts', 'roster_drafts_update', 'UPDATE'),
      ('unmanned_post_reviews', 'unmanned_reviews: read sa+', 'SELECT'),
      ('unmanned_post_reviews', 'unmanned_reviews: update sa+', 'UPDATE'),
      ('unmanned_post_reviews', 'unmanned_reviews: upsert sa+', 'INSERT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('demand_snapshots', 'detachment_roster_snapshots', 'detachment_shift_audit', 'detachment_shift_change_requests', 'roster_drafts', 'unmanned_post_reviews'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'demand_snapshots' AND policyname = 'demand_snapshots: admin/supervisor write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text, ''supervisor''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''admin''::text, ''supervisor''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.demand_snapshots.demand_snapshots: admin/supervisor write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_roster_snapshots' AND policyname = 'drs_write_admin')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_roster_snapshots.drs_write_admin'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_audit' AND policyname = 'admin_select')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_shift_audit.admin_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_change_requests' AND policyname = 'admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_shift_change_requests.admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_change_requests' AND policyname = 'sa_or_admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (requested_by = ( SELECT auth.uid() AS uid)) AND ((EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))) OR (EXISTS ( SELECT 1 FROM (((detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) JOIN detachments asg_d ON ((asg_d.id = ds.detachment_id))) JOIN detachments tgt_d ON ((tgt_d.id = detachment_shift_change_requests.detachment_id))) WHERE ((ds."position" = ''Security Assistant''::text) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))) AND (asg_d.client_id = tgt_d.client_id)))) OR (EXISTS ( SELECT 1 FROM detachments hd WHERE ((hd.id = detachment_shift_change_requests.detachment_id) AND (hd.client_id IN ( SELECT sa_head_client_ids() AS sa_head_client_ids)))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_shift_change_requests.sa_or_admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_shift_change_requests' AND policyname = 'sa_or_admin_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((requested_by = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_shift_change_requests.sa_or_admin_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'roster_drafts' AND policyname = 'roster_drafts_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.roster_drafts.roster_drafts_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'roster_drafts' AND policyname = 'roster_drafts_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text])))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.roster_drafts.roster_drafts_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'roster_drafts' AND policyname = 'roster_drafts_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.roster_drafts.roster_drafts_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'unmanned_post_reviews' AND policyname = 'unmanned_reviews: read sa+')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.unmanned_post_reviews.unmanned_reviews: read sa+'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'unmanned_post_reviews' AND policyname = 'unmanned_reviews: update sa+')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.unmanned_post_reviews.unmanned_reviews: update sa+'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'unmanned_post_reviews' AND policyname = 'unmanned_reviews: upsert sa+')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text, ''supervisor''::text, ''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.unmanned_post_reviews.unmanned_reviews: upsert sa+'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('demand_snapshots'::text, 'demand_snapshots: admin/supervisor write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_roster_snapshots'::text, 'drs_write_admin'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_shift_audit'::text, 'admin_select'::text, 'PERMISSIVE'::text, ARRAY['public']::text[]),
      ('detachment_shift_change_requests'::text, 'admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_shift_change_requests'::text, 'sa_or_admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_shift_change_requests'::text, 'sa_or_admin_select'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('roster_drafts'::text, 'roster_drafts_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('roster_drafts'::text, 'roster_drafts_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('roster_drafts'::text, 'roster_drafts_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('unmanned_post_reviews'::text, 'unmanned_reviews: read sa+'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('unmanned_post_reviews'::text, 'unmanned_reviews: update sa+'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('unmanned_post_reviews'::text, 'unmanned_reviews: upsert sa+'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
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

  DROP POLICY IF EXISTS "detachment_dar_hours_history_admin_read" ON public."detachment_dar_hours_history";
  CREATE POLICY "detachment_dar_hours_history_admin_read" ON public."detachment_dar_hours_history"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "detachment_ddos_read" ON public."detachment_ddos";
  CREATE POLICY "detachment_ddos_read" ON public."detachment_ddos"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text])))));

  DROP POLICY IF EXISTS "detachment_ddos_write" ON public."detachment_ddos";
  CREATE POLICY "detachment_ddos_write" ON public."detachment_ddos"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))))
      WITH CHECK ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))));

  DROP POLICY IF EXISTS "post_proposal_items_admin_all" ON public."detachment_post_proposal_items";
  CREATE POLICY "post_proposal_items_admin_all" ON public."detachment_post_proposal_items"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "post_proposals_admin_all" ON public."detachment_post_proposals";
  CREATE POLICY "post_proposals_admin_all" ON public."detachment_post_proposals"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "detachment_posts_admin_all" ON public."detachment_posts";
  CREATE POLICY "detachment_posts_admin_all" ON public."detachment_posts"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "detachment_posts_select_scoped" ON public."detachment_posts";
  CREATE POLICY "detachment_posts_select_scoped" ON public."detachment_posts"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((ds.employee_id = e.id)))
  WHERE ((ds.detachment_id = detachment_posts.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR is_inspection_supervisor(detachment_id))));

  DROP POLICY IF EXISTS "dsa: admin write" ON public."detachment_supervisor_allowance";
  CREATE POLICY "dsa: admin write" ON public."detachment_supervisor_allowance"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "dsa_audit: admin read" ON public."detachment_supervisor_allowance_audit";
  CREATE POLICY "dsa_audit: admin read" ON public."detachment_supervisor_allowance_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "doc201_detachment_targets_admin_all" ON public."doc201_detachment_targets";
  CREATE POLICY "doc201_detachment_targets_admin_all" ON public."doc201_detachment_targets"
      AS PERMISSIVE FOR ALL TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT p.roles
   FROM profiles p
  WHERE (p.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT p.roles
   FROM profiles p
  WHERE (p.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('detachment_dar_hours_history', 'detachment_dar_hours_history_admin_read', 'SELECT'),
      ('detachment_ddos', 'detachment_ddos_read', 'SELECT'),
      ('detachment_ddos', 'detachment_ddos_write', 'ALL'),
      ('detachment_post_proposal_items', 'post_proposal_items_admin_all', 'ALL'),
      ('detachment_post_proposal_items', 'post_proposal_items_supervisor_select', 'SELECT'),
      ('detachment_post_proposal_items', 'post_proposal_items_supervisor_write', 'ALL'),
      ('detachment_post_proposals', 'post_proposals_admin_all', 'ALL'),
      ('detachment_post_proposals', 'post_proposals_supervisor_insert', 'INSERT'),
      ('detachment_post_proposals', 'post_proposals_supervisor_select', 'SELECT'),
      ('detachment_post_proposals', 'post_proposals_supervisor_update', 'UPDATE'),
      ('detachment_posts', 'detachment_posts_admin_all', 'ALL'),
      ('detachment_posts', 'detachment_posts_select_scoped', 'SELECT'),
      ('detachment_supervisor_allowance', 'dsa: admin write', 'ALL'),
      ('detachment_supervisor_allowance', 'dsa: authenticated read', 'SELECT'),
      ('detachment_supervisor_allowance_audit', 'dsa_audit: admin read', 'SELECT'),
      ('doc201_detachment_targets', 'doc201_detachment_targets_admin_all', 'ALL')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('detachment_dar_hours_history', 'detachment_ddos', 'detachment_post_proposal_items', 'detachment_post_proposals', 'detachment_posts', 'detachment_supervisor_allowance', 'detachment_supervisor_allowance_audit', 'doc201_detachment_targets'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_dar_hours_history' AND policyname = 'detachment_dar_hours_history_admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_dar_hours_history.detachment_dar_hours_history_admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_ddos' AND policyname = 'detachment_ddos_read')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles && ARRAY[''admin''::text, ''supervisor''::text])))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_ddos.detachment_ddos_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_ddos' AND policyname = 'detachment_ddos_write')
     IS DISTINCT FROM '(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) | (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_ddos.detachment_ddos_write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_post_proposal_items' AND policyname = 'post_proposal_items_admin_all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_post_proposal_items.post_proposal_items_admin_all'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_post_proposals' AND policyname = 'post_proposals_admin_all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_post_proposals.post_proposals_admin_all'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_posts' AND policyname = 'detachment_posts_admin_all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_posts.detachment_posts_admin_all'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_posts' AND policyname = 'detachment_posts_select_scoped')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((ds.employee_id = e.id))) WHERE ((ds.detachment_id = detachment_posts.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))) OR is_inspection_supervisor(detachment_id))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_posts.detachment_posts_select_scoped'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_supervisor_allowance' AND policyname = 'dsa: admin write')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_supervisor_allowance.dsa: admin write'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_supervisor_allowance_audit' AND policyname = 'dsa_audit: admin read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_supervisor_allowance_audit.dsa_audit: admin read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'doc201_detachment_targets' AND policyname = 'doc201_detachment_targets_admin_all')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT p.roles FROM profiles p WHERE (p.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT p.roles FROM profiles p WHERE (p.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.doc201_detachment_targets.doc201_detachment_targets_admin_all'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('detachment_dar_hours_history'::text, 'detachment_dar_hours_history_admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_ddos'::text, 'detachment_ddos_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_ddos'::text, 'detachment_ddos_write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_post_proposal_items'::text, 'post_proposal_items_admin_all'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_post_proposals'::text, 'post_proposals_admin_all'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_posts'::text, 'detachment_posts_admin_all'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_posts'::text, 'detachment_posts_select_scoped'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_supervisor_allowance'::text, 'dsa: admin write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_supervisor_allowance_audit'::text, 'dsa_audit: admin read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('doc201_detachment_targets'::text, 'doc201_detachment_targets_admin_all'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U2: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U2

-- BEGIN RESTORE U7
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "detachments: admin_delete" ON public."detachments";
  CREATE POLICY "detachments: admin_delete" ON public."detachments"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "detachments: admin_insert" ON public."detachments";
  CREATE POLICY "detachments: admin_insert" ON public."detachments"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "detachments: admin_update" ON public."detachments";
  CREATE POLICY "detachments: admin_update" ON public."detachments"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('detachments', 'detachments: admin_delete', 'DELETE'),
      ('detachments', 'detachments: admin_insert', 'INSERT'),
      ('detachments', 'detachments: admin_update', 'UPDATE'),
      ('detachments', 'detachments: authenticated read', 'SELECT'),
      ('detachments', 'detachments: sa_update', 'UPDATE')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('detachments'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachments' AND policyname = 'detachments: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachments.detachments: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachments' AND policyname = 'detachments: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachments.detachments: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachments' AND policyname = 'detachments: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachments.detachments: admin_update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('detachments'::text, 'detachments: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachments'::text, 'detachments: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachments'::text, 'detachments: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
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

  DROP POLICY IF EXISTS "detachment_supervisors: admin_delete" ON public."detachment_supervisors";
  CREATE POLICY "detachment_supervisors: admin_delete" ON public."detachment_supervisors"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "detachment_supervisors: admin_insert" ON public."detachment_supervisors";
  CREATE POLICY "detachment_supervisors: admin_insert" ON public."detachment_supervisors"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "detachment_supervisors: admin_update" ON public."detachment_supervisors";
  CREATE POLICY "detachment_supervisors: admin_update" ON public."detachment_supervisors"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('detachment_supervisors', 'detachment_supervisors: admin_delete', 'DELETE'),
      ('detachment_supervisors', 'detachment_supervisors: admin_insert', 'INSERT'),
      ('detachment_supervisors', 'detachment_supervisors: admin_update', 'UPDATE'),
      ('detachment_supervisors', 'detachment_supervisors: authenticated read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('detachment_supervisors'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_supervisors' AND policyname = 'detachment_supervisors: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_supervisors.detachment_supervisors: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_supervisors' AND policyname = 'detachment_supervisors: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_supervisors.detachment_supervisors: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'detachment_supervisors' AND policyname = 'detachment_supervisors: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.detachment_supervisors.detachment_supervisors: admin_update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('detachment_supervisors'::text, 'detachment_supervisors: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_supervisors'::text, 'detachment_supervisors: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('detachment_supervisors'::text, 'detachment_supervisors: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U6: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U6

-- BEGIN RESTORE U4
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "aug: admin update" ON public."augmentation_reports";
  CREATE POLICY "aug: admin update" ON public."augmentation_reports"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "aug: insert own" ON public."augmentation_reports";
  CREATE POLICY "aug: insert own" ON public."augmentation_reports"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (submitted_by = ( SELECT auth.uid() AS uid)) AND (review_status = 'pending'::text) AND (idof_entry_id IS NULL) AND (reviewer_id IS NULL) AND (reviewed_at IS NULL) AND (reviewer_notes IS NULL) AND (completed_at IS NULL) AND (completed_by IS NULL) AND ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['supervisor'::text]) AND (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = augmentation_reports.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))))));

  DROP POLICY IF EXISTS "aug: read scoped" ON public."augmentation_reports";
  CREATE POLICY "aug: read scoped" ON public."augmentation_reports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['supervisor'::text]) AND (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = augmentation_reports.detachment_id) AND (e.user_id = ( SELECT auth.uid() AS uid)))))))));

  DROP POLICY IF EXISTS "guard_movement_audit: admin select" ON public."guard_movement_audit";
  CREATE POLICY "guard_movement_audit: admin select" ON public."guard_movement_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "gmv: admin delete" ON public."guard_movement_reports";
  CREATE POLICY "gmv: admin delete" ON public."guard_movement_reports"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "gmv: admin update" ON public."guard_movement_reports";
  CREATE POLICY "gmv: admin update" ON public."guard_movement_reports"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "gmv: read scoped" ON public."guard_movement_reports";
  CREATE POLICY "gmv: read scoped" ON public."guard_movement_reports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]) OR ((( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['supervisor'::text]) AND (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = guard_movement_reports.detachment_id) AND (e.user_id = ( SELECT auth.uid() AS uid)))))))));

  DROP POLICY IF EXISTS "gmta_admin_supervisor_insert" ON public."guard_movement_transition_audit";
  CREATE POLICY "gmta_admin_supervisor_insert" ON public."guard_movement_transition_audit"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'supervisor'::text])))) AND ((actor_id IS NULL) OR (actor_id = ( SELECT auth.uid() AS uid))))));

  DROP POLICY IF EXISTS "gmta_admin_supervisor_select" ON public."guard_movement_transition_audit";
  CREATE POLICY "gmta_admin_supervisor_select" ON public."guard_movement_transition_audit"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['admin'::text, 'supervisor'::text]))))));

  DROP POLICY IF EXISTS "admin_read" ON public."guard_request_access_log";
  CREATE POLICY "admin_read" ON public."guard_request_access_log"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "admin_delete" ON public."guard_requests";
  CREATE POLICY "admin_delete" ON public."guard_requests"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text]))))));

  DROP POLICY IF EXISTS "scoped_read" ON public."guard_requests";
  CREATE POLICY "scoped_read" ON public."guard_requests"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1
   FROM profiles p
  WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles @> ARRAY['admin'::text])))) OR (filing_supervisor_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM (detachment_supervisors ds
     JOIN employees e ON ((e.id = ds.employee_id)))
  WHERE ((ds.detachment_id = guard_requests.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)]))))) OR (EXISTS ( SELECT 1
   FROM employees e
  WHERE ((e.id = guard_requests.subject_guard_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)]))))))));

  DROP POLICY IF EXISTS "scoped_update" ON public."guard_requests";
  CREATE POLICY "scoped_update" ON public."guard_requests"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))) OR (filing_supervisor_id = ( SELECT auth.uid() AS uid)))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY['admin'::text])))) OR (filing_supervisor_id = ( SELECT auth.uid() AS uid)))));

  DROP POLICY IF EXISTS "temp_out_admin_delete" ON public."temp_out_guards";
  CREATE POLICY "temp_out_admin_delete" ON public."temp_out_guards"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "temp_out_admin_insert" ON public."temp_out_guards";
  CREATE POLICY "temp_out_admin_insert" ON public."temp_out_guards"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "temp_out_admin_update" ON public."temp_out_guards";
  CREATE POLICY "temp_out_admin_update" ON public."temp_out_guards"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('augmentation_reports', 'aug: admin update', 'UPDATE'),
      ('augmentation_reports', 'aug: insert own', 'INSERT'),
      ('augmentation_reports', 'aug: read scoped', 'SELECT'),
      ('guard_movement_audit', 'guard_movement_audit: admin select', 'SELECT'),
      ('guard_movement_reports', 'gmv: admin delete', 'DELETE'),
      ('guard_movement_reports', 'gmv: admin update', 'UPDATE'),
      ('guard_movement_reports', 'gmv: insert own', 'INSERT'),
      ('guard_movement_reports', 'gmv: read scoped', 'SELECT'),
      ('guard_movement_transition_audit', 'gmta_admin_supervisor_insert', 'INSERT'),
      ('guard_movement_transition_audit', 'gmta_admin_supervisor_select', 'SELECT'),
      ('guard_movement_transition_audit', 'gmta_no_delete', 'DELETE'),
      ('guard_movement_transition_audit', 'gmta_no_update', 'UPDATE'),
      ('guard_request_access_log', 'admin_read', 'SELECT'),
      ('guard_request_access_log', 'self_insert', 'INSERT'),
      ('guard_requests', 'admin_delete', 'DELETE'),
      ('guard_requests', 'scoped_insert', 'INSERT'),
      ('guard_requests', 'scoped_read', 'SELECT'),
      ('guard_requests', 'scoped_update', 'UPDATE'),
      ('temp_out_guards', 'temp_out_admin_delete', 'DELETE'),
      ('temp_out_guards', 'temp_out_admin_insert', 'INSERT'),
      ('temp_out_guards', 'temp_out_admin_update', 'UPDATE'),
      ('temp_out_guards', 'temp_out_read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('augmentation_reports', 'guard_movement_audit', 'guard_movement_reports', 'guard_movement_transition_audit', 'guard_request_access_log', 'guard_requests', 'temp_out_guards'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'augmentation_reports' AND policyname = 'aug: admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.augmentation_reports.aug: admin update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'augmentation_reports' AND policyname = 'aug: insert own')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (submitted_by = ( SELECT auth.uid() AS uid)) AND (review_status = ''pending''::text) AND (idof_entry_id IS NULL) AND (reviewer_id IS NULL) AND (reviewed_at IS NULL) AND (reviewer_notes IS NULL) AND (completed_at IS NULL) AND (completed_by IS NULL) AND ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''supervisor''::text]) AND (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = augmentation_reports.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.augmentation_reports.aug: insert own'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'augmentation_reports' AND policyname = 'aug: read scoped')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''supervisor''::text]) AND (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = augmentation_reports.detachment_id) AND (e.user_id = ( SELECT auth.uid() AS uid)))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.augmentation_reports.aug: read scoped'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_audit' AND policyname = 'guard_movement_audit: admin select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_movement_audit.guard_movement_audit: admin select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_reports' AND policyname = 'gmv: admin delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_movement_reports.gmv: admin delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_reports' AND policyname = 'gmv: admin update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_movement_reports.gmv: admin update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_reports' AND policyname = 'gmv: read scoped')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]) OR ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''supervisor''::text]) AND (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = guard_movement_reports.detachment_id) AND (e.user_id = ( SELECT auth.uid() AS uid)))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_movement_reports.gmv: read scoped'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_transition_audit' AND policyname = 'gmta_admin_supervisor_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''supervisor''::text])))) AND ((actor_id IS NULL) OR (actor_id = ( SELECT auth.uid() AS uid)))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_movement_transition_audit.gmta_admin_supervisor_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_movement_transition_audit' AND policyname = 'gmta_admin_supervisor_select')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY[''admin''::text, ''supervisor''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_movement_transition_audit.gmta_admin_supervisor_select'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_request_access_log' AND policyname = 'admin_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles @> ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_request_access_log.admin_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_requests' AND policyname = 'admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text]))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_requests.admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_requests' AND policyname = 'scoped_read')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles @> ARRAY[''admin''::text])))) OR (filing_supervisor_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = guard_requests.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)]))))) OR (EXISTS ( SELECT 1 FROM employees e WHERE ((e.id = guard_requests.subject_guard_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)]))))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_requests.scoped_read'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_requests' AND policyname = 'scoped_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) OR (filing_supervisor_id = ( SELECT auth.uid() AS uid)))) | (( SELECT is_active_user() AS is_active_user) AND ((EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (profiles.roles @> ARRAY[''admin''::text])))) OR (filing_supervisor_id = ( SELECT auth.uid() AS uid))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_requests.scoped_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'temp_out_guards' AND policyname = 'temp_out_admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.temp_out_guards.temp_out_admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'temp_out_guards' AND policyname = 'temp_out_admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.temp_out_guards.temp_out_admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'temp_out_guards' AND policyname = 'temp_out_admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.temp_out_guards.temp_out_admin_update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('augmentation_reports'::text, 'aug: admin update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('augmentation_reports'::text, 'aug: insert own'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('augmentation_reports'::text, 'aug: read scoped'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_movement_audit'::text, 'guard_movement_audit: admin select'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_movement_reports'::text, 'gmv: admin delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_movement_reports'::text, 'gmv: admin update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_movement_reports'::text, 'gmv: read scoped'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_movement_transition_audit'::text, 'gmta_admin_supervisor_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_movement_transition_audit'::text, 'gmta_admin_supervisor_select'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_request_access_log'::text, 'admin_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_requests'::text, 'admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_requests'::text, 'scoped_read'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_requests'::text, 'scoped_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('temp_out_guards'::text, 'temp_out_admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('temp_out_guards'::text, 'temp_out_admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('temp_out_guards'::text, 'temp_out_admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U4: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U4

-- BEGIN RESTORE U1
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "branch_guard_slots_admin_delete" ON public."branch_guard_slots";
  CREATE POLICY "branch_guard_slots_admin_delete" ON public."branch_guard_slots"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "branch_guard_slots_admin_insert" ON public."branch_guard_slots";
  CREATE POLICY "branch_guard_slots_admin_insert" ON public."branch_guard_slots"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "branch_guard_slots_admin_update" ON public."branch_guard_slots";
  CREATE POLICY "branch_guard_slots_admin_update" ON public."branch_guard_slots"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "clients: admin_delete" ON public."clients";
  CREATE POLICY "clients: admin_delete" ON public."clients"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "clients: admin_insert" ON public."clients";
  CREATE POLICY "clients: admin_insert" ON public."clients"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "clients: admin_update" ON public."clients";
  CREATE POLICY "clients: admin_update" ON public."clients"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "Admins can insert guard slot history" ON public."guard_slot_history";
  CREATE POLICY "Admins can insert guard slot history" ON public."guard_slot_history"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1
   FROM profiles
  WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND ('admin'::text = ANY (profiles.roles)))))));

  DROP POLICY IF EXISTS "sa_assignments: admin_delete" ON public."sa_store_assignments";
  CREATE POLICY "sa_assignments: admin_delete" ON public."sa_store_assignments"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "sa_assignments: admin_insert" ON public."sa_store_assignments";
  CREATE POLICY "sa_assignments: admin_insert" ON public."sa_store_assignments"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "sa_assignments: admin_update" ON public."sa_store_assignments";
  CREATE POLICY "sa_assignments: admin_update" ON public."sa_store_assignments"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "store_types: admin_delete" ON public."store_types";
  CREATE POLICY "store_types: admin_delete" ON public."store_types"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "store_types: admin_insert" ON public."store_types";
  CREATE POLICY "store_types: admin_insert" ON public."store_types"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "store_types: admin_update" ON public."store_types";
  CREATE POLICY "store_types: admin_update" ON public."store_types"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "stores: admin_delete" ON public."stores";
  CREATE POLICY "stores: admin_delete" ON public."stores"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "stores: admin_insert" ON public."stores";
  CREATE POLICY "stores: admin_insert" ON public."stores"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));

  DROP POLICY IF EXISTS "stores: admin_update" ON public."stores";
  CREATE POLICY "stores: admin_update" ON public."stores"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles
   FROM profiles
  WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])));
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('branch_guard_slots', 'branch_guard_slots_admin_delete', 'DELETE'),
      ('branch_guard_slots', 'branch_guard_slots_admin_insert', 'INSERT'),
      ('branch_guard_slots', 'branch_guard_slots_admin_update', 'UPDATE'),
      ('branch_guard_slots', 'branch_guard_slots_read', 'SELECT'),
      ('branch_guard_slots', 'branch_guard_slots_sa_delete', 'DELETE'),
      ('branch_guard_slots', 'branch_guard_slots_sa_insert', 'INSERT'),
      ('branch_guard_slots', 'branch_guard_slots_sa_update', 'UPDATE'),
      ('clients', 'clients: admin_delete', 'DELETE'),
      ('clients', 'clients: admin_insert', 'INSERT'),
      ('clients', 'clients: admin_update', 'UPDATE'),
      ('clients', 'clients: authenticated read', 'SELECT'),
      ('guard_slot_history', 'Admins can insert guard slot history', 'INSERT'),
      ('guard_slot_history', 'Authenticated users can read guard slot history', 'SELECT'),
      ('guard_slot_history', 'guard_slot_history_sa_insert', 'INSERT'),
      ('sa_store_assignments', 'sa_assignments: admin_delete', 'DELETE'),
      ('sa_store_assignments', 'sa_assignments: admin_insert', 'INSERT'),
      ('sa_store_assignments', 'sa_assignments: admin_update', 'UPDATE'),
      ('sa_store_assignments', 'sa_assignments: authenticated read', 'SELECT'),
      ('store_types', 'store_types: admin_delete', 'DELETE'),
      ('store_types', 'store_types: admin_insert', 'INSERT'),
      ('store_types', 'store_types: admin_update', 'UPDATE'),
      ('store_types', 'store_types: authenticated read', 'SELECT'),
      ('stores', 'stores: admin_delete', 'DELETE'),
      ('stores', 'stores: admin_insert', 'INSERT'),
      ('stores', 'stores: admin_update', 'UPDATE'),
      ('stores', 'stores: authenticated read', 'SELECT')),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN ('branch_guard_slots', 'clients', 'guard_slot_history', 'sa_store_assignments', 'store_types', 'stores'))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'branch_guard_slots' AND policyname = 'branch_guard_slots_admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.branch_guard_slots.branch_guard_slots_admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'branch_guard_slots' AND policyname = 'branch_guard_slots_admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.branch_guard_slots.branch_guard_slots_admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'branch_guard_slots' AND policyname = 'branch_guard_slots_admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles)))))) | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.branch_guard_slots.branch_guard_slots_admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'clients' AND policyname = 'clients: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.clients.clients: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'clients' AND policyname = 'clients: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.clients.clients: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'clients' AND policyname = 'clients: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.clients.clients: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_slot_history' AND policyname = 'Admins can insert guard slot history')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (''admin''::text = ANY (profiles.roles))))))' THEN
    problems := array_append(problems, 'not restored verbatim: public.guard_slot_history.Admins can insert guard slot history'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_store_assignments' AND policyname = 'sa_assignments: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_store_assignments.sa_assignments: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_store_assignments' AND policyname = 'sa_assignments: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_store_assignments.sa_assignments: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_store_assignments' AND policyname = 'sa_assignments: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.sa_store_assignments.sa_assignments: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'store_types' AND policyname = 'store_types: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.store_types.store_types: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'store_types' AND policyname = 'store_types: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.store_types.store_types: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'store_types' AND policyname = 'store_types: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.store_types.store_types: admin_update'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stores' AND policyname = 'stores: admin_delete')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | ' THEN
    problems := array_append(problems, 'not restored verbatim: public.stores.stores: admin_delete'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stores' AND policyname = 'stores: admin_insert')
     IS DISTINCT FROM ' | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.stores.stores: admin_insert'::text);
  END IF;
  IF (SELECT regexp_replace(coalesce(qual, ''), '\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stores' AND policyname = 'stores: admin_update')
     IS DISTINCT FROM '(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text])) | (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''admin''::text]))' THEN
    problems := array_append(problems, 'not restored verbatim: public.stores.stores: admin_update'::text);
  END IF;

  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ('branch_guard_slots'::text, 'branch_guard_slots_admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('branch_guard_slots'::text, 'branch_guard_slots_admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('branch_guard_slots'::text, 'branch_guard_slots_admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('clients'::text, 'clients: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('clients'::text, 'clients: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('clients'::text, 'clients: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('guard_slot_history'::text, 'Admins can insert guard slot history'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_store_assignments'::text, 'sa_assignments: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_store_assignments'::text, 'sa_assignments: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('sa_store_assignments'::text, 'sa_assignments: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('store_types'::text, 'store_types: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('store_types'::text, 'store_types: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('store_types'::text, 'store_types: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('stores'::text, 'stores: admin_delete'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('stores'::text, 'stores: admin_insert'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]),
      ('stores'::text, 'stores: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[]))
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore U1: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE U1
