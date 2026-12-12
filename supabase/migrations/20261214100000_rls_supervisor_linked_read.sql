-- #1590: the supervisor READ arm of "aug: read scoped" (augmentation_reports) and "gmv: read scoped" (guard_movement_reports) also accepts a supervisor
-- who is attached to the store ONLY through employees.linked_user_ids.
-- THE GAP. Both policies tested only `e.user_id = auth.uid()` in the supervisor branch, while "aug: insert own" (and every other supervisor-scoped reader
-- of detachment_supervisors) tests `e.user_id = auth.uid() OR auth.uid() = ANY (e.linked_user_ids)`. A supervisor linked only through linked_user_ids
-- could file an augmentation report for the store but could not read the store's reports filed by anyone else (their own rows were always readable
-- through the submitted_by arm), on augmentation_reports and on guard_movement_reports.
-- WHAT. Two policies are recreated with the SAME text as batch B2 (20261030090300) plus `OR (SELECT auth.uid()) = ANY (e.linked_user_ids)` beside
-- `e.user_id = (SELECT auth.uid())`; names, roles, command, is_active_user() and is_admin_tier() gates are unchanged.
-- UPDATE needs nothing: "aug: admin update" and "gmv: admin update" are the ONLY UPDATE policies on these two tables (admin tier; no supervisor arm
-- for either link kind), so there is no UPDATE asymmetry to close, and adding a supervisor UPDATE would be a new privilege, not a fix.
-- Proof: supabase/tests/rls_supervisor_linked_read.test.sql. Restore: re-create both policies from 20261030090300 (the e.user_id-only text).
-- LOCKS: DROP/CREATE POLICY takes ACCESS EXCLUSIVE on each table briefly; the timeouts below cap the wait.

-- BEGIN UNIT
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "aug: read scoped" ON public."augmentation_reports";
  CREATE POLICY "aug: read scoped" ON public."augmentation_reports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (SELECT public.is_admin_tier()) OR ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['supervisor'::text]) AND (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = augmentation_reports.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))))));

  DROP POLICY IF EXISTS "gmv: read scoped" ON public."guard_movement_reports";
  CREATE POLICY "gmv: read scoped" ON public."guard_movement_reports"
      AS PERMISSIVE FOR SELECT TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ( SELECT auth.uid() AS uid)) OR (SELECT public.is_admin_tier()) OR ((( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['supervisor'::text]) AND (EXISTS ( SELECT 1 FROM (detachment_supervisors ds JOIN employees e ON ((e.id = ds.employee_id))) WHERE ((ds.detachment_id = guard_movement_reports.detachment_id) AND ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))))))));

  -- postcondition: both policies exist once, are SELECT-only for authenticated, and carry the linked_user_ids arm
  FOR r IN SELECT * FROM (VALUES ('augmentation_reports', 'aug: read scoped'), ('guard_movement_reports', 'gmv: read scoped')) AS t(tbl, pol) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = r.tbl AND p.policyname = r.pol AND p.cmd = 'SELECT' AND p.roles = '{authenticated}'
        AND p.qual LIKE '%linked_user_ids%' AND p.qual LIKE '%is_admin_tier%'
    ) THEN
      problems := problems || format('%s on %s is not the expected SELECT policy', r.pol, r.tbl);
    END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls_supervisor_linked_read postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$unit$;
-- END UNIT
