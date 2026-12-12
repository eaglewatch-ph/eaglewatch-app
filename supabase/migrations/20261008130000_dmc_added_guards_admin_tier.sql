-- DMC roster (dmc_added_guards): the DB side follows the admin tier.
--
-- WHY. Owner decision 2026-10-08: the DMC roster write path (Add Guard / remove,
-- plus the roster read behind it) is open to sa, supervisor and the whole admin
-- tier (admin | super_admin | department_manager, isAdminRole in lib/roles.ts).
-- The app gate (lib/dmc-add-guard.ts) and rosterScope (lib/dmc/roster-scope.ts)
-- now admit the tier, but the table's policies keyed on the literal `admin`
-- role: a super_admin / department_manager whose profile lacks the injected
-- `admin` bit (invariant #18) passed the app gate and was then refused by RLS on
-- the session-client writes (addGuardToDmc's upsert, removeAddedGuard's delete)
-- and saw an empty roster. App gate and RLS must admit exactly the same set.
--
-- HOW (live pg_policies read 2026-10-08, all TO authenticated):
--   * SELECT "dmc_added_guards: sa supervisor admin read"
--       USING (is_active_user() AND roles && ARRAY['sa','supervisor','admin'])
--   * INSERT "… insert"
--       WITH CHECK (is_active_user() AND added_by = auth.uid() AND roles && same array)
--   * DELETE "… delete"  USING (same as read)
--   * there is no UPDATE policy (and none is added: the roster is insert / delete only).
--   Each policy is dropped and recreated under the SAME name with the SAME
--   predicate (is_active_user() wrapper and the added_by pin kept); only the array
--   changes, to sa, supervisor, admin, super_admin, department_manager. The tier is
--   spelled out in full rather than relying on the injected `admin` bit (invariant
--   #18), the same way 20261007150000_sa_other_activities_write_rls.sql does.
--
-- NOT touched, on purpose: the detachment scope. These policies are role-only; the
-- per-detachment scope (supervisor -> getAccessibleDetachmentIds, SA -> a store in
-- the detachment) is enforced in the app by scopeError, exactly as before.
-- dmc_claim_free_text_placeholder writes the table as service_role (no RLS) and is
-- unchanged. Replay-safe: DROP POLICY IF EXISTS before every CREATE.

-- BEGIN POLICIES
DROP POLICY IF EXISTS "dmc_added_guards: sa supervisor admin read" ON public.dmc_added_guards;
CREATE POLICY "dmc_added_guards: sa supervisor admin read" ON public.dmc_added_guards
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text, 'super_admin'::text, 'department_manager'::text]
  );

DROP POLICY IF EXISTS "dmc_added_guards: sa supervisor admin insert" ON public.dmc_added_guards;
CREATE POLICY "dmc_added_guards: sa supervisor admin insert" ON public.dmc_added_guards
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT is_active_user())
    AND added_by = (SELECT auth.uid())
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text, 'super_admin'::text, 'department_manager'::text]
  );

DROP POLICY IF EXISTS "dmc_added_guards: sa supervisor admin delete" ON public.dmc_added_guards;
CREATE POLICY "dmc_added_guards: sa supervisor admin delete" ON public.dmc_added_guards
  FOR DELETE TO authenticated
  USING (
    (SELECT is_active_user())
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text, 'super_admin'::text, 'department_manager'::text]
  );

-- Postcondition: exactly these three policies (a differently-named permissive one,
-- or an UPDATE / ALL policy, would be OR'd in and silently widen the table), and
-- each one's predicate names the full tier. Reads the catalog (pg_policies), which
-- the replay builds, so it is correct to raise from zero too. Problems accumulate
-- and raise once.
DO $$
DECLARE
  expected constant text[] := ARRAY[
    'SELECT|dmc_added_guards: sa supervisor admin read',
    'INSERT|dmc_added_guards: sa supervisor admin insert',
    'DELETE|dmc_added_guards: sa supervisor admin delete'];
  actual   text[];
  problems text[] := ARRAY[]::text[];
  r        text;
  p        record;
  t        text;
BEGIN
  SELECT coalesce(array_agg(cmd || '|' || policyname ORDER BY cmd, policyname), ARRAY[]::text[])
    INTO actual
    FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'dmc_added_guards';
  FOREACH r IN ARRAY expected LOOP
    IF NOT r = ANY (actual) THEN problems := problems || format('missing policy %s', r); END IF;
  END LOOP;
  FOREACH r IN ARRAY actual LOOP
    IF NOT r = ANY (expected) THEN problems := problems || format('unexpected policy %s', r); END IF;
  END LOOP;
  FOR p IN
    SELECT cmd, policyname, roles, coalesce(qual, '') AS qual, coalesce(with_check, '') AS with_check
      FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'dmc_added_guards'
       AND cmd || '|' || policyname = ANY (expected)
  LOOP
    t := p.qual || ' ' || p.with_check;
    IF p.roles IS DISTINCT FROM ARRAY['authenticated']::name[] THEN
      problems := problems || format('%s is not TO authenticated only', p.policyname);
    END IF;
    IF t NOT LIKE '%''super_admin''%' OR t NOT LIKE '%''department_manager''%' OR t NOT LIKE '%''supervisor''%'
       OR t NOT LIKE '%''sa''%' OR t NOT LIKE '%''admin''%' THEN
      problems := problems || format('%s does not name the full role tier', p.policyname);
    END IF;
    IF t NOT LIKE '%is_active_user%' THEN
      problems := problems || format('%s lost the is_active_user() wrapper', p.policyname);
    END IF;
    IF p.cmd = 'INSERT' AND p.with_check NOT LIKE '%added_by%' THEN
      problems := problems || format('%s lost the added_by pin', p.policyname);
    END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'dmc_added_guards policy postcondition: % problem(s)\n  - %',
      cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $$;
-- END POLICIES
