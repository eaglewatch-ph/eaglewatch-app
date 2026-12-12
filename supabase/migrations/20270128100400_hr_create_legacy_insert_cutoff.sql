-- pipeline: apply-after-deploy
-- #2900 PR 7, file C (applied only AFTER file B, 20270128100100, which revokes the old hr_create_employee; both are applied only after the app that calls hr_create_employee_v2 is live):
--   Restate gm_admin_insert_allowed (R2-B2) exactly as PR 0 (20270121130000) defined it, with TWO changes to the HR new_guard branch:
--   1. R2-B2 / R3-B1: the branch also requires e.created_at < the moment this file runs (clock_timestamp(), stamped as a literal). This is a SEPARATE migration from the revoke on purpose: the cutoff is
--      sampled only after the revoke has COMMITTED, so every legacy hr_create_employee call that passed its EXECUTE check began before the cutoff, and the employee it saved (created_at = its
--      transaction start) is before the cutoff too. Sampling the cutoff in the revoke's own transaction (before the revoke is visible) let a legacy call that started in between save an employee at or after
--      the cutoff, and its later direct new_guard insert was refused. That employee still qualifies only for the 15 minutes the branch already allowed; an employee created after the cutoff (by v2, or by
--      any other path) never qualifies. The branch needs no later clean-up: it admits nothing 15 minutes after this file runs. It is dropped with the Manhour branch by #2900 PR 5's restatement of this helper.
--   2. R3-B2: the branch also requires NOT public.is_permanent_out_status(e.status). v2 records no new_guard posting for a permanent-out create (owner decision 2026-12-09), so that employee has an empty
--      movement history, and without this the branch would admit an HR-only editor's direct applied new_guard row for it (a bypass of v2's rule).
-- Precondition (fails closed): the old hr_create_employee is already revoked from authenticated (file B applied), and the live gm_admin_insert_allowed is still PR 0's (md5 of prosrc = a5034fdb73921ffc9a9a7eec5564d4fe), so a drifted helper aborts instead of being clobbered.
-- Postcondition (fails closed, all problems at once): the restated helper is still SECURITY DEFINER, VOLATILE, search_path '' and lock_timeout 5s, EXECUTE for authenticated only, and carries the cutoff and the permanent-out exclusion.
-- BACKOUT, DATABASE FIRST (before redeploying the previous app; undo this file before file B, i.e. newest first): re-run the PR 0 definition of gm_admin_insert_allowed (20270121130000, section 3: CREATE OR REPLACE
--   FUNCTION ... through the COMMENT / REVOKE / GRANT lines; the policy needs no change). File B's own backout (GRANT EXECUTE ON hr_create_employee back to authenticated) is separate.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc, ACLs); no table rows are counted.
DO $pre_hrcut$
BEGIN
  IF to_regprocedure('public.hr_create_employee(jsonb, text)') IS NULL THEN
    RAISE EXCEPTION 'hr_create_legacy_insert_cutoff: hr_create_employee is missing (20270128100000 not applied)';
  END IF;
  IF has_function_privilege('authenticated', 'public.hr_create_employee(jsonb, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'hr_create_legacy_insert_cutoff: authenticated can still execute hr_create_employee (20270128100100 not applied); the cutoff must be sampled after the revoke committed';
  END IF;
  IF to_regprocedure('public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)') IS NULL THEN
    RAISE EXCEPTION 'hr_create_legacy_insert_cutoff: gm_admin_insert_allowed is missing (20270121130000 not applied)';
  END IF;
  IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure) <> 'a5034fdb73921ffc9a9a7eec5564d4fe' THEN
    RAISE EXCEPTION 'hr_create_legacy_insert_cutoff: gm_admin_insert_allowed is not the PR 0 definition (20270121130000); refusing to overwrite it';
  END IF;
END $pre_hrcut$;

-- replay-ok: restates a function; no table rows are read or counted.
DO $restate_hrcut$
DECLARE
  v_cutoff timestamptz := clock_timestamp();   -- sampled after 20270128100100 committed: every legacy call that passed its EXECUTE check started before this
BEGIN
  EXECUTE format($def$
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
                WHERE e.id = p_guard_id AND e.created_at >= now() - interval '15 minutes' AND e.created_at <= now() AND e.created_at < %L::timestamptz   -- R2-B2: only an employee created before the cutoff (the moment the old function was already revoked); upper bound: a future-dated row (kept by a definer /
                  AND e.detachment_id = p_detachment_id                                                                    -- service_role path, or older than 3b) never qualifies
                  AND NOT public.is_permanent_out_status(e.status))                                                        -- R3-B2: v2 records no new_guard for a permanent-out create (owner decision 2026-12-09), so that employee has empty history and would otherwise admit an HR-only direct new_guard row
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
$def$, v_cutoff);
END $restate_hrcut$;

COMMENT ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) IS
  'WITH CHECK of "gmv: admin insert needs deployment edit or narrowed shape" (#2900 PR 0): true outside the admin tier, for a Deployment editor, for a row born unapplied as pending / needs_review, and for the two narrowed shapes the old app writes (HR new_guard for a guard created in the last 15 minutes with no other movement; Manhour relief loan for a guard with no open loan at all, with a DAR entry; a same-key relief duplicate is born unapplied and passes as such). VOLATILE: the narrowed branches refuse a non-READ COMMITTED transaction (P0001), lock the guard row, then check, so concurrent and multi-row inserts cannot both pass. SECURITY DEFINER, EXECUTE authenticated only.';
REVOKE ALL ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) TO authenticated;

-- replay-ok: reads the catalog only (ACLs, pg_proc); no table rows are counted.
DO $post_hrcut$
DECLARE
  v_problems text[] := ARRAY[]::text[];
  v_fn       regprocedure := 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure;
  v_p        pg_proc;
BEGIN
  SELECT * INTO v_p FROM pg_proc WHERE oid = v_fn;
  IF NOT v_p.prosecdef THEN v_problems := v_problems || format('gm_admin_insert_allowed is no longer SECURITY DEFINER'); END IF;
  IF v_p.provolatile <> 'v' THEN v_problems := v_problems || format('gm_admin_insert_allowed is no longer VOLATILE'); END IF;
  IF v_p.proconfig IS DISTINCT FROM ARRAY['search_path=""', 'lock_timeout=5s']::text[] THEN v_problems := v_problems || format('gm_admin_insert_allowed proconfig is %s, expected search_path "" and lock_timeout 5s', v_p.proconfig); END IF;
  IF v_p.prosrc !~ 'e\.created_at < ''[^'']+''::timestamptz' THEN v_problems := v_problems || format('gm_admin_insert_allowed does not carry the revoke-time cutoff'); END IF;
  IF v_p.prosrc !~ 'NOT public\.is_permanent_out_status\(e\.status\)' THEN v_problems := v_problems || format('gm_admin_insert_allowed does not exclude a permanent-out employee from the HR new_guard branch'); END IF;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN v_problems := v_problems || format('authenticated cannot execute gm_admin_insert_allowed'); END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('public', v_fn, 'EXECUTE') OR has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    v_problems := v_problems || format('anon / PUBLIC / service_role can execute gm_admin_insert_allowed');
  END IF;
  IF array_length(v_problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'hr_create_legacy_insert_cutoff: % postcondition(s) failed:\n  - %', array_length(v_problems, 1), array_to_string(v_problems, E'\n  - ');
  END IF;
END $post_hrcut$;
