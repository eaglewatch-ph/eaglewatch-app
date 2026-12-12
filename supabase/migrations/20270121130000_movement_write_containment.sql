-- #2900 PR 0 (containment, database only): an admin who may not edit Deployment can no longer rewrite, delete or hand-insert applied guard movements.
--
-- WHAT WAS WRONG. "gmv: admin update" and "gmv: admin delete" admit EVERY active admin-tier user, whatever their classification, and "gmv: supervisor insert on roster" admits an
-- admin-tier insert of any row. The app gates every movement write on Deployment edit access (requireSectionEdit('deployment')), but the database did not: an admin whose
-- classification is read-only on Deployment (or who has none) could change or delete any movement, and insert an already-applied one, by calling the table (or an INVOKER function that
-- writes it) directly. Only request_back_to_duty rows had a Deployment-edit rule (20270115100300). gm_revert_request_restoring_guard also wrote the guard, the request and the audit
-- BEFORE it looked at the movement, so for such an admin the movement delete could be hidden while everything else committed.
--
-- WHAT THIS DOES (no app change; the old app already satisfies every rule below, so this is applied BEFORE the merge):
--   1. public.can_edit_admin_section(p_key text): the SQL twin of canEditSection(access, p_key) (lib/admin-rbac/access.ts) WITH the admin tier inside: is_active_user() AND is_admin_tier()
--      AND (an active super_admin / department_manager, else a classification with no 'all' / 'write' restriction on that section_key). The tier is inside because nothing in the database
--      ties a classification to an admin role, so a supervisor with a leftover classification would otherwise pass (F1). can_edit_deployment_section() is left as it is: the existing
--      policies pair it with is_admin_tier(). Keys in use: 'deployment', 'human-resources', 'manhour' (the requireSectionEdit call sites and admin_section_restrictions).
--   2. Two RESTRICTIVE policies for authenticated, ALL movement types: UPDATE (USING and WITH CHECK) and DELETE (USING), each "NOT is_admin_tier() OR can_edit_deployment_section()". The same
--      predicate on both, so a movement an admin cannot update they cannot delete either. The RBTD-only restrictive policies stay.
--   3. public.gm_admin_insert_allowed(...) + a RESTRICTIVE INSERT policy whose WITH CHECK is one call to it. VOLATILE SECURITY DEFINER (search_path = '', lock_timeout 5s), EXECUTE for authenticated only: the
--      policy runs as the caller, and its sub-reads (employees, dar_entries, guard_movement_reports) must not depend on the caller's own row access. VOLATILE on purpose: each of its
--      statements takes a fresh snapshot, so after it has waited for the guard row lock it sees a concurrent committed movement, and rows an earlier tuple of the same multi-row INSERT
--      wrote (a STABLE function would read the calling statement's snapshot and let each of them pass as "the first movement"). A REPEATABLE READ / SERIALIZABLE transaction keeps its first
--      snapshot whatever the function does, so both narrowed shapes refuse such a transaction (P0001 movement_insert_isolation, before the lock). It answers true for a caller outside the admin
--      tier (the born-state trigger governs them), for a Deployment editor, for a row born UNAPPLIED as pending / needs_review (what a supervisor may already file), and for exactly two
--      shapes the old app writes without Deployment edit:
--        HR  : createEmployee's new_guard row (employees/actions.ts): new_guard, acknowledged, applied, no prior state, submitted_by = reviewer_id = the caller, effective date today or
--              yesterday (PHT; the app sends the date fixed at request start, so a create straddling midnight still passes), HR edit, the guard created in the last 15 minutes in the row's
--              detachment, and no other movement for the guard (checked with the guard row locked).
--        Manhour: the relief loan gm_file_relief_coverage files (via gm_file_movement): on_duty_borrowed, borrowed, applied, submitted_by = reviewer_id = the caller, Manhour edit, the prior state is
--              the guard's current status and store (the loan's own detachment is the SOURCE store the DAR names, which need not be the guard's current store), the guard has NO
--              open loan at all (stricter than gm_file_relief_coverage step 5, which exempts a same-key loan: the relief path files that one as a needs_review duplicate, born
--              unapplied, so it passes the unapplied branch above; an applied same-key loan from a direct insert would be a second open loan), and a dar_entries row exists for the
--              borrowed-to store on the effective date. The guard row is locked before the checks.
--      Anything else from an admin without Deployment edit is refused (42501 on a direct insert).
--   3b. employees.created_at is the database's for a user session: the HR window above trusts created_at, and authenticated has table-wide INSERT and UPDATE on employees (an HR editor could
--      otherwise set it to now() for an old guard, or to a future date on a new one so the window never closes). A BEFORE INSERT OR UPDATE OF created_at trigger (INVOKER, current_user
--      branch, invariant 17): on INSERT it sets created_at := now() for authenticated / anon (silently, like the column default); on UPDATE it raises 42501 for them if the value changes.
--      service_role, postgres and SECURITY DEFINER functions keep the value they give. No session path in app/, lib/ or any INVOKER migration function sends the column (checked 2026-12-07).
--   4. gm_revert_request_restoring_guard (newest body 20270117100800, md5 8610ddd48f9eacea68fbc5d3843a3755) restated with TWO additions and nothing else: a first statement that refuses (42501)
--      unless can_edit_admin_section('deployment'), and, right after the movement delete, P0002 when the delete removed no row and did not hit the kept-on-foreign-key branch (the delete
--      is now filtered by the DELETE policy, and without the check the guard restore, the request update and the audit row would commit with the movement still there). P0002 is already
--      mapped to the "guard record was not updated" message (lib/guard-requests/status-transitions.ts). Same signature, SECURITY INVOKER, same SET clauses and grants.
--      md5 pin: the live body must be the old one (or this file's, on a re-run) or the migration raises and changes nothing.
--
-- BEHAVIOUR CHANGE. An admin without Deployment edit access can no longer cancel or un-approve a guard request whose movement already exists (the restore): they get the app's refusal
-- message. Before, they could, and the movement delete could not have been refused consistently. Deployment editors are unchanged.
--
-- WHAT IT DOES NOT CLOSE. Deployment editors keep direct writes on the table until the later PRs of #2900 (authorised; the status quo for that role). An HR editor can still insert one new_guard
-- row for a guard created in the last 15 minutes that has no other movement, and a Manhour editor can still insert a loan for a guard with no open loan, whose prior state is the guard's
-- current state, from any source store, for a destination and date that has a DAR entry (the policy cannot tie that row to a coverage row, which is written after the movement, nor
-- check the source store against anything the guard's own record says); both go away when their writers move. Not closed here: the state-machine functions' own checks, the guard-request
-- link, the history problem (plan 2026-12-07-movement-write-lockdown, section 4).
--
-- BACKOUT (owner script, ONE transaction, md5-guarded; run as the migration role; the app is untouched either way):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DO $backout_gmwc$ BEGIN
--     IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> 1
--        OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> '0023a48c24b2118db2d8f8e4c20cd598' THEN
--       RAISE EXCEPTION 'backout: gm_revert_request_restoring_guard is not the body of 20270121130000 (nothing changed)';
--     END IF;
--   END $backout_gmwc$;
--   -- then, verbatim from 20270117100800_undo_swap_keeps_dayoff.sql lines 190-298: the CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard statement (through its closing $function$;)
--   DO $backout_gmwc_check$ BEGIN
--     IF (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> '8610ddd48f9eacea68fbc5d3843a3755' THEN
--       RAISE EXCEPTION 'backout check failed: roll back and look';
--     END IF;
--   END $backout_gmwc_check$;
--   DROP POLICY "gmv: admin insert needs deployment edit or narrowed shape" ON public.guard_movement_reports;
--   DROP POLICY "gmv: admin update needs deployment edit" ON public.guard_movement_reports;
--   DROP POLICY "gmv: admin delete needs deployment edit" ON public.guard_movement_reports;
--   DROP FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid);
--   DROP FUNCTION public.can_edit_admin_section(text);
--   DROP TRIGGER trg_employees_created_at_write_once ON public.employees;
--   DROP FUNCTION public.employees_created_at_write_once();
--   COMMIT;
-- (The restore must come back BEFORE the helper is dropped: the new body calls it. The old body's statements are not repeated here so they cannot drift from the file they come from.)
--
-- ONE transaction (SET LOCAL lock_timeout).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard: the restore function is exactly the body this file was written against (or the one it writes: a re-run) --------------------------------------------------
-- replay-ok: compares the body of a function this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_gmwc$
DECLARE
  v_md5 text;
  v_n   int;
BEGIN
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_restoring_guard';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'movement_write_containment: gm_revert_request_restoring_guard is missing or overloaded (nothing changed)';
  END IF;
  IF v_md5 NOT IN ('8610ddd48f9eacea68fbc5d3843a3755', '0023a48c24b2118db2d8f8e4c20cd598') THEN
    RAISE EXCEPTION 'movement_write_containment: gm_revert_request_restoring_guard is not the body this migration was written against (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
END
$guard_gmwc$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. can_edit_admin_section: canEditSection(access, p_key) for the caller, with the admin tier inside
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Same section rule as can_edit_deployment_section() (20270115100300): an active super_admin / department_manager always; any other admin needs one classification with no 'all' or 'write'
-- restriction on the section (an unclassified admin cannot write). A NULL key is refused (a NULL section_key would match no restriction row and so look unrestricted).
-- BACKOUT: DROP FUNCTION public.can_edit_admin_section(text);
CREATE OR REPLACE FUNCTION public.can_edit_admin_section(p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT COALESCE(
    p_key IS NOT NULL
    AND (SELECT public.is_active_user())
    AND (SELECT public.is_admin_tier())
    AND EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = p_key AND r.restricted_action IN ('all', 'write'))
           )
         )
    ),
    false)
$fn$;
COMMENT ON FUNCTION public.can_edit_admin_section(text) IS
  'Mirror of canEditSection(access, p_key) for the caller (auth.uid()), admin tier included: active, admin tier, and a super_admin / department_manager, else a classification with no all/write restriction on p_key. NULL key: false. Used by gm_admin_insert_allowed and gm_revert_request_restoring_guard (#2900 PR 0).';
REVOKE ALL ON FUNCTION public.can_edit_admin_section(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_edit_admin_section(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. UPDATE and DELETE: an admin-tier caller needs Deployment edit, every movement type
-- ---------------------------------------------------------------------------------------------------------------------------------
-- BACKOUT: DROP POLICY "gmv: admin update needs deployment edit" ON public.guard_movement_reports; DROP POLICY "gmv: admin delete needs deployment edit" ON public.guard_movement_reports;
DO $pol_ud$
DECLARE
  v_pol record;
BEGIN
  DROP POLICY IF EXISTS "gmv: admin update needs deployment edit" ON public.guard_movement_reports;
  CREATE POLICY "gmv: admin update needs deployment edit" ON public.guard_movement_reports
    AS RESTRICTIVE FOR UPDATE TO authenticated
    USING (NOT (SELECT public.is_admin_tier()) OR (SELECT public.can_edit_deployment_section()))
    WITH CHECK (NOT (SELECT public.is_admin_tier()) OR (SELECT public.can_edit_deployment_section()));

  DROP POLICY IF EXISTS "gmv: admin delete needs deployment edit" ON public.guard_movement_reports;
  CREATE POLICY "gmv: admin delete needs deployment edit" ON public.guard_movement_reports
    AS RESTRICTIVE FOR DELETE TO authenticated
    USING (NOT (SELECT public.is_admin_tier()) OR (SELECT public.can_edit_deployment_section()));

  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol FROM pg_policy p WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: admin update needs deployment edit';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'w' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    RAISE EXCEPTION 'movement_write_containment: policy "gmv: admin update needs deployment edit" is not a restrictive UPDATE policy for authenticated';
  END IF;
  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol FROM pg_policy p WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: admin delete needs deployment edit';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'd' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    RAISE EXCEPTION 'movement_write_containment: policy "gmv: admin delete needs deployment edit" is not a restrictive DELETE policy for authenticated';
  END IF;
END $pol_ud$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. INSERT: gm_admin_insert_allowed and its restrictive policy
-- ---------------------------------------------------------------------------------------------------------------------------------
-- VOLATILE (not STABLE) on purpose: a STABLE function in a WITH CHECK reads the calling statement's snapshot, so two concurrent inserts, or two rows of one INSERT, would each see "no other
-- movement" for the same guard. A VOLATILE plpgsql function takes a fresh snapshot per statement (and a command-counter bump), so the existence checks below see a concurrent committed row
-- and the rows an earlier tuple of the same statement wrote. The row being checked is not yet in the table when WITH CHECK runs, so it is never "another movement" of itself.
-- That fresh snapshot exists only under READ COMMITTED: a REPEATABLE READ / SERIALIZABLE transaction keeps its first snapshot, and waiting for the guard lock raises no serialization error
-- (the first filer only locked the row), so a second filer could pass the empty-history / open-loan check against the older snapshot. Both narrowed branches therefore refuse a
-- non-read-committed transaction before the lock (same pattern as 20261230100000_employees_one_holder_per_account.sql). PostgREST requests run READ COMMITTED.
-- Order inside a narrowed branch: the cheap shape / role conditions first, then the guard row lock (guard first: the codebase's lock order; lock_timeout 5s raises 55P03 on a longer
-- wait), THEN the existence checks. The relief path already holds the guard lock in its own transaction (a lock this session owns does not block it).
-- Every branch is false unless every condition holds. The PHT date is inline (never current_date). NULL conditions fall through to false.
-- BACKOUT: DROP POLICY "gmv: admin insert needs deployment edit or narrowed shape" ON public.guard_movement_reports; DROP FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid);
CREATE OR REPLACE FUNCTION public.gm_admin_insert_allowed(
  p_guard_id uuid, p_detachment_id uuid, p_movement_type text, p_review_status text, p_applied_to_status boolean,
  p_prior_status text, p_prior_detachment_id uuid, p_submitted_by uuid, p_reviewer_id uuid, p_effective_date date, p_borrowed_to_detachment_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_uid   uuid := (SELECT auth.uid());
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  -- outside the admin tier: unchanged (the born-state trigger governs a supervisor's insert)
  IF NOT COALESCE((SELECT public.is_admin_tier()), false) THEN
    RETURN true;
  END IF;
  -- a Deployment editor keeps direct writes (authorised; the status quo for that role)
  IF public.can_edit_admin_section('deployment') THEN
    RETURN true;
  END IF;
  -- born unapplied and awaiting review: what a supervisor may already file
  IF p_applied_to_status IS NOT TRUE AND p_review_status IN ('pending', 'needs_review') THEN
    RETURN true;
  END IF;
  -- narrowed HR shape: the new_guard row createEmployee writes for the guard it has just created
  IF p_movement_type = 'new_guard' AND p_review_status = 'acknowledged' AND p_applied_to_status IS TRUE
     AND p_prior_status IS NULL AND p_prior_detachment_id IS NULL
     AND v_uid IS NOT NULL AND p_submitted_by = v_uid AND p_reviewer_id = v_uid
     AND p_effective_date IN (v_today, v_today - 1)
     AND public.can_edit_admin_section('human-resources')
  THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_insert_isolation: Filing this movement needs a READ COMMITTED transaction.';
    END IF;
    PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;   -- serialises filings for this guard; the checks below run after it
    IF EXISTS (SELECT 1 FROM public.employees e
                WHERE e.id = p_guard_id AND e.created_at >= now() - interval '15 minutes' AND e.created_at <= now()   -- upper bound: a future-dated row (kept by a definer /
                  AND e.detachment_id = p_detachment_id)                                                                   -- service_role path, or older than 3b) never qualifies
       AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports m WHERE m.guard_id = p_guard_id)
    THEN
      RETURN true;
    END IF;
  END IF;
  -- narrowed Manhour shape: the relief loan gm_file_relief_coverage files (its row detachment is the SOURCE store the DAR names, so it is not compared with the guard's store),
  -- for a guard in the prior state the row claims, with no open loan at all, and a DAR entry for the destination and date
  IF p_movement_type = 'on_duty_borrowed' AND p_review_status = 'borrowed' AND p_applied_to_status IS TRUE
     AND v_uid IS NOT NULL AND p_submitted_by = v_uid AND p_reviewer_id = v_uid
     AND p_borrowed_to_detachment_id IS NOT NULL
     AND public.can_edit_admin_section('manhour')
  THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_insert_isolation: Filing this movement needs a READ COMMITTED transaction.';
    END IF;
    PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.employees e
                WHERE e.id = p_guard_id
                  AND e.status IS NOT DISTINCT FROM p_prior_status AND e.detachment_id IS NOT DISTINCT FROM p_prior_detachment_id)
       -- no open loan at all (the open-loan shape of gm_file_relief_coverage step 5, 20261118120000 lines 188-202, WITHOUT its same-key duplicate exemption: the relief path
       -- files a same-key loan as a needs_review duplicate, born unapplied, which the unapplied branch above admits; an APPLIED same-key loan would be a second open loan)
       AND NOT EXISTS (
         SELECT 1
           FROM public.guard_movement_reports r
          WHERE r.guard_id = p_guard_id
            AND r.movement_type = 'on_duty_borrowed'
            AND r.review_status = 'borrowed'
            AND r.returned_at IS NULL)
       AND EXISTS (SELECT 1 FROM public.dar_entries d WHERE d.detachment_id = p_borrowed_to_detachment_id AND d.work_date = p_effective_date)
    THEN
      RETURN true;
    END IF;
  END IF;
  RETURN false;
END
$fn$;
COMMENT ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) IS
  'WITH CHECK of "gmv: admin insert needs deployment edit or narrowed shape" (#2900 PR 0): true outside the admin tier, for a Deployment editor, for a row born unapplied as pending / needs_review, and for the two narrowed shapes the old app writes (HR new_guard for a guard created in the last 15 minutes with no other movement; Manhour relief loan for a guard with no open loan at all, with a DAR entry; a same-key relief duplicate is born unapplied and passes as such). VOLATILE: the narrowed branches refuse a non-READ COMMITTED transaction (P0001), lock the guard row, then check, so concurrent and multi-row inserts cannot both pass. SECURITY DEFINER, EXECUTE authenticated only.';
REVOKE ALL ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) TO authenticated;

DO $pol_ins$
DECLARE
  v_pol record;
BEGIN
  DROP POLICY IF EXISTS "gmv: admin insert needs deployment edit or narrowed shape" ON public.guard_movement_reports;
  CREATE POLICY "gmv: admin insert needs deployment edit or narrowed shape" ON public.guard_movement_reports
    AS RESTRICTIVE FOR INSERT TO authenticated
    WITH CHECK (public.gm_admin_insert_allowed(
      guard_id, detachment_id, movement_type, review_status, applied_to_status, prior_status, prior_detachment_id,
      submitted_by, reviewer_id, effective_date, borrowed_to_detachment_id));

  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol FROM pg_policy p WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: admin insert needs deployment edit or narrowed shape';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'a' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    RAISE EXCEPTION 'movement_write_containment: policy "gmv: admin insert needs deployment edit or narrowed shape" is not a restrictive INSERT policy for authenticated';
  END IF;
  IF has_function_privilege('anon', 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)', 'EXECUTE')
     OR has_function_privilege('public', 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.can_edit_admin_section(text)', 'EXECUTE')
     OR has_function_privilege('public', 'public.can_edit_admin_section(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.can_edit_admin_section(text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.can_edit_admin_section(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'movement_write_containment: gm_admin_insert_allowed / can_edit_admin_section grants are wrong';
  END IF;
END $pol_ins$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3b. employees.created_at: the database's own value for a user session (the HR window of section 3 trusts it)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- INVOKER guard: current_user is the caller's role (invariant 17), so SECURITY DEFINER functions (current_user = their owner), service_role and postgres pass. UPDATE OF created_at fires
-- only when a statement names the column; on INSERT it fires always. An INSERT from a user session gets now() whatever it sent (silently, like the column default); an UPDATE that
-- changes the value raises 42501.
-- BACKOUT: DROP TRIGGER trg_employees_created_at_write_once ON public.employees; DROP FUNCTION public.employees_created_at_write_once();
CREATE OR REPLACE FUNCTION public.employees_created_at_write_once()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.created_at := now();
    ELSIF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'employees.created_at cannot be changed from a user session.' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
COMMENT ON FUNCTION public.employees_created_at_write_once() IS
  'BEFORE INSERT OR UPDATE OF created_at on employees: a user session (authenticated / anon) gets now() as created_at on INSERT and cannot change it on UPDATE (42501): the HR new_guard window of gm_admin_insert_allowed trusts it. #2900 PR 0, 20270121130000.';
REVOKE ALL ON FUNCTION public.employees_created_at_write_once() FROM PUBLIC, anon, authenticated;

DO $trg_ca$ BEGIN
  DROP TRIGGER IF EXISTS trg_employees_created_at_write_once ON public.employees;
  CREATE TRIGGER trg_employees_created_at_write_once
    BEFORE INSERT OR UPDATE OF created_at ON public.employees
    FOR EACH ROW EXECUTE FUNCTION public.employees_created_at_write_once();
END $trg_ca$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. gm_revert_request_restoring_guard: the 20270117100800 body + the Deployment-edit gate (first statement) + the row-count check after the movement delete
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
  v_mid   uuid;
  v_kept  boolean := false;
  v_lres  text;
  v_lstate text;
  v_ldate date;
  v_dst   text;
BEGIN
  -- #2900 PR 0: restoring a guard and deleting the movement is a Deployment edit (the helper includes the admin tier). Before anything is read or written.
  IF NOT public.can_edit_admin_section('deployment') THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: Deployment edit access required' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only; the issuer derives the FINAL tuple exactly as the
    -- inner function does (the inner function is unchanged and gets no grant). Refused: nothing written, the request keeps its status.
    v_lres := public.licence_grant_reversal_request(p_request_id, p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed, p_licence_override_reason, 'gm_revert_request_restoring_guard');
    IF v_lres = 'refused' THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
    END IF;
    -- #2795 (owner rule 2026-12-01): undoing a swap gives the guard back to a still-approved consecutive day-off that covers today, not to duty. The guard row is locked
    -- first, the order of the inner function; a missing or RLS-hidden row leaves the answer to the inner function (P0002). Only the status is written: a day-off never moves the store.
    PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
    IF FOUND THEN
      v_dst := public.gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given);
    END IF;
    IF v_dst IS NOT NULL THEN
      UPDATE public.employees e SET status = v_dst WHERE e.id = p_guard_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN
        RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard record was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_reply := jsonb_build_object('status', 'restored');
    ELSE
      v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    END IF;
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3', v_set)
      USING p_update, p_request_id, p_from_status;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role',
            CASE WHEN v_lres = 'override' THEN concat_ws(' ', p_audit->>'reason', 'Licence override: ' || btrim(p_licence_override_reason)) ELSE p_audit->>'reason' END);

    -- X1: the guard really was restored, so the movement the request had materialized goes too, and the request forgets it, in this same
    -- transaction. A guard_out reply keeps both (the movement is the record of what happened to a guard who is no longer active). Under the caller's
    -- RLS; a failing delete raises out of the call and rolls the restore and the request change back with it.
    IF v_reply->>'status' = 'restored' THEN
      SELECT r.materialized_movement_id INTO v_mid FROM public.guard_requests r WHERE r.id = p_request_id;
      IF v_mid IS NOT NULL THEN
        -- R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation still points at the movement) is absorbed, and only for this
        -- delete (the sub-block's implicit savepoint): the movement is kept, the revert commits, the reply says so. Anything else still rolls back all.
        v_rows := 0;
        BEGIN
          DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          v_kept := true;
        END;
        -- #2900 PR 0: the delete is filtered by the caller's DELETE policy; no row removed and not kept on a foreign key means the movement is still there: raise (rolls the guard restore, the request update and the audit row back)
        IF v_rows = 0 AND NOT v_kept THEN
          RAISE EXCEPTION 'gm_revert_request_restoring_guard: the movement record was not deleted' USING ERRCODE = 'P0002';
        END IF;
        IF NOT v_kept OR v_to = 'pending' THEN
          UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        END IF;
        IF v_kept THEN
          v_reply := v_reply || jsonb_build_object('movement_kept', v_mid);
        ELSIF v_rows > 0 THEN
          v_reply := v_reply || jsonb_build_object('movement_deleted', v_mid);
        END IF;
      END IF;
    END IF;

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) TO service_role, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- postcondition: the effect, not the ledger
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $verify_gmwc$
DECLARE
  v_fn constant regprocedure := 'public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text)'::regprocedure;
BEGIN
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_restoring_guard') <> 1
     OR (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = v_fn) <> '0023a48c24b2118db2d8f8e4c20cd598' THEN
    RAISE EXCEPTION 'movement_write_containment: gm_revert_request_restoring_guard is not the body this migration writes';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND NOT p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2) THEN
    RAISE EXCEPTION 'movement_write_containment: gm_revert_request_restoring_guard is not SECURITY INVOKER with search_path=public, pg_temp and lock_timeout=5s';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure
                  AND p.provolatile = 'v' AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""', 'lock_timeout=5s']) THEN
    RAISE EXCEPTION 'movement_write_containment: gm_admin_insert_allowed is not VOLATILE SECURITY DEFINER with search_path and lock_timeout=5s';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.employees'::regclass AND t.tgname = 'trg_employees_created_at_write_once' AND t.tgenabled = 'O')
     OR has_function_privilege('authenticated', 'public.employees_created_at_write_once()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.employees_created_at_write_once()', 'EXECUTE') THEN
    RAISE EXCEPTION 'movement_write_containment: the employees.created_at trigger is missing, disabled or EXECUTE-able by a session role';
  END IF;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
    RAISE EXCEPTION 'movement_write_containment: gm_revert_request_restoring_guard is not EXECUTE-able by authenticated and service_role only';
  END IF;
END
$verify_gmwc$;
