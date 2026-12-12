-- Other Activities (sa_other_activities): close the DB side of the filing gate.
--
-- WHY. Owner decision 2026-10-07: filing an Other Activity is for SAs and the
-- admin tier; edit and delete are admin-only. The app already enforces this
-- (submitSAOtherActivity keys on canOpenSoundoffInspection; updateOtherActivity /
-- deleteOtherActivity call requireAdmin), but the table's policies did not: the
-- live INSERT policy only pinned submitted_by = auth.uid(), so any signed-in
-- account (a pure supervisor, a guard) could insert directly through PostgREST,
-- and the live UPDATE policy let any submitter rewrite their own row.
--
-- HOW (live pg_policies read 2026-10-07; each keeps the live is_active_user()
-- wrapper — added to the repo-side policies by the 20260604143500 p5 sweep; the
-- 20260604141000 generator's target_tables does not include this table).
--   * INSERT: active user AND submitted_by = the caller AND sa_id is the caller's
--     own employee AND the caller's roles admit canOpenSoundoffInspection:
--     isAdminRole(roles) (admin, super_admin, department_manager) OR sa. Spelled
--     out in full rather than relying on the injected `admin` bit (invariant #18),
--     so a super_admin / department_manager whose profile somehow lacks `admin`
--     is admitted exactly as the app admits them. The sa_id pin ("only as
--     yourself", so payroll attribution cannot be forged) is employees.user_id =
--     caller OR caller in employees.linked_user_ids: a SUPERSET of
--     findEmployeeIdForUser (which also resolves an alias present in two
--     employees to null), so it never refuses a row the app inserts (prod
--     2026-10-07: 1607/1607 existing rows satisfy it). The subquery runs under the
--     caller's RLS on employees: "employees: authenticated read" is
--     USING (is_active_user()) — every active user, SA and admin tier alike, sees
--     every row — and id, user_id, linked_user_ids are column-granted to
--     authenticated (20260908030000 / 20260908130000, "load-bearing" for 39
--     policies). The 20261002090000 payroll policies use the identical subquery.
--   * UPDATE: active user AND roles && ARRAY['admin'] on both USING and WITH
--     CHECK — the same predicate as the live DELETE policy and as requireAdmin.
--   * DELETE ("sa_other: admin delete") is already that predicate: unchanged.
--   * SELECT is unchanged (supervisors still view every submission).
--
-- Writers checked 2026-10-07: the only session-client writes are
-- submitSAOtherActivity (INSERT, SA/admin), updateOtherActivity and
-- deleteOtherActivity (admin). public.merge_detachment (SECURITY INVOKER, no
-- app caller; an admin data-migration utility) UPDATEs detachment_id, which
-- only an admin may now do — as it already was in practice. No trigger or
-- SECURITY DEFINER function writes the table.
--
-- Replay-safe: DROP POLICY IF EXISTS for the old and new names.

-- BEGIN POLICIES
DROP POLICY IF EXISTS "sa_other: sa insert own" ON public.sa_other_activities;
DROP POLICY IF EXISTS "sa_other: sa or admin insert own" ON public.sa_other_activities;
CREATE POLICY "sa_other: sa or admin insert own" ON public.sa_other_activities
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT is_active_user())
    AND submitted_by = (SELECT auth.uid())
    AND sa_id IN (SELECT e.id FROM public.employees e
                  WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        && ARRAY['admin'::text, 'super_admin'::text, 'department_manager'::text, 'sa'::text]
  );

DROP POLICY IF EXISTS "sa_other: sa update own" ON public.sa_other_activities;
DROP POLICY IF EXISTS "sa_other: admin update" ON public.sa_other_activities;
CREATE POLICY "sa_other: admin update" ON public.sa_other_activities
  FOR UPDATE TO authenticated
  USING (
    (SELECT is_active_user())
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        && ARRAY['admin'::text]
  )
  WITH CHECK (
    (SELECT is_active_user())
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        && ARRAY['admin'::text]
  );

-- Postcondition: exactly one policy per command, with the expected names. A
-- differently-named permissive policy (the live table has had out-of-band ones
-- elsewhere) would be OR'd with these and silently reopen the gap. Reads the
-- catalog (pg_policies), which the replay builds, so it is correct to raise from
-- zero too. Problems accumulate and raise once.
DO $$
DECLARE
  expected constant text[] := ARRAY[
    'SELECT|sa_other: read own or sa+',
    'INSERT|sa_other: sa or admin insert own',
    'UPDATE|sa_other: admin update',
    'DELETE|sa_other: admin delete'];
  actual   text[];
  problems text[] := ARRAY[]::text[];
  r        text;
BEGIN
  SELECT coalesce(array_agg(cmd || '|' || policyname ORDER BY cmd, policyname), ARRAY[]::text[])
    INTO actual
    FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'sa_other_activities';
  FOREACH r IN ARRAY expected LOOP
    IF NOT r = ANY (actual) THEN problems := problems || format('missing policy %s', r); END IF;
  END LOOP;
  FOREACH r IN ARRAY actual LOOP
    IF NOT r = ANY (expected) THEN problems := problems || format('unexpected policy %s', r); END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'sa_other_activities policy postcondition: % problem(s)\n  - %',
      cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $$;
-- END POLICIES
