-- 20261006090000_planet_sports_inspection_active_user.sql
-- F5 — Planet Sports inspection SELECT / INSERT policies (and the inspection
-- share-token admin policy) require an ACTIVE signed-in user, exactly like the
-- McDonald's inspection policies they were cloned from.
--
-- THE GAP. The McDonald's tables (sa_inspections_sp / _det) read and insert
-- `TO authenticated` behind `(SELECT is_active_user()) AND …`. The two Planet
-- Sports tables were created with the pre-hardening shape and never wrapped
-- (20260604141000's generator skips `{public}` policies on purpose, and neither
-- PS table is in its target list):
--   * "<t>: sa insert"          FOR INSERT TO public  WITH CHECK (submitted_by = auth.uid())
--   * "<t>: read own or higher" FOR SELECT TO public  USING (own OR sa_id is me OR admin/supervisor)
-- so a profile with status <> 'active' (68 on prod, 0 auth-banned) keeps a valid
-- session that can still INSERT a PS inspection and read every PS row its
-- predicate admits — all 881 for the one inactive elevated account.
-- inspection_share_tokens."inspection_share_tokens_admin_all" (FOR ALL TO
-- authenticated, admin only) had the same hole: no is_active_user().
--
-- THE FIX. Recreate those five policies in the McDonald's shape, names
-- unchanged:
--   * PS "sa insert" / "read own or higher" (x2 tables): TO authenticated,
--     `(SELECT public.is_active_user()) AND (<existing predicate, verbatim>)`.
--     The read predicate is the LIVE text from 20261002090000 (own OR the
--     caller's employee row via user_id / linked_user_ids OR admin/supervisor).
--   * inspection_share_tokens_admin_all: the existing admin EXISTS wrapped with
--     `(SELECT public.is_active_user()) AND …` in BOTH USING and WITH CHECK.
-- The PS "admin update" / "owner update" policies are already
-- `TO authenticated` + is_active_user() (20261005100100) and are not touched.
--
-- WHAT DOES NOT CHANGE.
--   * is_active_user() is SECURITY DEFINER, EXECUTE-granted to `authenticated`
--     (20260604140001) — the McDonald's policies already call it as that role.
--   * Anon already holds nothing on the PS tables (20260910200000) or on
--     inspection_share_tokens (REVOKE ALL FROM anon in 20260624140000), so
--     narrowing `TO public` to `TO authenticated` changes no reachable path.
--   * The public client share link (app/inspection/share/[token]) reads through
--     lib/inspections/fetch-shared-inspection.ts on the SERVICE-ROLE client for
--     both the token and the inspection row — it bypasses RLS and never
--     depended on these policies. Every other inspection_share_tokens call site
--     (share-actions.ts, share-links/load.ts + actions.ts, the SA list/detail
--     "link live" chips, share-token-purge cron) also uses createAdminClient().
--   * The PS submit actions (planet-sports/inspection/actions.ts, det/actions.ts)
--     insert with the signed-in SA's session, so an inactive SA is now refused —
--     the same outcome the McDonald's forms already give.
--
-- Safe to apply before or after the code deploy (no app change). Runs in the
-- migration's own transaction: the DROP + CREATE pairs and the postcondition are
-- atomic, so no request sees a table without its policy.

-- BEGIN POLICIES
-- ── Planet Sports SP ────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "sa_inspections_planet_sports_sp: sa insert" ON public.sa_inspections_planet_sports_sp;
CREATE POLICY "sa_inspections_planet_sports_sp: sa insert" ON public.sa_inspections_planet_sports_sp
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND (submitted_by = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "sa_inspections_planet_sports_sp: read own or higher" ON public.sa_inspections_planet_sports_sp;
CREATE POLICY "sa_inspections_planet_sports_sp: read own or higher" ON public.sa_inspections_planet_sports_sp
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

-- ── Planet Sports DET ───────────────────────────────────────────────────────
DROP POLICY IF EXISTS "sa_inspections_planet_sports_det: sa insert" ON public.sa_inspections_planet_sports_det;
CREATE POLICY "sa_inspections_planet_sports_det: sa insert" ON public.sa_inspections_planet_sports_det
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND (submitted_by = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "sa_inspections_planet_sports_det: read own or higher" ON public.sa_inspections_planet_sports_det;
CREATE POLICY "sa_inspections_planet_sports_det: read own or higher" ON public.sa_inspections_planet_sports_det
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

-- ── Inspection share tokens (admin) ─────────────────────────────────────────
DROP POLICY IF EXISTS inspection_share_tokens_admin_all ON public.inspection_share_tokens;
CREATE POLICY inspection_share_tokens_admin_all ON public.inspection_share_tokens
  FOR ALL TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND EXISTS (SELECT 1 FROM public.profiles
                WHERE profiles.id = (SELECT auth.uid()) AND profiles.roles @> ARRAY['admin'::text])
  )
  WITH CHECK (
    (SELECT public.is_active_user())
    AND EXISTS (SELECT 1 FROM public.profiles
                WHERE profiles.id = (SELECT auth.uid()) AND profiles.roles @> ARRAY['admin'::text])
  );
-- END POLICIES

-- BEGIN VERIFY
-- Postcondition, read from the CATALOG (repository SQL alone is not proof): every
-- policy on the two Planet Sports tables and on inspection_share_tokens is
-- `{authenticated}` only and mentions is_active_user(); the five recreated
-- policies exist exactly once. Accumulates, then raises once, so a red log is the
-- whole worklist. Every append is typed text via format().
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  pol      record;
  n        int;
  expected text[] := ARRAY[
    'sa_inspections_planet_sports_sp|sa_inspections_planet_sports_sp: sa insert',
    'sa_inspections_planet_sports_sp|sa_inspections_planet_sports_sp: read own or higher',
    'sa_inspections_planet_sports_det|sa_inspections_planet_sports_det: sa insert',
    'sa_inspections_planet_sports_det|sa_inspections_planet_sports_det: read own or higher',
    'inspection_share_tokens|inspection_share_tokens_admin_all'
  ];
  e        text;
BEGIN
  FOR pol IN
    SELECT tablename, policyname, cmd, roles::text AS roles, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('sa_inspections_planet_sports_sp', 'sa_inspections_planet_sports_det', 'inspection_share_tokens')
  LOOP
    IF pol.roles <> '{authenticated}' THEN
      problems := problems || format('%s / %s: roles are %s, expected {authenticated}', pol.tablename, pol.policyname, pol.roles);
    END IF;
    IF coalesce(pol.qual, '') NOT LIKE '%is_active_user%'
       AND coalesce(pol.with_check, '') NOT LIKE '%is_active_user%' THEN
      problems := problems || format('%s / %s: does not mention is_active_user()', pol.tablename, pol.policyname);
    END IF;
  END LOOP;

  FOREACH e IN ARRAY expected LOOP
    SELECT count(*) INTO n FROM pg_policies
    WHERE schemaname = 'public' AND tablename = split_part(e, '|', 1) AND policyname = split_part(e, '|', 2);
    IF n <> 1 THEN
      problems := problems || format('%s: expected exactly 1 policy, found %s', e, n);
    END IF;
  END LOOP;

  IF NOT has_function_privilege('authenticated', 'public.is_active_user()', 'EXECUTE') THEN
    problems := problems || format('authenticated cannot EXECUTE public.is_active_user()');
  END IF;

  IF array_length(problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'planet_sports_inspection_active_user: % postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
-- END VERIFY
