-- pipeline: apply-after-deploy
-- supabase/migrations/20270125100300_dtr_own_record_guard.sql
--
-- EW #3259: a non-admin signed-in user may not add, edit, confirm, unconfirm or delete a DTR cell (dtr_entries), nor add or change a DAR line (dar_entries), on an employee record they OWN
-- (employees.user_id, or a linked_user_ids alias). Owner decisions 2026-12-08: BLOCK (a colleague or an admin enters those hours); the app refuses first (lib/dtr-actions.ts,
-- lib/dar/save-entry.ts, lib/dmc/resolve-conflict.ts), these triggers are the backstop for a direct PostgREST / RPC write. Round 1 of #3302 added the DELETE rule and the DAR trigger.
--
-- PART 1 - dtr_entries_own_record_guard_trg (SECURITY INVOKER; INSERT, UPDATE, DELETE).
-- WHO IS CHECKED. Only a write made by a session role itself (current_user in ('authenticated','anon')), like dtr_entries_session_hours_bound (20270111100400) and
--   dtr_entries_dar_owned_guard (20261008190000): the trigger function is SECURITY INVOKER, so every SECURITY DEFINER path (the sound-off derive, DAR writers, flag recompute, corrections)
--   runs as the function owner and passes, as does the service role (live read-only check 2026-12-08: no SECURITY INVOKER function executable by authenticated writes dtr_entries).
--   Exempt: the admin tier ((select public.is_admin_tier())). A non-admin caller who owns NEW.guard_id, or (UPDATE / DELETE) OLD.guard_id, is refused: 42501, constant message dtr_own_record_refused.
--   Owning = public.caller_owns_employee(uuid) (user_id or linked alias; DEFINER, executable by authenticated).
-- WHAT IS REFUSED. Any INSERT, any UPDATE of any column, and any DELETE, on an own cell, unconfirm included (fail closed: a colleague handles it). Moving another guard's cell onto the caller's own
--   guard_id (NEW) or an own cell away (OLD) is refused too. DELETE is covered since #3302 R1-F1: a delete drops the hand-correction stamp (manually_edited_at) and the confirmation, so a colleague's
--   correction of the SA's own cell could be undone by deleting it and letting the self-filed sound-off / DAR re-derive the cell.
-- TRIGGER ORDER. dtr_entries_own_record_guard_trg only refuses (no NEW mutation), so its order against the other BEFORE triggers (dtr_entries_move_lock_trg, dtr_entries_session_hours_bound_trg,
--   the DAR-owned guard) matters little; it sorts after dtr_entries_move_lock_trg (o > m) and before dtr_entries_session_hours_bound_trg (o < s), which is harmless either way.
--
-- PART 2 - dar_entries_own_line_guard_trg (SECURITY DEFINER; BEFORE INSERT OR UPDATE, row) (#3302 R1-B1, owner click 2026-12-08). The DAR is saved by dar_save_entry_locked (SECURITY INVOKER: it writes dar_entries as the caller, through the supervisor INSERT / UPDATE policies), by the whole-sheet submit (the same
--   policies, an upsert) and amended by resolve_dtr_conflict (SECURITY DEFINER, service role only: current_user is the function owner there, and its app check is the gate). dtr_entries is
--   written from those rows only by the DEFINER derive triggers, which part 1 passes on purpose, so part 1 never sees a DAR line. Per the repo invariant (INVOKER guards use current_user,
--   DEFINER-path guards use JWT claims) the one rule for the dar_entries trigger is the JWT role claim, which names the caller on both kinds of path: read like enforce_sa_soundoff_provenance
--   (20261010100000, 20270124110100): request.jwt.claims ->> 'role' must be 'authenticated'. An ABSENT claim (cron, migrations, psql) and service_role pass on purpose. The function is SECURITY DEFINER
--   (pinned search_path) only so the same-key lookup below ignores the caller's RLS; auth.uid() / the claims are session settings and still name the caller.
--   WHAT IS REFUSED (42501, constant message dar_own_line_refused; admin tier exempt): a non-admin who owns NEW.guard_id or (UPDATE) OLD.guard_id
--     - INSERTs a line for the own record (a save of a new line; also a whole-sheet submit that adds the own line), unless the INSERT is the proposed row of an upsert whose existing line at the same
--       (detachment_id, work_date, post_id, shift) already carries the SAME guard_id, status_code, time_in and time_out (see below);
--     - UPDATEs a line so that guard_id, status_code, time_in or time_out changes (the hours-bearing columns; an amendment, a move onto or off the own record), or so that its key
--       (detachment_id, work_date, post_id, shift) changes (#3302 R2-B2: the payroll claim and the DTR derive follow work_date, so a moved own line would credit the hours to a day nobody entered), or
--       takes a filed line (submitted / amended) back to draft (R2-B3: a draft claims nothing, so the demotion withdraws the filed hours and reconciles the DTR cell).
--   WHAT PASSES, DECIDED: a write that leaves those columns as they are and does not demote the line (draft -> submitted and amended -> submitted, the whole-sheet sign, pass). A whole-sheet submit / sign only flips draft_or_submitted / signed_* / is_late and re-sends the lines as they stand, so the
--   supervisor can still SUBMIT the sheet that carries a line a colleague entered for them: the colleague (or admin) entered those hours, the owner of the record only signs the report, and refusing
--   would stop every supervisor listed on their own site's sheet from submitting it. The writers traced (2026-12-08): dar_save_entry_locked (refused on a new / changed own line, app refusal first),
--   the whole-sheet submit (lib/dar/submit-core.ts upsert: refused when it adds or changes the own line, mapped to the same sentence; unchanged lines pass), resolve_dtr_conflict (service role: app check
--   in lib/dmc/resolve-conflict.ts), dar_resolve_claim_clash / dar_resolve_closed_cell_hold / the BORROWED move inside the claims trigger (admin tier or a line of another guard than the caller's own),
--   the deadline sweeper (cron, no claim), admin DAR actions (admin tier, exempt), photo / carry-over / handover notes (admin or other tables).
--   The own check is a plain caller_owns_employee() call per row, run only after the cheap claim and the hours-columns tests.
--
-- PART 3 - resolve_dtr_conflict (SECURITY DEFINER, service role only; #3302 R2-B5). The app reads the actor's own employee ids and calls the RPC in separate requests, so an account linked to the actor in
--   between escaped the app check, and the service-role write passes both triggers. The RPC now judges the explicit actor itself: an actor outside the admin tier (has_admin_tier_role on the actor's profile
--   roles, the exemption the closed-period block below it already uses) who owns p_guard_id (employees.user_id, or a linked_user_ids alias: the logic of caller_owns_employee, applied to p_actor) is refused 42501
--   'dar_own_line_refused' (the app maps it to the own-line sentence). The employee row is read FOR SHARE, which waits for a link change in flight and blocks the next one until this resolve commits.
--   The actor's tier is read late (R3-B1 / R4-B1), after the advisory lock, the line lock and the guard-day lock where 20270123100100 read it, so a resolve that queued behind another judges the tier as of
--   after its wait and sees a demotion that committed meanwhile; it is read once more as the last step before the RETURN, after every wait (R5-B1 / R6-B1: an admin-tier read that is no longer admin-tier there is refused, fail closed, and the refusal rolls back the resolution); the ownership answer is read early from the locked employee row and refused at that late read. No lock is taken on the profiles row:
--   reset_profile_setup and link_account_to_employee lock profiles before employees, reclassify_employee locks employees first, so holding both rows here would deadlock with one family or the other. Lock
--   order: employees row (FOR SHARE), advisory lock, line, guard-day lock, cell; none of those writers takes the advisory lock or a DAR line / DTR cell row lock, so no cycle forms.
--   The body is the one of 20270123100100 section 1 plus that block; every SET, grant and revoke is carried over.
--
-- LOCKS. CREATE OR REPLACE TRIGGER inside ONE DO block per table that sets lock_timeout 3s first (precedent: 20261014140200_sa_soundoff_insert_lock.sql, 20270124110100): no DROP, so never ACCESS
--   EXCLUSIVE for longer than 3 s on a hot table; a timeout applies nothing (re-apply in a quiet minute; every statement is idempotent).
-- APPLY AFTER THE DEPLOY: until the app refusals and the bulk-confirm own-id exclusion (lib/dtr-actions.ts) are live, a bulk confirm whose range holds the confirmer's own cell would fail its whole chunk.
--
-- ROLLBACK (one transaction):
--   do $rb$ begin execute 'drop trigger if exists dtr_entries_own_record_guard_trg on public.dtr_entries'; execute 'drop trigger if exists dar_entries_own_line_guard_trg on public.dar_entries'; end $rb$;
--   drop function if exists public.dtr_entries_own_record_guard();
--   drop function if exists public.dar_entries_own_line_guard();
--   then re-run section 1 of 20270123100100_dtr_resolve_period_open_start_db.sql verbatim (CREATE OR REPLACE resolve_dtr_conflict + its REVOKE / GRANT lines; md5 of its body 603492b23c1e939ae09c75046f754ac3).
--
-- active-gate-ok: resolve_dtr_conflict — an explicit-actor helper reachable only by the service role (the app has already required an active supervisor / admin); the tier read decides ONLY whether the closed-period and own-record refusals apply, so the exemption follows roles only (has_admin_tier_role on profiles.roles) and relies on the app's active gate (requireSupervisorOrAdmin) to keep an inactive admin out; only an unknown actor falls to the strict side (treated as a non-admin, refused).
-- replay-ok: reads only objects earlier migrations created (is_admin_tier, caller_owns_employee, has_admin_tier_role, resolve_dtr_conflict, employees, dtr_entries, dar_entries).

-- 0. Pre-check (the apply runs after the deploy with no click).
do $pre$
declare
  v_md5 text;
begin
  if to_regprocedure('public.is_admin_tier()') is null or to_regprocedure('public.caller_owns_employee(uuid)') is null
     or to_regclass('public.dtr_entries') is null or to_regclass('public.dar_entries') is null
     or to_regprocedure('public.has_admin_tier_role(text[])') is null or to_regclass('public.employees') is null then
    raise exception 'dtr_own_record_guard: public.is_admin_tier(), public.caller_owns_employee(uuid), public.has_admin_tier_role(text[]), public.employees, public.dtr_entries or public.dar_entries is missing; nothing changed';
  end if;
  -- section 4 replaces resolve_dtr_conflict: only the body of 20270123100100 (md5 603492b2...) or the exact body section 4 installs (md5 e5c96fdd..., on a re-apply) may be replaced; any other body is refused
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)');
  if v_md5 is null or v_md5 not in ('603492b23c1e939ae09c75046f754ac3', 'e5c96fdd58e7354a6ada80f787c34f92') then
    raise exception 'dtr_own_record_guard: resolve_dtr_conflict is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
end
$pre$;

-- 1. The DTR guard: SECURITY INVOKER, so a DEFINER derive path (current_user = the function owner) and the service role pass.
create or replace function public.dtr_entries_own_record_guard()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
  if current_user not in ('authenticated', 'anon') then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if (select public.is_admin_tier()) then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'DELETE' then
    if public.caller_owns_employee(old.guard_id) then
      raise exception using errcode = '42501', message = 'dtr_own_record_refused';
    end if;
    return old;
  end if;
  if public.caller_owns_employee(new.guard_id) or (tg_op = 'UPDATE' and public.caller_owns_employee(old.guard_id)) then
    raise exception using errcode = '42501', message = 'dtr_own_record_refused';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.dtr_entries_own_record_guard() from public, anon, authenticated;

do $trg$
begin
  perform set_config('lock_timeout', '3s', true);
  create or replace trigger dtr_entries_own_record_guard_trg
    before insert or update or delete on public.dtr_entries
    for each row execute function public.dtr_entries_own_record_guard();
end
$trg$;

-- 2. The DAR guard: SECURITY DEFINER paths are judged on the JWT role claim (see the header).
create or replace function public.dar_entries_own_line_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
begin
  if v_role <> 'authenticated' then
    return new;
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    -- a write that leaves the hours-bearing columns and the line's key alone and does not take a filed line back to draft (a whole-sheet submit / sign, a photo / is_late change) is not the owner picking hours;
    -- the key (R2-B2) and the demotion (R2-B3) change which day is paid and whether the filed hours stand, so they are judged like an hours change
    if new.guard_id is not distinct from old.guard_id and new.status_code is not distinct from old.status_code
       and new.time_in is not distinct from old.time_in and new.time_out is not distinct from old.time_out
       and new.detachment_id is not distinct from old.detachment_id and new.work_date is not distinct from old.work_date
       and new.post_id is not distinct from old.post_id and new.shift is not distinct from old.shift
       and not (old.draft_or_submitted in ('submitted', 'amended') and new.draft_or_submitted = 'draft') then
      return new;
    end if;
    if public.caller_owns_employee(new.guard_id) or public.caller_owns_employee(old.guard_id) then
      raise exception using errcode = '42501', message = 'dar_own_line_refused';
    end if;
    return new;
  end if;
  -- INSERT
  if not public.caller_owns_employee(new.guard_id) then
    return new;
  end if;
  -- the proposed row of an upsert (INSERT ... ON CONFLICT DO UPDATE) fires this trigger before the conflict is known: an existing line at the same key with the same hours-bearing columns is a
  -- re-send of a line a colleague already entered, which then passes the UPDATE branch above as a no-change
  -- R2-B4: the matching line is locked FOR UPDATE and judged again: a concurrent DELETE (or an amendment) of it is waited for, and the row is then gone / changed, so the exception is not granted on a
  -- stale read (the upsert would otherwise insert a fresh own line once the delete commits). It cannot deadlock with the sheet upsert's own row locks: this lock is on the one row the upsert's
  -- ON CONFLICT DO UPDATE locks next (same unique key), so it adds no lock-order edge; nothing else is locked here.
  perform 1 from public.dar_entries d
   where d.detachment_id = new.detachment_id and d.work_date = new.work_date and d.post_id = new.post_id and d.shift = new.shift
     and d.guard_id is not distinct from new.guard_id and d.status_code is not distinct from new.status_code
     and d.time_in is not distinct from new.time_in and d.time_out is not distinct from new.time_out
   for update of d;
  if found then
    return new;
  end if;
  raise exception using errcode = '42501', message = 'dar_own_line_refused';
end;
$fn$;
revoke execute on function public.dar_entries_own_line_guard() from public, anon, authenticated;

do $trg$
begin
  perform set_config('lock_timeout', '3s', true);
  create or replace trigger dar_entries_own_line_guard_trg
    before insert or update on public.dar_entries
    for each row execute function public.dar_entries_own_line_guard();
end
$trg$;

-- 4. resolve_dtr_conflict: the body of 20270123100100 section 1 plus the own-record check (R2-B5); SECURITY DEFINER, search_path pin and the service_role-only grant are carried over.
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

  -- R3-B1 / R4-B1: the admin tier is read HERE, after the site / date lock, the line lock and the guard-day lock (where 20270123100100 read it), so a resolve that queued behind another judges the
  -- tier as of after its wait, not the one it had when it started; a demotion that committed meanwhile is seen. The own-record refusal applies to every actor outside the tier at that read.
  v_admin := coalesce((SELECT public.has_admin_tier_role(pr.roles) FROM public.profiles pr WHERE pr.id = p_actor), false);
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
  IF v_admin AND NOT coalesce((SELECT public.has_admin_tier_role(pr.roles) FROM public.profiles pr WHERE pr.id = p_actor), false) THEN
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

-- 5. Postconditions.
do $post$
declare
  v_problems text[] := '{}';
  v_def boolean; v_cfg text[]; v_src text;
begin
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dtr_entries'::regclass and t.tgname = 'dtr_entries_own_record_guard_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.dtr_entries_own_record_guard()')
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 8) = 8 and (t.tgtype & 16) = 16 and t.tgqual is null) then
    v_problems := array_append(v_problems, 'dtr_entries_own_record_guard_trg is missing, disabled, re-bound, conditional, or not a BEFORE INSERT OR UPDATE OR DELETE row trigger');
  end if;
  select p.prosecdef, p.proconfig into v_def, v_cfg from pg_proc p where p.oid = 'public.dtr_entries_own_record_guard()'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] then
    v_problems := array_append(v_problems, format('dtr_entries_own_record_guard is not SECURITY INVOKER with search_path "" (%s)', v_cfg));
  end if;
  if has_function_privilege('authenticated', 'public.dtr_entries_own_record_guard()', 'EXECUTE')
     or has_function_privilege('anon', 'public.dtr_entries_own_record_guard()', 'EXECUTE')
     or has_function_privilege('public', 'public.dtr_entries_own_record_guard()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'dtr_entries_own_record_guard is executable by a session role or PUBLIC');
  end if;

  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dar_entries'::regclass and t.tgname = 'dar_entries_own_line_guard_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.dar_entries_own_line_guard()')
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 8) = 0 and (t.tgtype & 16) = 16 and t.tgqual is null) then
    v_problems := array_append(v_problems, 'dar_entries_own_line_guard_trg is missing, disabled, re-bound, conditional, or not a BEFORE INSERT OR UPDATE row trigger');
  end if;
  select p.prosecdef, p.proconfig into v_def, v_cfg from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] then
    v_problems := array_append(v_problems, format('dar_entries_own_line_guard is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
  end if;
  if has_function_privilege('authenticated', 'public.dar_entries_own_line_guard()', 'EXECUTE')
     or has_function_privilege('anon', 'public.dar_entries_own_line_guard()', 'EXECUTE')
     or has_function_privilege('public', 'public.dar_entries_own_line_guard()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'dar_entries_own_line_guard is executable by a session role or PUBLIC');
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)'::regprocedure;
  if strpos(v_src, 'dar_own_line_refused') = 0 or strpos(v_src, 'FOR SHARE') = 0 or strpos(v_src, 'dar__closed_sites') = 0
     or strpos(v_src, 'dar_own_line_refused') < strpos(v_src, 'dar_claim_lock') or strpos(v_src, 'dar_own_line_refused') > strpos(v_src, 'dar__closed_sites') then
    v_problems := array_append(v_problems, 'resolve_dtr_conflict does not refuse an own record after its locks and before the closed-period block, or lost the closed-period block');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=public, extensions, pg_temp'] then
    v_problems := array_append(v_problems, format('resolve_dtr_conflict lost SECURITY DEFINER or its search_path pin (%s)', v_cfg));
  end if;
  if has_function_privilege('authenticated', 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)', 'EXECUTE')
     or has_function_privilege('public', 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'resolve_dtr_conflict grants are not service_role only');
  end if;

  if cardinality(v_problems) > 0 then
    raise exception 'dtr_own_record_guard postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
