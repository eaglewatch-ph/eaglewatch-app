-- supabase/migrations/20261019120000_sa_sibling_tables_own_sa.sql
--
-- SA payroll follow-up FU-10: the FU-9 rule ("an SA login writes only into its OWN record") for the sibling SA report tables.
--
-- THE GAP. The INSERT policies "accessibility: sa insert" (sa_accessibility_reports) and "sa_critical_incidents: sa insert" are
-- `is_active_user() AND submitted_by = auth.uid()`: they tie the row to the CALLER but never tie sa_id to the caller, so any signed-in
-- user could file an accessibility report or a critical incident into ANOTHER SA's record over raw PostgREST. On top of that,
-- "sa_critical_incidents: own or admin update" lets the filer and the assignee UPDATE the row, and nothing freezes sa_id there
-- (ci_guard_ownership freezes submitted_by and limits assigned_*, not sa_id), so a non-admin could move an incident onto another SA.
-- CI minutes feed SA payroll (time_spent_mins, spec §8).
--
-- THE FIX.
--   1. Both INSERT policies get FU-9's tie, character for character (20261014140300_sa_soundoffs_insert_own_sa.sql, which copied it
--      from the SELECT policy of 20261002090000):
--        sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
--      No admin arm, as FU-9: the app files both reports for the caller's own record only (supervisor/accessibility actions resolve the
--      SA by aliasMatchOr(user.id); submitSACriticalIncident by the caller's employee record).
--   2. A new BEFORE UPDATE OF sa_id trigger on sa_critical_incidents, trg_ci_guard_sa_id: inside a user session only an admin-tier caller
--      may change sa_id (the admin-only "Reassign" action, reassignIncidents, user client). It is SECURITY INVOKER and branches on
--      current_user (invariant 17): service_role, postgres and SECURITY DEFINER code (current_user = the owner) pass. A separate trigger,
--      so the existing ci_guard_ownership body is untouched.
--
--   3. The four sa_inspections_* tables: "<t>: sa insert" and the WITH CHECK of "<t>: owner update" get the same tie plus an
--      admin-tier arm. Their BEFORE INSERT OR UPDATE trigger enforce_inspection_owner_columns() (3a, 20261006100200) already refuses a
--      non-admin cross-SA INSERT and any non-admin sa_id change, BUT its `sa_id IS NULL OR …` arm admits a NULL-sa_id filing from ANY
--      non-admin, and a NULL-sa_id inspection counts in nobody's payroll ledger (lib/sa-payroll/ledger-loader.ts filters by sa_id).
--      The app reserves unlinked filing for super-admins (lib/reports/filing-gates.ts gateInspectionFiling), hence the admin-tier arm
--      (super_admin ⊂ is_admin_tier; the trigger's roles @> ['admin'] agrees via 20261012200200's elevated-implies-admin constraint).
--      NULL IN (…) is NULL, so the policy refuses a non-admin NULL filing. The trigger stays as the second layer, unchanged.
--      UPDATE USING is unchanged. Side effect: an SA whose employee link is later removed can no longer edit its own pending inspection.
--
-- NOT CHANGED: "sa_critical_incidents: own or admin update" (an assignee legitimately edits a case it did not file; the sa_id freeze is
-- the trigger above), "accessibility: admin update" (admin-only already), the inspection "admin update" policies.
--
-- DATA. Prod, read-only, 2026-10-19: sa_critical_incidents 119 rows, sa_accessibility_reports 1, inspections det 64 / sp 2952 /
-- planet_sports_det 10 / planet_sports_sp 915 — 0 rows with a NULL sa_id and 0 where sa_id is not the filer's own / linked record.
-- The INSERT policies only check NEW rows; no existing row is touched.
--
-- KNOWN SHAPE (same as FU-9 and the SELECT policies): employees.linked_user_ids is not unique across employees, so a uuid listed on two
-- records is admitted for both on a direct API insert; the app refuses that ambiguity.
--
-- LOCKS: DROP/CREATE POLICY and CREATE TRIGGER take ACCESS EXCLUSIVE / SHARE ROW EXCLUSIVE, held to the end of the apply transaction;
-- transaction_timeout (20 s, PG 17; prod 17.6) bounds that whole transaction, so a stall cannot pin six report tables. lock_timeout (3 s) is set
-- INSIDE each DO block (a top-level SET LOCAL is a no-op when the file is applied statement by statement) and DROP sits inside the DO
-- (the Supabase MCP apply path refuses a TOP-LEVEL DROP). Each DO is one statement: there is no window with no INSERT policy; if a wait
-- times out NOTHING in that block applied — re-apply in a quiet minute; every statement is idempotent.
-- Additive for every legitimate caller; safe to apply before or after the code (there is no code change).
-- Rollback: recreate the six INSERT policies as `(SELECT is_active_user()) AND submitted_by = (SELECT auth.uid())` and the four
--   inspection "owner update" policies with WITH CHECK = USING = `(SELECT is_active_user()) AND submitted_by = (SELECT auth.uid())
--   AND deleted_at IS NULL`;
--   DROP TRIGGER trg_ci_guard_sa_id ON public.sa_critical_incidents; DROP FUNCTION public.ci_guard_sa_id();

-- BEGIN SA SIBLING OWN
DO $pol$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "accessibility: sa insert" ON public.sa_accessibility_reports;
  CREATE POLICY "accessibility: sa insert" ON public.sa_accessibility_reports
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT is_active_user())
      AND submitted_by = (SELECT auth.uid())
      AND sa_id IN (
        SELECT e.id FROM public.employees e
        WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    );
  COMMENT ON POLICY "accessibility: sa insert" ON public.sa_accessibility_reports IS
    'An active SA files accessibility reports for its OWN employee record only (primary or linked login). FU-10, 20261019120000.';

  DROP POLICY IF EXISTS "sa_critical_incidents: sa insert" ON public.sa_critical_incidents;
  CREATE POLICY "sa_critical_incidents: sa insert" ON public.sa_critical_incidents
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT is_active_user())
      AND submitted_by = (SELECT auth.uid())
      AND sa_id IN (
        SELECT e.id FROM public.employees e
        WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    );
  COMMENT ON POLICY "sa_critical_incidents: sa insert" ON public.sa_critical_incidents IS
    'An active SA files critical incidents for its OWN employee record only (primary or linked login). FU-10, 20261019120000.';
END $pol$;

-- The four inspection tables: the same tie, plus an admin-tier arm (the super-admin filing path, sa_id NULL allowed there only).
-- INSERT "<t>: sa insert" and the WITH CHECK of "<t>: owner update" (its USING is unchanged). NULL IN (...) is NULL, so a non-admin
-- NULL-sa_id filing is refused here (enforce_inspection_owner_columns admitted it). The trigger stays as the second layer.
DO $insp$
DECLARE
  v_t   text;
  v_tie constant text :=
    '(sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))'
    ' OR (SELECT public.is_admin_tier()))';
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  FOREACH v_t IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_sp', 'sa_inspections_planet_sports_det', 'sa_inspections_planet_sports_sp'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_t || ': sa insert', v_t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK ('
      '(SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND %s)',
      v_t || ': sa insert', v_t, v_tie);
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', v_t || ': sa insert', v_t,
      'An active SA files inspections for its OWN employee record only (primary or linked login); the admin tier may file for anyone or none (super-admin path). FU-10, 20261019120000.');

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_t || ': owner update', v_t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated'
      ' USING ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND deleted_at IS NULL)'
      ' WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND deleted_at IS NULL AND %s)',
      v_t || ': owner update', v_t, v_tie);
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', v_t || ': owner update', v_t,
      'The filer edits its own live inspection; the row must stay on the filer''s own / linked record (admin tier exempt). FU-10, 20261019120000.');
  END LOOP;
END $insp$;

CREATE OR REPLACE FUNCTION public.ci_guard_sa_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  -- INVOKER guard: branch on current_user, never the JWT claim (invariant 17). Inside a SECURITY DEFINER function current_user is the
  -- owner, so trusted server code passes; service_role and postgres pass too. Only a PostgREST user session is checked.
  IF current_user = 'authenticated'
     AND NEW.sa_id IS DISTINCT FROM OLD.sa_id
     AND NOT coalesce((SELECT public.is_admin_tier()), false) THEN
    RAISE EXCEPTION 'Only an admin can move a critical incident to another SA.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$fn$;
COMMENT ON FUNCTION public.ci_guard_sa_id() IS
  'BEFORE UPDATE OF sa_id on sa_critical_incidents: in a user session only an admin-tier caller may move an incident to another SA. FU-10, 20261019120000.';
REVOKE ALL ON FUNCTION public.ci_guard_sa_id() FROM PUBLIC, anon, authenticated;

DO $trg$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  DROP TRIGGER IF EXISTS trg_ci_guard_sa_id ON public.sa_critical_incidents;
  CREATE TRIGGER trg_ci_guard_sa_id
    BEFORE UPDATE OF sa_id ON public.sa_critical_incidents
    FOR EACH ROW EXECUTE FUNCTION public.ci_guard_sa_id();
END $trg$;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_n      int;
  v_check  text;
  v_tbl    text;
  v_pol    text;
  -- pg_policies' normalised form of the FU-9 tie (docs/rls/policies.snapshot.json, "sa_soundoffs: sa insert"); % absorbs the line breaks.
  -- Pinning the whole correlated "sa_id IN (...)" means an uncorrelated EXISTS (...) or a different column cannot pass on fragments.
  v_tie_like constant text := '%sa_id IN ( SELECT e.id%FROM employees e%WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))%';
BEGIN
  FOR v_tbl, v_pol IN VALUES ('sa_accessibility_reports', 'accessibility: sa insert'),
                             ('sa_critical_incidents', 'sa_critical_incidents: sa insert') LOOP
    SELECT count(*) INTO v_n FROM pg_policies
    WHERE schemaname = 'public' AND tablename = v_tbl AND cmd IN ('INSERT', 'ALL');
    IF v_n <> 1 THEN
      -- permissive policies OR together: a second INSERT / ALL policy would silently re-open the hole
      problems := problems || format('expected exactly one INSERT policy on %s, found %s', v_tbl, v_n);
    END IF;
    v_check := NULL;
    SELECT p.with_check INTO v_check FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = v_tbl AND p.policyname = v_pol
      AND p.cmd = 'INSERT' AND p.roles = '{authenticated}';
    IF v_check IS NULL THEN
      problems := problems || format('policy "%s" missing, not FOR INSERT, or not TO authenticated', v_pol);
    ELSE
      IF v_check NOT LIKE '%submitted_by = %' THEN
        problems := problems || format('"%s" no longer ties submitted_by to the caller', v_pol);
      END IF;
      IF v_check NOT LIKE v_tie_like THEN
        problems := problems || format('"%s" does not tie sa_id to the caller''s own / linked employee record', v_pol);
      END IF;
      IF v_check NOT LIKE '%is_active_user%' THEN
        problems := problems || format('"%s" no longer requires an active user', v_pol);
      END IF;
      IF v_check NOT LIKE '%user_id = %' THEN
        problems := problems || format('"%s" no longer admits the SA''s primary login (employees.user_id)', v_pol);
      END IF;
      IF v_check NOT LIKE '%auth.uid()%= ANY (%linked_user_ids)%' THEN
        problems := problems || format('"%s" no longer admits a linked login (auth.uid() = ANY (linked_user_ids))', v_pol);
      END IF;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_sp', 'sa_inspections_planet_sports_det', 'sa_inspections_planet_sports_sp'] LOOP
    SELECT count(*) INTO v_n FROM pg_policies
    WHERE schemaname = 'public' AND tablename = v_tbl AND cmd IN ('INSERT', 'ALL');
    IF v_n <> 1 THEN
      problems := problems || format('expected exactly one INSERT policy on %s, found %s', v_tbl, v_n);
    END IF;
    FOR v_pol, v_check IN
      SELECT p.policyname, p.with_check FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = v_tbl AND p.roles = '{authenticated}'
        AND ((p.policyname = v_tbl || ': sa insert' AND p.cmd = 'INSERT') OR (p.policyname = v_tbl || ': owner update' AND p.cmd = 'UPDATE'))
    LOOP
      IF v_check IS NULL OR v_check NOT LIKE '%submitted_by = %' OR v_check NOT LIKE '%is_active_user%'
         OR v_check NOT LIKE v_tie_like OR v_check NOT LIKE '%OR ( SELECT is_admin_tier() AS is_admin_tier)%' THEN
        problems := problems || format('"%s" does not tie sa_id to the caller''s own / linked record with the admin-tier arm', v_pol);
      END IF;
    END LOOP;
    SELECT count(*) INTO v_n FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = v_tbl AND p.roles = '{authenticated}'
      AND ((p.policyname = v_tbl || ': sa insert' AND p.cmd = 'INSERT') OR (p.policyname = v_tbl || ': owner update' AND p.cmd = 'UPDATE'));
    IF v_n <> 2 THEN
      problems := problems || format('%s: expected the "sa insert" and "owner update" policies TO authenticated, found %s', v_tbl, v_n);
    END IF;
    -- the second layer the policies sit on top of
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = format('public.%I', v_tbl)::regclass AND NOT t.tgisinternal
                     AND t.tgenabled IN ('O', 'A') AND t.tgfoid = 'public.enforce_inspection_owner_columns()'::regprocedure
                     AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16   -- ROW, BEFORE, INSERT, UPDATE
                     AND t.tgqual IS NULL AND cardinality(t.tgattr::int2[]) = 0) THEN                                -- no WHEN, no OF <columns>
      problems := problems || format('%s: the enforce_inspection_owner_columns trigger is missing, not firing for ordinary sessions, or not BEFORE INSERT OR UPDATE FOR EACH ROW (no WHEN / OF)', v_tbl);
    END IF;
  END LOOP;

  -- the sa_id freeze trigger: present, enabled, BEFORE UPDATE OF sa_id, row-level, on the guard function
  SELECT count(*) INTO v_n FROM pg_trigger t
  WHERE t.tgrelid = 'public.sa_critical_incidents'::regclass AND t.tgname = 'trg_ci_guard_sa_id' AND NOT t.tgisinternal
    AND t.tgenabled IN ('O', 'A')    -- 'R' (replica-only) never fires for a PostgREST session
    AND t.tgqual IS NULL
    AND t.tgfoid = 'public.ci_guard_sa_id()'::regprocedure
    AND (t.tgtype & 1) = 1      -- ROW
    AND (t.tgtype & 2) = 2      -- BEFORE
    AND (t.tgtype & 16) = 16    -- UPDATE
    AND (t.tgtype & (4 | 8 | 32)) = 0   -- not INSERT / DELETE / TRUNCATE
    AND EXISTS (SELECT 1 FROM unnest(t.tgattr::int2[]) a(attnum)
                JOIN pg_attribute att ON att.attrelid = t.tgrelid AND att.attnum = a.attnum WHERE att.attname = 'sa_id');
  IF v_n <> 1 THEN
    problems := problems || 'trigger trg_ci_guard_sa_id missing, not firing for ordinary sessions, or not BEFORE UPDATE OF sa_id FOR EACH ROW (no WHEN) on ci_guard_sa_id()'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.ci_guard_sa_id()'::regprocedure AND prosecdef) THEN
    problems := problems || 'ci_guard_sa_id() must be SECURITY INVOKER (it branches on current_user)'::text;
  END IF;
  IF has_function_privilege('anon', 'public.ci_guard_sa_id()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.ci_guard_sa_id()', 'EXECUTE') THEN
    problems := problems || 'ci_guard_sa_id() is executable by anon / authenticated (PUBLIC or a role grant)'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_sibling_tables_own_sa postcondition failed (% problem(s)): %', array_length(problems, 1), array_to_string(problems, '; ');
  END IF;
END $post$;
-- END SA SIBLING OWN
