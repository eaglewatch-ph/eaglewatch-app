-- Resignation records PR 3b, part 1 (#2607 ruling f; owner 2026-11-29): WHO may act on a Resignation movement the nightly run files, and WHO is told.
--
-- WHAT. Three small functions, no table, no trigger (the row guard that uses them is a later file):
--  (1) resignation_section_edit_ok(classifications, section): the SQL twin of canEditSection's "any allowing classification wins": true when SOME
--      classification carries neither an `all` nor a `write` restriction on the section (admin_section_restrictions). No classification => false.
--      The super admin / department manager bypass is NOT here (the caller adds it, as the TS helper does before its loop).
--  (2) resignation_sweep_actor_ok(uid): an ACTIVE account with an admin-tier role that is a super admin or department manager, OR (can edit the
--      Deployment section AND (holds the legacy discipline_officer role OR (has the `discipline` classification AND can edit the Discipline
--      section) OR has the `deployment` classification)). HR, medical and unclassified admins are refused. The Deployment-edit term is decision 11:
--      the row lives on Guard Movement, so the database, the action gate (requireAdminSectionEdit('deployment')) and the notice link (the Deployment
--      layout) never disagree. Twin of canActOnAutoFiledResignation (lib/admin-rbac/access.ts); one case table runs through both.
--  (3) resignation_movement_staff_users(): who is TOLD (owner: "Discipline Officer and someone from Deployment, not HR"): active profiles with the
--      `discipline` or `deployment` admin classification (or the discipline_officer role) that pass resignation_sweep_actor_ok, so every recipient can
--      open the link and act. Super admins and department managers may act but are not notified.
--
-- All three are service-role only (the nightly run and the row guard call them as their owner). resignation_section_edit_ok and
-- resignation_sweep_actor_ok are SECURITY DEFINER because they read admin_section_restrictions / profiles on behalf of any caller; the audience
-- function is plain INVOKER (it reads profiles like resignation_hr_users). No data is written.
--
-- BACKOUT: drop the three functions (nothing references them until the later files); nothing else changes.
-- replay-ok: no production-keyed assertion.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.resignation_section_edit_ok(p_classifications text[], p_section text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM unnest(COALESCE(p_classifications, ARRAY[]::text[])) AS c(cls)
     WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                        WHERE r.classification = c.cls AND r.section_key = p_section AND r.restricted_action IN ('all', 'write'))
  );
$$;

CREATE OR REPLACE FUNCTION public.resignation_sweep_actor_ok(p_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE((
    SELECT pf.status = 'active'
       AND public.has_admin_tier_role(pf.roles)
       AND (   pf.roles && ARRAY['super_admin', 'department_manager']::text[]
            OR (    public.resignation_section_edit_ok(pf.admin_classifications, 'deployment')
                AND (   'discipline_officer' = ANY (pf.roles)
                     OR ('discipline' = ANY (pf.admin_classifications) AND public.resignation_section_edit_ok(pf.admin_classifications, 'discipline'))
                     OR 'deployment' = ANY (pf.admin_classifications))))
      FROM public.profiles pf
     WHERE pf.id = p_uid
  ), false);   -- NULL uid or no profile => false
$$;

CREATE OR REPLACE FUNCTION public.resignation_movement_staff_users()
RETURNS TABLE (user_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT pf.id
    FROM public.profiles pf
   WHERE pf.status = 'active'
     AND (pf.admin_classifications && ARRAY['discipline', 'deployment']::text[] OR 'discipline_officer' = ANY (pf.roles))
     AND public.resignation_sweep_actor_ok(pf.id)
     -- and can OPEN the link: canViewSection (the Deployment layout) = bypass, or some classification with no all / read restriction (R1-B4)
     AND (pf.roles && ARRAY['super_admin', 'department_manager']::text[]
          OR EXISTS (SELECT 1 FROM unnest(COALESCE(pf.admin_classifications, ARRAY[]::text[])) AS c(cls)
                      WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                         WHERE r.classification = c.cls AND r.section_key = 'deployment' AND r.restricted_action IN ('all', 'read'))));
$$;

COMMENT ON FUNCTION public.resignation_section_edit_ok(text[], text) IS
  'SQL twin of canEditSection (no super admin / department manager bypass): some classification has no all/write restriction on the section (#2607).';
COMMENT ON FUNCTION public.resignation_sweep_actor_ok(uuid) IS
  'Who may act on a Resignation movement the nightly run filed (#2607, owner 2026-11-29): active admin-tier super admin / department manager, or Discipline / Deployment staff who can edit Deployment. Twin of canActOnAutoFiledResignation.';
COMMENT ON FUNCTION public.resignation_movement_staff_users() IS
  'Who is told when the nightly run files a Resignation movement (#2607): Discipline and Deployment staff who pass resignation_sweep_actor_ok. Not HR, not super admins.';

REVOKE ALL ON FUNCTION public.resignation_section_edit_ok(text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_section_edit_ok(text[], text) TO service_role;
REVOKE ALL ON FUNCTION public.resignation_sweep_actor_ok(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_sweep_actor_ok(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.resignation_movement_staff_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_movement_staff_users() TO service_role;

DO $post$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['public.resignation_section_edit_ok(text[], text)', 'public.resignation_sweep_actor_ok(uuid)', 'public.resignation_movement_staff_users()'] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'resignation sweep people: % must be EXECUTE for service_role only', f;
    END IF;
    IF NOT (SELECT p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = f::regprocedure) THEN
      RAISE EXCEPTION 'resignation sweep people: % must pin search_path', f;
    END IF;
  END LOOP;
  IF NOT (SELECT bool_and(p.prosecdef) FROM pg_proc p
           WHERE p.oid IN ('public.resignation_section_edit_ok(text[], text)'::regprocedure, 'public.resignation_sweep_actor_ok(uuid)'::regprocedure)) THEN
    RAISE EXCEPTION 'resignation sweep people: the two decision functions must be SECURITY DEFINER';
  END IF;
END
$post$;
