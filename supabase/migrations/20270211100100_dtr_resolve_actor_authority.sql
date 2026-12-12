-- supabase/migrations/20270211100100_dtr_resolve_actor_authority.sql
--
-- EW #3250: resolve_dtr_conflict (SECURITY DEFINER, service role only) judged only the actor's own-record and closed-period rules; whether the actor may amend that day's DAR at all lived in the app
-- alone (lib/dmc/resolve-conflict.ts: requireSupervisorOrAdmin, hasSupervisorCoverage, requireSectionEdit('manhour')). The app reads those rights and calls the RPC in separate requests, so a role change
-- during the save (the actor stripped of a role, a classification or a coverage window) was still written. The RPC now judges the explicit actor itself, with the app's own rules, twice:
-- once at the point it already reads the actor's tier (after the advisory lock, the line lock and the guard-day lock), and once more as the last step before the RETURN (after every wait).
--
-- OWNER DECISIONS (settled 2026-12-13 from the code; mirror the app's existing rules):
--   * The Manhour edit right is enforced in SQL too: can_edit_admin_section_for(p_actor, 'manhour') is the exact mirror of canEditSection (lib/admin-rbac/access.ts).
--   * A non-admin needs the 'supervisor' role (the app's requireSupervisorOrAdmin) AND an assignment at the site (detachment_supervisors) or a covering window that holds the date (dar_supervisor_coverage,
--     not revoked): the predicate of the DAR UPDATE policy dar_entries_update_supervisor_or_coverage, with the employee matched by user_id or a linked_user_ids alias.
--   * An actor who is not 'active' is refused whatever the roles (the app's getMyActiveRoles gives an inactive session no roles).
--   * No lock on profiles / the assignment / coverage rows: reset_profile_setup and link_account_to_employee lock profiles before employees while reclassify_employee locks employees first, and the
--     resolve already holds the employee row, so a profiles lock here would deadlock with one family or the other. The last read is an unlocked re-read before the RETURN instead (the same
--     choice 20270125100300 made for the admin tier); the window that is left equals a resolve that committed just before the change.
--
-- PIECES
--   1. public.dar__actor_amend_refusal(p_actor, p_detachment_id, p_date) RETURNS text: NULL = the actor may amend that day's DAR, else 'inactive' | 'manhour' | 'coverage' (the hint the app maps to its sentence).
--      Private dar__ helper: SECURITY DEFINER with a pinned empty search_path, REVOKEd from every session role AND the service role (the definer RPC calls it as owner).
--   2. resolve_dtr_conflict: the body of 20270125100300 section 4 plus the two checks. Refusal: 42501 with the constant message dtr_resolve_not_authorised and the helper's answer as the HINT. The first check sits BEFORE
--      the own-record refusal and the closed-period block; the last one raises dar_own_line_refused instead when the actor owns the record and is no longer admin-tier (the existing sentence), else the new refusal.
--      Every SET, grant and revoke of the old function is carried over (hard rules h28, h33).
--
-- APPLY ORDER. Safe either way: an old app shows its generic message for the new refusal, and the SQL admits exactly the set the app admits.
--
-- ROLLBACK (one transaction): re-run section 4 of 20270125100300_dtr_own_record_guard.sql verbatim (the CREATE OR REPLACE of resolve_dtr_conflict and its REVOKE / GRANT lines; md5 of its body
--   e5c96fdd58e7354a6ada80f787c34f92), then drop the helper:
--     do $rb$ begin execute 'drop function if exists public.dar__actor_amend_refusal(uuid, uuid, date)'; end $rb$;
--
-- definer-grant-ok: dar__actor_amend_refusal — internal; REVOKEd from every session role and the service role below (the definer RPC calls it as owner).
-- replay-ok: reads only objects earlier migrations created (has_admin_tier_role, can_edit_admin_section_for, profiles, employees, detachment_supervisors, dar_supervisor_coverage, resolve_dtr_conflict).

-- 0. Pre-check (the apply runs with no click): prerequisites exist, and only the body of 20270125100300 (md5 e5c96fdd...) or the exact body this file installs (md5 0ed4722efc3485b94ba7e8ab83c0af62, on a re-apply) may be replaced.
do $pre$
declare
  v_md5 text;
begin
  if to_regprocedure('public.has_admin_tier_role(text[])') is null or to_regprocedure('public.can_edit_admin_section_for(uuid, text)') is null
     or to_regclass('public.dar_supervisor_coverage') is null or to_regclass('public.detachment_supervisors') is null or to_regclass('public.admin_section_restrictions') is null
     or to_regclass('public.profiles') is null or to_regclass('public.employees') is null then
    raise exception 'dtr_resolve_actor_authority: public.has_admin_tier_role(text[]), public.can_edit_admin_section_for(uuid, text), public.dar_supervisor_coverage, public.detachment_supervisors, public.admin_section_restrictions, public.profiles or public.employees is missing; nothing changed';
  end if;
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)');
  if v_md5 is null or v_md5 not in ('e5c96fdd58e7354a6ada80f787c34f92', '0ed4722efc3485b94ba7e8ab83c0af62') then
    raise exception 'dtr_resolve_actor_authority: resolve_dtr_conflict is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
end
$pre$;

-- 1. The helper. One definition of "may this actor amend the DAR of this site on this date" for an explicit actor (a service-role caller has no auth.uid()).
--   inactive  the profile is missing or not active (getMyActiveRoles: an inactive session has no roles)
--   manhour   an admin-tier actor without the Manhour edit right (can_edit_admin_section_for = canEditSection, the app's requireSectionEdit)
--   coverage  a non-admin without the 'supervisor' role, or without an assignment at the site or a covering window that holds the date
-- NULL = allowed. A NULL actor / site / date matches no row, so it answers a refusal.
CREATE OR REPLACE FUNCTION public.dar__actor_amend_refusal(p_actor uuid, p_detachment_id uuid, p_date date)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT CASE
    WHEN p.id IS NULL OR p.status IS DISTINCT FROM 'active' THEN 'inactive'
    WHEN public.has_admin_tier_role(p.roles) THEN
      CASE WHEN public.can_edit_admin_section_for(p_actor, 'manhour') THEN NULL ELSE 'manhour' END
    WHEN NOT coalesce(p.roles @> ARRAY['supervisor']::text[], false) THEN 'coverage'
    WHEN EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
       WHERE ds.detachment_id = p_detachment_id
         AND (e.user_id = p_actor OR p_actor = ANY (coalesce(e.linked_user_ids, '{}'::uuid[])))
    ) THEN NULL
    WHEN EXISTS (
      SELECT 1 FROM public.dar_supervisor_coverage cov
        JOIN public.employees e ON e.id = cov.covering_employee_id
       WHERE cov.detachment_id = p_detachment_id
         AND p_date BETWEEN cov.covering_from AND cov.covering_until
         AND cov.revoked_at IS NULL
         AND (e.user_id = p_actor OR p_actor = ANY (coalesce(e.linked_user_ids, '{}'::uuid[])))
    ) THEN NULL
    ELSE 'coverage'
  END
  FROM (SELECT 1) one LEFT JOIN public.profiles p ON p.id = p_actor
$fn$;
COMMENT ON FUNCTION public.dar__actor_amend_refusal(uuid, uuid, date) IS
  'NULL when the actor may amend the DAR of that site on that date, else inactive | manhour | coverage (what the app''s requireSupervisorOrAdmin, requireSectionEdit(manhour) and hasSupervisorCoverage answer). Private: only resolve_dtr_conflict calls it. EW #3250.';
REVOKE ALL ON FUNCTION public.dar__actor_amend_refusal(uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role;

-- 2. resolve_dtr_conflict: the body of 20270125100300 section 4 plus the actor-authority check (#3250). SECURITY DEFINER, the search_path pin and the service_role-only grant are carried over.
CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(
  p_guard_id uuid, p_work_date date, p_detachment_id uuid, p_dar_entry_id uuid,
  p_choice text, p_actor uuid, p_expected jsonb, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $function$
DECLARE
  v_n       integer;
  v_dar     public.dar_entries%ROWTYPE;
  v_cell    public.dtr_entries%ROWTYPE;
  v_s       record;
  v_present boolean;
  v_id      uuid;
  v_admin   boolean;
  v_owns    boolean;
  v_ref     text;
  v_now     boolean;
BEGIN
  IF p_choice IS NULL OR p_choice NOT IN ('keep_dar', 'use_soundoff') THEN
    RAISE EXCEPTION 'Unknown choice: %', p_choice USING ERRCODE = '22023';
  END IF;
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'An actor is required.' USING ERRCODE = '22023';
  END IF;
  IF p_guard_id IS NULL OR p_work_date IS NULL OR p_detachment_id IS NULL THEN
    RAISE EXCEPTION 'A guard, a date and a site are required.' USING ERRCODE = '22023';
  END IF;

  -- #3302 R2-B5 (#3259): an actor outside the admin tier does not pick the hours of a record they own (employees.user_id, or a linked_user_ids alias: the logic of caller_owns_employee, applied to
  -- p_actor). The ownership answer is read HERE, from the employee row locked FOR SHARE, by id and before anything else is locked: a link change in flight (a write to that employee row) is waited for and its
  -- committed state is what is judged, and the next link change waits for this resolve. The refusal itself is applied further down, once the actor's tier is known (R3-B1 / R4-B1).
  -- LOCK ORDER: the employee row, then the advisory lock, the DAR line, the guard-day lock and the cell. No lock is taken on the actor's profiles row: reset_profile_setup and link_account_to_employee lock
  -- profiles BEFORE employees while reclassify_employee locks employees first, so any lock on both rows here would deadlock with one family or the other. Holding only the employee row while taking the
  -- later locks cannot close a cycle: none of those writers (nor the offboard / signup link paths) takes the resolve advisory lock or a DAR line / DTR cell row lock.
  SELECT (e.user_id = p_actor OR p_actor = ANY (coalesce(e.linked_user_ids, '{}'::uuid[]))) INTO v_owns
    FROM public.employees e WHERE e.id = p_guard_id FOR SHARE;

  -- Serialise every resolve at this (site, date) BEFORE taking any row lock.
  -- trg_dtr_recompute_flags re-flags EVERY cell at (site, date), so two resolves
  -- for different guards would otherwise lock-cycle (Decision 16). A forged site
  -- only takes a lock it then fails on (42501 below).
  PERFORM pg_advisory_xact_lock(
    hashtextextended('dtr_resolve:' || p_detachment_id::text || ':' || p_work_date::text, 0));

  PERFORM 1 FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code)
   FOR UPDATE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'There is no submitted DAR entry for this guard on this date.' USING ERRCODE = 'P0001';
  ELSIF v_n > 1 THEN
    RAISE EXCEPTION 'This guard is on % DAR entries for this date. Fix it in the DAR first.', v_n USING ERRCODE = 'P0001';
  END IF;

  -- #2968 (lock order, L3 after the line lock): the guard-day lock, ahead of the cell lock below. The UPDATE of the line further down runs the DAR trigger, whose
  -- nested apply takes this lock on its way to the cell; a sound-off rebuild takes it first, then the cell. Taking it here keeps one order: line, guard-day, cell.
  PERFORM public.dar_claim_lock(p_guard_id, p_work_date);

  -- #3250: the actor's authority over this site and date is judged HERE, in this transaction: an active profile; an admin-tier actor with the Manhour edit right; any other actor with the supervisor role
  -- and an assignment at the site or a covering window that holds the date (the app's own gates, which are a separate request and can be stale by now). Read at the same late point as the tier below, after
  -- the site / date lock, the line lock and the guard-day lock, so a resolve that queued behind another judges the actor as of after its wait. The helper answers with the hint the app maps to its sentence.
  -- An unlocked read, like the tier: no lock on the profiles, assignment or coverage rows (a profiles lock deadlocks with reset_profile_setup / link_account_to_employee, see the lock-order note above).
  v_ref := public.dar__actor_amend_refusal(p_actor, p_detachment_id, p_work_date);
  IF v_ref IS NOT NULL THEN
    RAISE EXCEPTION 'dtr_resolve_not_authorised' USING ERRCODE = '42501', HINT = v_ref;
  END IF;

  -- R3-B1 / R4-B1: the admin tier is read HERE, after the site / date lock, the line lock and the guard-day lock (where 20270123100100 read it), so a resolve that queued behind another judges the
  -- tier as of after its wait, not the one it had when it started; a demotion that committed meanwhile is seen. The own-record refusal applies to every actor outside the tier at that read.
  -- The profile is active here (the authority check above refused any other), so the tier read needs no status test of its own.
  v_admin := coalesce((SELECT public.has_admin_tier_role(pr.roles) FROM public.profiles pr WHERE pr.id = p_actor AND pr.status = 'active'), false);
  IF NOT v_admin AND coalesce(v_owns, false) THEN
    RAISE EXCEPTION 'dar_own_line_refused' USING ERRCODE = '42501';
  END IF;

  -- #3210 R2-B1: a closed payroll period refuses the write HERE, in this transaction, for an actor outside the admin tier (the app's own read before the RPC is a separate request: a close
  -- that committed between the two used to be written over). dar__closed_sites(.., true) takes the site's detachments row FOR SHARE and the pay-membership advisory lock SHARED, the lock a
  -- period write (close / reopen / edit) holds EXCLUSIVE (payroll_periods_pay_membership_trg), so a close in flight is waited for and the period is read afterwards by a fresh statement.
  -- Placed before the cell lock (L6): taking L7 first cannot close a cycle (a holder of L7 EXCLUSIVE never waits on a cell this transaction holds). The text is the app's own refusal text.
  IF NOT v_admin THEN
    IF cardinality(public.dar__closed_sites(ARRAY[p_detachment_id], p_work_date, true)) > 0 THEN
      RAISE EXCEPTION 'Payroll period is closed for this date.' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT * INTO v_dar FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code);

  IF v_dar.detachment_id IS DISTINCT FROM p_detachment_id THEN
    RAISE EXCEPTION 'This DAR entry belongs to another site.' USING ERRCODE = '42501';
  END IF;
  IF v_dar.id IS DISTINCT FROM p_dar_entry_id THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;
  IF NOT public.dar_owns_hours(v_dar.detachment_id, p_work_date) THEN
    RAISE EXCEPTION 'This site does not take hours from the DAR on this date.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_cell FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
   FOR UPDATE;
  -- A DAR claim at an owned date always has a cell; none means it moved under us.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  SELECT * INTO v_s
    FROM public.soundoff_sessions_for(ARRAY[v_dar.detachment_id], p_work_date, p_work_date) x
   WHERE x.guard_id = p_guard_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'There is no sound-off for this guard on this date.' USING ERRCODE = 'P0001';
  END IF;

  IF (p_expected->>'cell_updated_at')::timestamptz IS DISTINCT FROM v_cell.updated_at
     OR (p_expected->>'start_at')::timestamptz IS DISTINCT FROM v_s.start_at
     OR (p_expected->>'end_at')::timestamptz   IS DISTINCT FROM v_s.end_at
     OR COALESCE((p_expected->>'is_day_off')::boolean, false) IS DISTINCT FROM v_s.is_day_off
     OR (p_expected->>'hours')::numeric IS DISTINCT FROM v_s.hours_rendered THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  IF p_choice = 'use_soundoff' THEN
    IF NOT v_s.is_day_off AND (v_s.start_at IS NULL OR v_s.end_at IS NULL) THEN
      RAISE EXCEPTION 'The sound-off is incomplete (it needs both a start and an end).' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_s.is_day_off AND v_s.end_at <= v_s.start_at THEN
      RAISE EXCEPTION 'These sound-offs don''t make a valid shift (the end is not after the start). Keep the DAR or edit it in the DAR.' USING ERRCODE = 'P0001';
    END IF;
    -- Hand-corrected cells keep their hours (owner decision 2026-10-07); the DMC
    -- never offers a conflict on them, this is the backstop (Decision 23).
    IF v_cell.manually_edited_at IS NOT NULL THEN
      RAISE EXCEPTION 'This cell was corrected by hand and keeps its hours.' USING ERRCODE = 'P0001';
    END IF;
    SELECT c.counts_as_present INTO v_present FROM public.dar_status_codes c WHERE c.code = v_dar.status_code;
    UPDATE public.dar_entries SET
      status_code = CASE WHEN v_s.is_day_off THEN 'day_off'
                         WHEN v_present IS TRUE THEN dar_entries.status_code
                         ELSE 'present' END,
      time_in            = CASE WHEN v_s.is_day_off THEN NULL ELSE v_s.start_at END,
      time_out           = CASE WHEN v_s.is_day_off THEN NULL ELSE v_s.end_at END,
      time_from_schedule = false,
      updated_by_user_id = p_actor,
      draft_or_submitted = CASE WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended')
                                THEN 'amended' ELSE dar_entries.draft_or_submitted END
    WHERE dar_entries.id = v_dar.id;
  END IF;

  -- Detector, not a lock: a second claim that COMMITTED before this statement
  -- (the duplicate-guard rule is app-side, not a DB constraint) is refused
  -- here rather than resolving half a picture. A claim that commits after
  -- this recount is not prevented; the next page load shows the cell as the
  -- blocked "on 2 DAR entries" view, and resolve refuses it from then on.
  SELECT count(*) INTO v_n FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code);
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'This guard is now on % DAR entries for this date. Fix it in the DAR first.', v_n USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.dtr_conflict_resolutions
    (guard_id, work_date, detachment_id, dar_entry_id, choice, note,
     dar_snapshot, soundoff_snapshot, resolved_by)
  VALUES
    (p_guard_id, p_work_date, v_dar.detachment_id, v_dar.id, p_choice, NULLIF(btrim(p_note), ''),
     jsonb_build_object('status', v_cell.status, 'time_in', v_cell.time_in, 'time_out', v_cell.time_out,
                        'hours', COALESCE(v_cell.hours_rendered, v_cell.hours_worked)),
     jsonb_build_object('kind', CASE WHEN v_s.is_day_off THEN 'day_off' ELSE 'session' END,
                        'start_at', v_s.start_at, 'end_at', v_s.end_at, 'hours', v_s.hours_rendered),
     p_actor)
  RETURNING id INTO v_id;

  -- R5-B1 / R6-B1: the locks above and the statements below can wait (the cell lock; the use_soundoff UPDATE fires DAR triggers that can wait on other cells; the INSERT takes a KEY SHARE on the
  -- detachments row through its FK, which waits on a FOR UPDATE holder), and a demotion of the actor may commit during any of those waits. The tier is read again here, as the last step before the
  -- RETURN (an unlocked read: a lock on profiles would deadlock, R4-B1); an actor who was in the admin tier at the first read and is not now is refused, fail closed: with the own-record sentence
  -- when they own the record, else with the stale-cell sentence the app already shows (a retry then meets the closed-period check as a non-admin). The refusal raises, so the resolution row and any
  -- DAR change of this call roll back with it. No lock wait of this function follows the re-read (only the commit), so the window that is left equals a resolve that committed just before the demotion.
  -- #3250: the same read covers the actor's authority (the helper above): a role, classification or coverage change that committed during any of those waits refuses the resolve, for every actor. An actor
  -- who owns the record and is no longer admin-tier gets the own-record sentence (as before), any other refusal the constant authority refusal with the helper's hint. The refusal raises, so the
  -- resolution row and any DAR change of this call roll back with it.
  v_now := coalesce((SELECT public.has_admin_tier_role(pr.roles) FROM public.profiles pr WHERE pr.id = p_actor AND pr.status = 'active'), false);
  v_ref := public.dar__actor_amend_refusal(p_actor, p_detachment_id, p_work_date);
  IF v_ref IS NOT NULL THEN
    IF coalesce(v_owns, false) AND NOT v_now THEN
      RAISE EXCEPTION 'dar_own_line_refused' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'dtr_resolve_not_authorised' USING ERRCODE = '42501', HINT = v_ref;
  END IF;
  IF v_admin AND NOT v_now THEN
    IF coalesce(v_owns, false) THEN
      RAISE EXCEPTION 'dar_own_line_refused' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  RETURN jsonb_build_object('resolution_id', v_id, 'dar_entry_id', v_dar.id);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) TO service_role;

-- 3. Postconditions: every problem is collected and raised once.
do $post$
declare
  v_problems text[] := '{}';
  v_sig constant text := 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)';
  v_h   constant text := 'public.dar__actor_amend_refusal(uuid, uuid, date)';
  v_src text; v_hsrc text; v_def boolean; v_cfg text[];
  v_first int; v_last int; v_n int;
begin
  -- the helper: private, definer, empty search_path, and the rule it mirrors
  select p.prosrc, p.prosecdef, p.proconfig into v_hsrc, v_def, v_cfg from pg_proc p where p.oid = to_regprocedure(v_h);
  if v_hsrc is null then
    v_problems := array_append(v_problems, 'dar__actor_amend_refusal is missing');
  else
    if v_def is not true or v_cfg is distinct from array['search_path=""'] then
      v_problems := array_append(v_problems, format('dar__actor_amend_refusal is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
    end if;
    if strpos(v_hsrc, 'can_edit_admin_section_for') = 0 or strpos(v_hsrc, 'supervisor') = 0 or strpos(v_hsrc, 'dar_supervisor_coverage') = 0 or strpos(v_hsrc, 'detachment_supervisors') = 0 then
      v_problems := array_append(v_problems, 'dar__actor_amend_refusal lost the manhour right, the supervisor role, the assignment or the coverage rule');
    end if;
    if has_function_privilege('authenticated', v_h, 'EXECUTE') or has_function_privilege('anon', v_h, 'EXECUTE') or has_function_privilege('public', v_h, 'EXECUTE')
       or has_function_privilege('service_role', v_h, 'EXECUTE') then
      v_problems := array_append(v_problems, 'dar__actor_amend_refusal is executable by a session role, the service role or PUBLIC');
    end if;
  end if;

  -- the RPC: the grants, SECURITY DEFINER, the search_path pin and the body order
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = to_regprocedure(v_sig);
  if v_src is null then
    v_problems := array_append(v_problems, 'resolve_dtr_conflict is missing');
  else
    if v_def is not true or v_cfg is distinct from array['search_path=public, extensions, pg_temp'] then
      v_problems := array_append(v_problems, format('resolve_dtr_conflict lost SECURITY DEFINER or its search_path pin (%s)', v_cfg));
    end if;
    if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE') or has_function_privilege('public', v_sig, 'EXECUTE')
       or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
      v_problems := array_append(v_problems, 'resolve_dtr_conflict grants are not service_role only');
    end if;
    -- the authority refusal: after the locks, before the closed-period block, and once more after the resolution INSERT
    v_first := strpos(v_src, 'dtr_resolve_not_authorised');
    v_n := (length(v_src) - length(replace(v_src, 'dtr_resolve_not_authorised', ''))) / length('dtr_resolve_not_authorised');
    v_last := strpos(v_src, 'INSERT INTO public.dtr_conflict_resolutions');
    if v_first = 0 or v_first < strpos(v_src, 'PERFORM public.dar_claim_lock') or v_first > strpos(v_src, 'dar__closed_sites') or strpos(v_src, 'PERFORM public.dar_claim_lock') = 0 or strpos(v_src, 'dar__closed_sites') = 0 then
      v_problems := array_append(v_problems, 'resolve_dtr_conflict does not refuse an unauthorised actor after its locks and before the closed-period block');
    end if;
    if v_n < 2 or v_last = 0 or strpos(substr(v_src, v_last), 'dtr_resolve_not_authorised') = 0 then
      v_problems := array_append(v_problems, 'resolve_dtr_conflict does not re-check the actor after the resolution INSERT');
    end if;
    if strpos(v_src, 'dar__actor_amend_refusal') = 0 then
      v_problems := array_append(v_problems, 'resolve_dtr_conflict does not call dar__actor_amend_refusal');
    end if;
    -- the #3259 own-record refusal and its employee-row lock are still there
    if strpos(v_src, 'dar_own_line_refused') = 0 or strpos(v_src, 'FOR SHARE') = 0 then
      v_problems := array_append(v_problems, 'resolve_dtr_conflict lost its own-record refusal');
    end if;
  end if;

  if cardinality(v_problems) > 0 then
    raise exception 'resolve_dtr_conflict checks did not hold: %', v_problems::text;
  end if;
end
$post$;
