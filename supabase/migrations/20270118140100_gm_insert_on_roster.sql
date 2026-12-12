-- 20270118140100_gm_insert_on_roster.sql
--
-- A supervisor may file a movement only for a guard on their own roster, enforced by the database (#2838; app half #2863).
--
-- WHY. A supervisor can file any supervisor-filable movement (sick / emergency / educational / paternity / maternity / 201-completion /
-- training leave, under_investigation, awol_confirmed, on_duty_borrowed, backout) against ANY guard, as long as the form names a detachment
-- they run. The app checked only the detachment (assertDetachmentAccess); the roster check ran for request_back_to_duty alone. The permissive
-- "gmv: insert own" checks only is_active_user() AND submitted_by = auth.uid(), and the restrictive "gmv: rbtd insert on roster" narrows
-- request_back_to_duty only, so a direct table insert by any active account could put a pending row for any guard into any detachment's queue.
--
-- WHAT CHANGES.
--  1. public.can_file_movement_for_guard(p_guard_id, p_detachment_id): true when the caller is an active supervisor, the row's detachment is
--     one they supervise (detachment_supervisors; mirrors assertDetachmentAccess), AND the guard is on the roster of THAT SAME detachment, as
--     the supervisor roster page shows it: an employee_type of guard / supervisor / sa (an office employee at the site is refused), whose
--     current detachment is the row's, or whose employee status is still 'borrowed' with an OPEN loan (on_duty_borrowed, review_status
--     'borrowed', returned_at null) whose home (prior_detachment_id) is the row's (a stale loan, status moved on, is refused). A supervisor of
--     D1 and D2 therefore cannot file a D1 guard into D2. Same rule as the app's isGuardOnRoster; no pool leg.
--  2. A new RESTRICTIVE INSERT policy "gmv: supervisor insert on roster" for every movement type: an admin-tier caller passes (the admin
--     section rules stay in the app, requireSectionEdit; the DAR relief loan files on_duty_borrowed as an admin under the 'manhour' key, so a
--     deployment-section rule would break it), anyone else needs the helper. "gmv: rbtd insert on roster" is untouched and still adds the
--     deployment-section rule for back-to-duty; for a supervisor's back-to-duty row both policies apply and agree on the guard legs.
--  Who inserts today (audited 2026-12-02): session-client supervisor filings (lib/movements/submit.ts), admin-only paths (gm_file_movement,
--  bulk_apply_guard_movement, the new_guard row), and SECURITY DEFINER / service_role paths that bypass RLS. Only the supervisor roster /
--  quick-file path is narrowed.
--
-- POLICY NAME. Postgres evaluates restrictive policies in name order and reports the first one that fails. "gmv: supervisor insert on roster"
-- sorts AFTER "gmv: rbtd insert on roster", so a refused back-to-duty row keeps naming the rbtd policy.
--
-- WHOSE ROSTER. One employee per login, exactly as can_file_rbtd_for_guard: the row whose user_id is the login wins; else exactly one row
-- holding it in linked_user_ids; two or more primaries or two or more aliases = nobody (deny).
--
-- INLINED ON PURPOSE. This helper does NOT call can_file_rbtd_for_guard: 20270115100300 is apply-after-deploy and may not be live when this
-- file auto-applies. The DO block below asserts everything this file relies on exists.
--
-- ROLLOUT. Narrowing only. Old code + new policy refuses only out-of-roster supervisor filings, which is the intent; new code + old policy is
-- the app check alone. Locking: CREATE POLICY takes a brief table lock; lock_timeout 5s gives up rather than queue behind a long writer.
-- Verify after apply: pg_policy row (restrictive, INSERT, {authenticated}), pg_proc.prosrc + proacl of can_file_movement_for_guard.
-- BACKOUT: DROP POLICY "gmv: supervisor insert on roster" ON public.guard_movement_reports; DROP FUNCTION public.can_file_movement_for_guard(uuid, uuid);
CREATE OR REPLACE FUNCTION public.can_file_movement_for_guard(p_guard_id uuid, p_detachment_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  WITH m AS (
    SELECT e.id, (e.user_id = (SELECT auth.uid())) AS is_primary
      FROM public.employees e
     WHERE (SELECT auth.uid()) IS NOT NULL AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
  ), me AS (
    SELECT CASE
      WHEN (SELECT count(*) FROM m WHERE is_primary) = 1 THEN (SELECT id FROM m WHERE is_primary)
      WHEN (SELECT count(*) FROM m WHERE is_primary) = 0 AND (SELECT count(*) FROM m) = 1 THEN (SELECT id FROM m)
    END AS id
  )
  SELECT coalesce((
    (SELECT public.is_active_user())
    AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['supervisor'::text]
    AND p_detachment_id IN (
      SELECT ds.detachment_id
        FROM public.detachment_supervisors ds
       WHERE ds.employee_id = (SELECT id FROM me))
    AND EXISTS (
      SELECT 1
        FROM public.employees g
       WHERE g.id = p_guard_id
         AND g.employee_type IN ('guard', 'supervisor', 'sa')
         AND (
           g.detachment_id = p_detachment_id
           OR (
             g.status = 'borrowed'
             AND EXISTS (
               SELECT 1
                 FROM public.guard_movement_reports l
                WHERE l.guard_id = g.id
                  AND l.movement_type = 'on_duty_borrowed'
                  AND l.review_status = 'borrowed'
                  AND l.returned_at IS NULL
                  AND l.prior_detachment_id = p_detachment_id))
         )
    )
  ), false)
$fn$;
COMMENT ON FUNCTION public.can_file_movement_for_guard(uuid, uuid) IS
  'May the caller (auth.uid()) file a movement row for this guard into this detachment as a supervisor: an active supervisor who supervises the row''s detachment, where the guard (guard / supervisor / sa) is on the roster: current detachment, or home of the guard''s open loan while their status is still borrowed. Used by "gmv: supervisor insert on roster" (#2838).';
REVOKE ALL ON FUNCTION public.can_file_movement_for_guard(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_file_movement_for_guard(uuid, uuid) TO authenticated, service_role;

DO $pol$
DECLARE
  v_pol record;
  problems text[] := ARRAY[]::text[];
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- What this file relies on exists (it does not depend on 20270115100300).
  IF to_regprocedure('public.is_active_user()') IS NULL THEN problems := problems || format('public.is_active_user() is missing'); END IF;
  IF to_regprocedure('public.is_admin_tier()') IS NULL THEN problems := problems || format('public.is_admin_tier() is missing'); END IF;
  IF to_regclass('public.detachment_supervisors') IS NULL THEN problems := problems || format('public.detachment_supervisors is missing'); END IF;
  IF (SELECT count(*) FROM pg_attribute a
       WHERE a.attrelid = 'public.employees'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('id', 'user_id', 'linked_user_ids', 'detachment_id', 'employee_type', 'status')) <> 6 THEN
    problems := problems || format('public.employees lacks one of id / user_id / linked_user_ids / detachment_id / employee_type / status');
  END IF;
  IF to_regclass('public.detachment_supervisors') IS NOT NULL AND (SELECT count(*) FROM pg_attribute a
       WHERE a.attrelid = 'public.detachment_supervisors'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('employee_id', 'detachment_id')) <> 2 THEN
    problems := problems || format('public.detachment_supervisors lacks employee_id / detachment_id');
  END IF;
  IF (SELECT count(*) FROM pg_attribute a
       WHERE a.attrelid = 'public.guard_movement_reports'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('guard_id', 'detachment_id', 'movement_type', 'review_status', 'returned_at', 'prior_detachment_id')) <> 6 THEN
    problems := problems || format('public.guard_movement_reports lacks one of guard_id / detachment_id / movement_type / review_status / returned_at / prior_detachment_id');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'gm_insert_on_roster: % precondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;

  DROP POLICY IF EXISTS "gmv: supervisor insert on roster" ON public.guard_movement_reports;
  CREATE POLICY "gmv: supervisor insert on roster" ON public.guard_movement_reports
    AS RESTRICTIVE FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT public.is_active_user())
      AND (
        CASE WHEN (SELECT public.is_admin_tier())
             THEN true
             ELSE (SELECT public.can_file_movement_for_guard(guard_id, detachment_id))
        END)
    );

  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol
    FROM pg_policy p
   WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: supervisor insert on roster';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'a' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    problems := problems || format('policy "gmv: supervisor insert on roster" is not a restrictive INSERT policy for authenticated');
  END IF;
  IF has_function_privilege('anon', 'public.can_file_movement_for_guard(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('public', 'public.can_file_movement_for_guard(uuid, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.can_file_movement_for_guard(uuid, uuid)', 'EXECUTE') THEN
    problems := problems || format('can_file_movement_for_guard grants are wrong (authenticated only; not anon / PUBLIC)');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'gm_insert_on_roster: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $pol$;
