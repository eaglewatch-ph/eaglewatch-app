-- supabase/migrations/20270123100100_dtr_resolve_period_open_start_db.sql
-- EW #3210 (round 2, owner decision 2026-12-07: the database-side gaps are fixed in this PR). Two database rules the deadlock-retry PR's app checks cannot give on their own.
--
-- PROBLEM 1 (R2-B1). resolve_dtr_conflict never looked at the payroll period. The app reads the period in one request and calls the RPC in another, so a period closed between the two (or while a
--   deadlocked resolve waited to be repeated) was written over: use_soundoff amended the DAR line of a closed day. A period close is an UPDATE of payroll_periods (app closePayrollPeriod and the
--   auto-close cron function), which takes the pay-membership advisory lock EXCLUSIVE in a statement trigger (20270116210000).
-- PROBLEM 2 (R2-B3). A guard's own Start is refused in the app when an earlier Start of theirs has no End, but the check and the insert are separate requests: two Starts with different
--   client_submission_ids, filed together, both passed the check and both landed (two live Starts). The guard lock a0_guard_soundoff_lock_trg takes before every insert serialized the inserts but judged nothing.
--
-- WHAT. 1. resolve_dtr_conflict: the body of 20270118130000 section 2 plus ONE block right after the guard-day lock: for an actor outside the admin tier (has_admin_tier_role on the actor's profile roles,
--   the same exemption the app gives an admin), dar__closed_sites(ARRAY[site], date, true) (the SHARED pay-membership lock, then a fresh read of the periods) and a closed period raises P0001
--   'Payroll period is closed for this date.' (the app's own text, passed through by lib/dmc/resolve-conflict.ts). SECURITY DEFINER, search_path and the service_role-only grant are unchanged.
--   2. guard_soundoffs_open_start_check() + trigger guard_soundoffs_open_start_trg (BEFORE INSERT, FOR EACH ROW): it sorts after a0_guard_soundoff_lock_trg (so the guard lock is held when it reads) and after
--   guard_soundoffs_derive_filed_on_behalf_trg (so filed_on_behalf is the derived marker). Scope: a Start the CALLER OWNS (not filed on behalf, submitted_by = the caller, a JWT caller that is not the service role, and public.caller_owns_employee(guard_id): the predicate the INSERT policy and the filed_on_behalf derivation use). A caller who does not own the guard (a plain guard, an inactive SA, an admin-tier caller sending filed_on_behalf = false for someone else's guard) is never judged here, so RLS answers 42501 and no guard's open Start is leaked.
--   It refuses with SQLSTATE EWS02 / message open_start_exists when the caller's latest own live Start (submitted_by = the caller) has no later live End FILED BY ANYONE (R3-B3): the app's readOpenStart rule,
--   which reads every row the session can see, and an SA's session sees an End another staff member filed on their behalf at a site in scope. The End side therefore carries no submitter filter, so the database is never
--   stricter than the app (it would refuse a Start the app cannot explain, and the app would answer busy on every resend). A Start filed on the guard's behalf is still not counted (the Start side keeps the filter).
--   A staff BACKFILL is outside the rule (R3-F1): a row of a caller whose active profile holds the sa or supervisor role AND that carries an edit_reason_code (only the staff backfill writer
--   createGuardSoundoffAsSA sets it; a plain guard has neither the role nor can use the marker to skip) is not judged, so an SA backfilling their OWN forgotten Start over an open one is not refused. A replay (a row with that client_submission_id exists)
--   passes through to the unique index (23505), so an idempotent replay still answers ok. The app maps EWS02 to its open_session answer.
-- NOT CHANGED: submitted_at. Own filings may already carry a client time (supabase/tests/rls_own_site_write_scope.test.sql inserts them); the app now stamps the filing time itself (R2-B7), so no database change is made for it.
--
-- LOCK ORDER: resolve_dtr_conflict (#7 in 20270118130000) is L1 -> L2 -> L3 -> L7 (new, shared) -> L6 -> UPDATE line -> apply. A period write holds the pay-membership lock EXCLUSIVE and then only payroll_periods rows, and
--   the detachments row a merge holds FOR UPDATE is waited for BEFORE this transaction holds a cell. The open-Start trigger runs under the guard lock the a0 trigger took: it adds a read, no lock.
--
-- APPLY (the guard in section 0 refuses over any other body, "nothing changed"; read-only on production: supabase db query --read-only --remote=<ref>):
--   select p.oid::regprocedure, md5(p.prosrc) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('resolve_dtr_conflict','dar__closed_sites','guard_soundoffs_lock_guard') order by 1;
--      -- resolve_dtr_conflict 9d09eae016c0cb38190765dd79ad7227 (20270118130000 section 2; this file's body: 603492b23c1e939ae09c75046f754ac3) · dar__closed_sites 5b0d41d628bc4ed27acbd62c7cbdde93 · guard_soundoffs_lock_guard d349e4a81a2b27841ff11e0ebf0539d4
--
-- ROLLBACK (one transaction): re-run section 2 of 20270118130000_dtr_lock_order_history_scope.sql verbatim (CREATE OR REPLACE resolve_dtr_conflict + its REVOKE / GRANT lines, md5 9d09eae016c0cb38190765dd79ad7227), then
--   do $rb$ begin execute 'drop trigger if exists guard_soundoffs_open_start_trg on public.guard_soundoffs'; end $rb$;  drop function if exists public.guard_soundoffs_open_start_check();
--
-- replay-ok: the guard reads only objects earlier migrations created.
-- active-gate-ok: resolve_dtr_conflict — an explicit-actor helper reachable only by the service role (the app has already required an active supervisor / admin); the tier read decides ONLY whether the closed-period refusal applies, so the closed-period exemption follows roles only (has_admin_tier_role on profiles.roles) and relies on the app's active gate (requireSupervisorOrAdmin) to keep an inactive admin out; only an unknown actor falls to the strict side (treated as a non-admin, refused on a closed period).

set local lock_timeout = '5s';

-- 0. Guard.
do $pre$
declare
  v_md5 text;
begin
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)');
  if v_md5 is distinct from '9d09eae016c0cb38190765dd79ad7227' and v_md5 is distinct from '603492b23c1e939ae09c75046f754ac3' then
    raise exception 'dtr_resolve_period_open_start: resolve_dtr_conflict is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
  if to_regprocedure('public.dar__closed_sites(uuid[], date, boolean)') is null
     or to_regprocedure('public.has_admin_tier_role(text[])') is null
     or to_regprocedure('public.guard_soundoffs_lock_guard()') is null
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'a0_guard_soundoff_lock_trg' and not t.tgisinternal) then
    raise exception 'dtr_resolve_period_open_start: dar__closed_sites, has_admin_tier_role or the guard-lock trigger of guard_soundoffs is missing; nothing changed';
  end if;
end
$pre$;

-- 1. resolve_dtr_conflict (body of 20270118130000 section 2 plus the closed-period block).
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

  -- #3210 R2-B1: a closed payroll period refuses the write HERE, in this transaction, for an actor outside the admin tier (the app's own read before the RPC is a separate request: a close
  -- that committed between the two used to be written over). dar__closed_sites(.., true) takes the site's detachments row FOR SHARE and the pay-membership advisory lock SHARED, the lock a
  -- period write (close / reopen / edit) holds EXCLUSIVE (payroll_periods_pay_membership_trg), so a close in flight is waited for and the period is read afterwards by a fresh statement.
  -- Placed before the cell lock (L6): taking L7 first cannot close a cycle (a holder of L7 EXCLUSIVE never waits on a cell this transaction holds). The text is the app's own refusal text.
  IF NOT coalesce((SELECT public.has_admin_tier_role(pr.roles) FROM public.profiles pr WHERE pr.id = p_actor), false) THEN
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

  RETURN jsonb_build_object('resolution_id', v_id, 'dar_entry_id', v_dar.id);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) TO service_role;

-- 2. The one-open-Start rule of a guard's own filing, judged under the guard lock.
create or replace function public.guard_soundoffs_open_start_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_open_at timestamptz;
begin
  if new.type <> 'start' or new.filed_on_behalf or new.deleted_at is not null then
    return new;
  end if;
  -- a staff backfill of the caller's own row (the backfill writer alone sends an edit_reason_code; it is open to the SA tier and to the admin tier): outside the rule; a plain guard is never staff, so the marker never exempts a guard
  if new.edit_reason_code is not null
     and exists (select 1 from public.profiles p where p.id = auth.uid() and p.status = 'active'
                  and (coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[] or public.has_admin_tier_role(p.roles))) then
    return new;
  end if;
  if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' or new.submitted_by is distinct from auth.uid() or not public.caller_owns_employee(new.guard_id) then
    return new;
  end if;
  -- a replay of an earlier filing: the unique index on client_submission_id answers it
  if new.client_submission_id is not null
     and exists (select 1 from public.guard_soundoffs x where x.client_submission_id = new.client_submission_id) then
    return new;
  end if;
  select s.submitted_at into v_open_at
    from public.guard_soundoffs s
   where s.guard_id = new.guard_id and s.submitted_by = new.submitted_by and s.type = 'start' and s.deleted_at is null
   order by s.submitted_at desc, s.id desc
   limit 1;
  -- an End closes the open Start only if it is already in effect (not dated in the future): a staff backfill stamps its End at the work date's noon, so one dated later than now must not hide the open Start (the app's readOpenStart applies the same now() bound)
  if found and not exists (select 1 from public.guard_soundoffs e
                            where e.guard_id = new.guard_id and e.type = 'end' and e.deleted_at is null and e.submitted_at > v_open_at and e.submitted_at <= now()) then
    raise exception using errcode = 'EWS02', message = 'open_start_exists';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_open_start_check() from public, anon, authenticated;

do $trg$
begin
  execute 'drop trigger if exists guard_soundoffs_open_start_trg on public.guard_soundoffs';
  execute 'create trigger guard_soundoffs_open_start_trg before insert on public.guard_soundoffs for each row execute function public.guard_soundoffs_open_start_check()';
end
$trg$;

-- 3. Postconditions.
do $post$
declare
  v_problems text[] := '{}';
  v_src text; v_cfg text[]; v_def boolean;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)'::regprocedure;
  if strpos(v_src, 'dar__closed_sites') = 0 or strpos(v_src, 'Payroll period is closed for this date.') = 0
     or strpos(v_src, 'dar__closed_sites') < strpos(v_src, 'dar_claim_lock') or strpos(v_src, 'dar__closed_sites') > strpos(v_src, 'SELECT * INTO v_cell') then
    v_problems := array_append(v_problems, 'resolve_dtr_conflict does not refuse a closed period between the guard-day lock and the cell lock');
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
  if has_function_privilege('authenticated', 'public.guard_soundoffs_open_start_check()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_open_start_check()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'guard_soundoffs_open_start_check is executable by a session role');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_open_start_trg' and t.tgenabled = 'O' and not t.tgisinternal
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4)
     or 'guard_soundoffs_open_start_trg' < 'a0_guard_soundoff_lock_trg' or 'guard_soundoffs_open_start_trg' < 'guard_soundoffs_derive_filed_on_behalf_trg' then
    v_problems := array_append(v_problems, 'guard_soundoffs_open_start_trg is missing, disabled, not a BEFORE INSERT row trigger, or sorts before the guard lock / the filed_on_behalf derivation');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dtr_resolve_period_open_start postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
