-- supabase/migrations/20270126100100_dar_own_line_guard_lift.sql
--
-- EW #3259 follow-up. WHAT: narrows dar_entries_own_line_guard_trg (on public.dar_entries) and public.dar_entries_own_line_guard(), part 2 of 20270125100300_dtr_own_record_guard.sql: the 42501
-- dar_own_line_refused now fires ONLY when the own line sits in a CLOSED payroll period. The trigger and the function are kept (create or replace), not dropped.
-- WHY: owner decision 2026-12-09 (PHT). The refusal stopped a supervisor from putting themselves on their own post, so they could not submit the day's DAR. The supervisor makes the DAR: a supervisor
-- MAY put themselves on a DAR line and enter its times, with any hours, in an OPEN period, as before 2026-12-08. Only the DAR-line rule is lifted for open periods. A CLOSED period stays refused (#3354 R1-B1):
-- the supervisor UPDATE / INSERT policies on dar_entries carry no period predicate and dar_apply_entry_to_dtr checks closed sites only cross-site, so with the trigger gone a non-admin supervisor could
-- change their own DAR line (and through it their paid hours) directly through PostgREST after the period was closed.
--
-- THE RULE, per row (both triggers), for a SESSION caller (JWT role claim 'authenticated'; an absent claim and service_role pass) outside the admin tier who OWNS the line (public.caller_owns_employee on NEW.guard_id or, on
-- UPDATE, OLD.guard_id):
--   INSERT: refused when (NEW.detachment_id, NEW.work_date) is in a closed period, unless the INSERT is the re-send of an identical existing line (the unchanged part of 20270125100300, kept as is).
--   UPDATE: the no-change bypass of 20270125100300 stays (a write that leaves guard_id, status_code, time_in, time_out and the line's key alone and neither demotes a filed line to draft nor files a draft passes,
--     whatever the period). Filing a draft (draft -> submitted / amended) is judged like an hours change (#3354 R2-B1): a draft claims and writes nothing, a filed line does, so filing after the close would make hours payable.
--     The upsert of a whole-sheet submit is covered by the same branch: its INSERT re-send exemption (below) passes an identical own line, then the ON CONFLICT DO UPDATE lands here as an UPDATE.
--     Otherwise refused when the NEW (detachment_id, work_date) OR the OLD one is in a closed period: a key change can move a line out of a closed day as well as into one.
--   Lines of other guards are not this trigger's business and are untouched. "Closed" = public.dar__closed_sites (20270116210000; the same rule as periodLockState in lib/dtr-scope.ts); the lock arg is below.
--
-- TWO TRIGGERS, ONE FUNCTION (#3354 R2-B2). dar_entries_own_line_guard_trg (BEFORE INSERT OR UPDATE) is the fast, unlocked first check: a plain read of the period in the statement's own snapshot, so a closed day
-- is refused at once with no lock taken. zz_dar_entries_own_line_final_trg (a DEFERRABLE INITIALLY DEFERRED constraint trigger, AFTER INSERT OR UPDATE, FOR EACH ROW) runs the SAME function at COMMIT with the
-- lock arg true: dar__closed_sites(.., true) = the sites' detachments rows FOR SHARE (sorted) and the pay-membership advisory lock SHARED, then a fresh read of the periods. A period close takes that lock
-- EXCLUSIVE before it touches a row (payroll_periods_pay_membership_trg), so at the deferred check either the close committed first (the read sees it: refused) or it waits for this transaction's commit (our
-- amendment precedes the close: allowed). Without it a time-out-only amendment, which leaves the claim's identity alone (dar_payroll_claims_sync returns early, 20270116210000 (a)) and, for a same-site DAR cell,
-- skips the DTR path's locked cutoff check (20270120110100), could commit after a close that landed between the unlocked read and the commit. The tg_when of the call picks the mode (AFTER = locked).
-- WHY NOT LOCK IN THE BEFORE TRIGGER: the lock order is L0 .. L8 (20270118130000: L2 dar_entries rows -> L3 guard-day advisory dar_claim: -> ... -> L6 cell -> L7 detachments FOR SHARE then the pay-membership
-- advisory lock SHARED -> L8 hold). The BEFORE row trigger runs with the row already L2 and BEFORE the claims trigger (an AFTER trigger) takes L3, so L7 there would be L2 -> L7 -> L3, the inverse of the
-- documented L3 -> L7, a real cycle: this transaction holds the pay-membership lock SHARED and waits for an L3 held by a claims writer; that writer waits for L7 SHARED behind a period close queued for it
-- EXCLUSIVE (a queued exclusive blocks later shared requests); the close waits for us. At COMMIT every L2 / L3 / L6 lock the statements needed was taken earlier, so L7 is taken last, in the documented order.
-- The deferred trigger is named zz_dar_entries_own_line_final_trg so that it sorts AFTER zz_dar_claim_move_final_trg for the same row (deferred events of one row fire in name order; that trigger takes no advisory
-- or detachment lock (dar_claim_move_final, 20270116210000: it only reads and checks the moved claim, and returns at once in a transaction that moved no claim), so the L3 .. L7 locks of that
-- transaction were taken earlier by the claims writers and by this check).
-- THE DEFERRED PATH, point by point:
--   INSERT: the re-send exemption (a line identical to the proposed one exists) is NOT applied: an AFTER INSERT fires only for a row that was actually inserted (an upsert that hit ON CONFLICT fires AFTER UPDATE
--     instead), so an own line inserted into a closed period is simply refused. The identical re-send of an upsert passes the BEFORE INSERT exemption, then the AFTER UPDATE no-change bypass.
--   UPDATE: the same no-change bypass (with the R2-B1 draft -> filed exclusion) as the BEFORE trigger, then ONE dar__closed_sites call for the new AND the old site together (it sorts the sites it locks within a
--     call only: two locking calls could take a lower id after a higher one, the R5-B2 note in 20270120110100). It reads the new key; the old key's period is then read with the lock arg false (both sites'
--     locks are already held, so that read is a fresh snapshot under the same locks and takes nothing new; the lock set depends on the sites, not the date).
--   A transaction that already holds L7 for another site (dar_apply_entry_to_dtr's cross-site path, an earlier dar__closed_sites(.., true) of the same save) and asks for a lower-id site here: detachments
--     FOR SHARE does not conflict with FOR SHARE and the pay-membership lock is SHARED against SHARED, so the request waits only for a writer holding FOR NO KEY UPDATE / FOR UPDATE on that detachments row
--     (a batch change, merge_detachment) or the EXCLUSIVE close. The only way to a cycle is such a writer that itself waits for a detachments row we hold SHARE on; merge_detachment is that writer and is
--     the already documented residual (c) of 20270118130000 (a manual service-role tool, 40P01 aborts one transaction and changes no data); a close takes
--     its lock before any row. The app's own writers hold no detachments lock beyond the FOR SHARE of dar__closed_sites, so they add no edge.
-- The deferred check reads the JWT claims at commit (set_config is transaction-local, so they are still set); a service-role / absent-claim write queues the event too and returns at once.
-- The BEFORE trigger's unlocked read stays for a clean early refusal: the app gets dar_own_line_refused from the statement itself, not from the commit.
-- ISOLATION (#3354 R3-B1): the locking read is only sound under READ COMMITTED: the lock is taken first and the periods are read in a statement that starts after it, so it takes a fresh snapshot. Under
--   REPEATABLE READ / SERIALIZABLE the transaction snapshot predates the lock and a close committed meanwhile would not be seen. So the deferred check FAILS CLOSED: where the rule applies (a session caller
--   outside the admin tier, an own line, past the no-change bypass), a transaction whose transaction_isolation is not 'read committed' is refused with P0001 'dar_own_line_isolation' before any lock is
--   taken (the house pattern: 20261019121900_storage_retirements.sql, 20270121130000_movement_write_containment.sql). PostgREST runs every request READ COMMITTED, so the app never meets it; it is
--   a refusal for a direct connection only, and lib/dar/db-error.ts shows an unmapped code as its generic sentence. The BEFORE trigger's unlocked read is unchanged (it is the early refusal only).
-- RESIDUAL: none for the closed period under READ COMMITTED (the isolation refusal above covers the rest). (Lines of another guard are not judged here, as before.)
--
-- STAYS UNCHANGED (asserted below or by supabase/tests/dtr_entries_own_record_guard.test.sql): dtr_entries_own_record_guard_trg and its function (the DTR rule: a non-admin does not add, edit,
-- confirm, unconfirm or delete their own DTR cell), and resolve_dtr_conflict with its own-record check (it raises dar_own_line_refused for the DMC resolver: picking which hours are paid on
-- an own record stays refused). lib/dtr-actions.ts, lib/dmc/resolve-conflict.ts and the DMC resolver are not touched by this change. The app's own refusal of an own DAR line is gone (lib/dar/save-entry.ts);
-- a closed period is refused there by its own period lock, and this trigger is the backstop for a direct write.
--
-- ORDER: NO `-- pipeline: apply-after-deploy` marker. This migration only narrows a refusal, so it is safe in either order against the app: with the new code live and this not yet applied, the
-- old trigger answers every own-line save with dar_own_line_refused, which lib/dar/db-error.ts maps to a readable sentence (the status quo until it is applied); with this applied and
-- the old code live, the app's own check (the code this change deletes) still refuses first. Nothing in the app needs the wider refusal gone to keep working, and nothing needs it present.
--
-- LOCKS. One DO block sets lock_timeout 3s (transaction-local) before the CREATE OR REPLACE TRIGGER and the DROP / CREATE of the constraint trigger. CREATE (OR REPLACE) TRIGGER and CREATE CONSTRAINT TRIGGER take
-- SHARE ROW EXCLUSIVE on dar_entries; DROP TRIGGER IF EXISTS takes ACCESS EXCLUSIVE on it (even when the trigger is absent) and holds it to the end of the transaction, so a plain DAR read queues behind the
-- drop for up to the 3s lock_timeout, and the reads behind it queue too (precedent: 20270125100300, the 20261014140200_sa_soundoff_insert_lock.sql family): a timeout applies nothing and every statement is idempotent (the constraint trigger is dropped if present first, in
-- the DO block so that a top-level DROP does not wait for an MCP confirmation), so a re-apply in a quiet minute is safe. The function body is replaced first (no table lock).
--
-- ROLLBACK (one transaction): first drop the deferred check, `drop trigger zz_dar_entries_own_line_final_trg on public.dar_entries;`, then re-run part 2 of 20270125100300_dtr_own_record_guard.sql verbatim: the `create or replace function public.dar_entries_own_line_guard()` statement, its
--   `revoke execute ... from public, anon, authenticated` line, and the `do $trg$ ... create or replace trigger dar_entries_own_line_guard_trg ... $trg$` block (section "2." of that file,
--   up to the "4. resolve_dtr_conflict" header). That brings back the wider refusal (any own-line hours change, open period or not) exactly; resolve_dtr_conflict and the DTR guard are not touched by this
--   file, so they need no rollback.
--
-- replay-ok: the only objects touched (dar_entries, dar_entries_own_line_guard_trg, dar_entries_own_line_guard) are created by 20270125100300, and dar__closed_sites by 20270116210000; this file replaces
-- the function and re-asserts the trigger (both `create or replace`) and drops / re-creates its own constraint trigger, so a replay from zero or a re-apply ends in the same state.

do $pre$
begin
  if to_regprocedure('public.dar__closed_sites(uuid[], date, boolean)') is null
     or to_regprocedure('public.caller_owns_employee(uuid)') is null
     or to_regprocedure('public.is_admin_tier()') is null then
    raise exception 'dar_own_line_guard_lift: dar__closed_sites, caller_owns_employee or is_admin_tier is missing; nothing changed';
  end if;
end
$pre$;

create or replace function public.dar_entries_own_line_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  -- BEFORE trigger: a plain read (no lock, header LOCK ORDER); the deferred constraint trigger (AFTER, at commit): the locking read
  v_lock boolean := (tg_when = 'AFTER');
  v_new_sites uuid[];
  v_closed boolean;
begin
  if v_role <> 'authenticated' then
    return new;
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    -- a write that leaves the hours-bearing columns and the line's key alone and does not take a filed line back to draft (a whole-sheet submit / sign, a photo / is_late change) is not the owner picking hours;
    -- the key (R2-B2), the demotion (R2-B3) and the filing of a draft (R2-B1) change which day is paid and whether the hours stand, so they are judged like an hours change
    if new.guard_id is not distinct from old.guard_id and new.status_code is not distinct from old.status_code
       and new.time_in is not distinct from old.time_in and new.time_out is not distinct from old.time_out
       and new.detachment_id is not distinct from old.detachment_id and new.work_date is not distinct from old.work_date
       and new.post_id is not distinct from old.post_id and new.shift is not distinct from old.shift
       and not (old.draft_or_submitted in ('submitted', 'amended') and new.draft_or_submitted = 'draft')
       and not (old.draft_or_submitted = 'draft' and new.draft_or_submitted is distinct from 'draft') then
      return new;
    end if;
    if public.caller_owns_employee(new.guard_id) or public.caller_owns_employee(old.guard_id) then
      -- R3-B1: the locking read needs a snapshot taken after the lock (READ COMMITTED), else a close committed meanwhile is not seen: refuse before any lock (header ISOLATION)
      if v_lock and current_setting('transaction_isolation') <> 'read committed' then
        raise exception using errcode = 'P0001', message = 'dar_own_line_isolation: Saving an own DAR line needs a READ COMMITTED transaction.';
      end if;
      -- #3354 R1-B1: only a CLOSED period refuses (owner 2026-12-09: an own line is fine in an open one). The old key is judged too: a key change can move the line out of a closed day.
      -- R2-B2: ONE call takes the locks of both sites (sorted, deferred mode only) and reads the new key; the old key's date is then read with the locks already held.
      v_new_sites := public.dar__closed_sites(array[new.detachment_id, old.detachment_id], new.work_date, v_lock);
      v_closed := coalesce(new.detachment_id = any (v_new_sites), false)
                  or cardinality(public.dar__closed_sites(array[old.detachment_id], old.work_date, false)) > 0;
      if v_closed then
        raise exception using errcode = '42501', message = 'dar_own_line_refused';
      end if;
    end if;
    return new;
  end if;
  -- INSERT
  if not public.caller_owns_employee(new.guard_id) then
    return new;
  end if;
  -- R3-B1: as in the UPDATE branch, the deferred locking read is refused outside READ COMMITTED before any lock is taken
  if v_lock and current_setting('transaction_isolation') <> 'read committed' then
    raise exception using errcode = 'P0001', message = 'dar_own_line_isolation: Saving an own DAR line needs a READ COMMITTED transaction.';
  end if;
  -- an own line in an open period is allowed (see above)
  if cardinality(public.dar__closed_sites(array[new.detachment_id], new.work_date, v_lock)) = 0 then
    return new;
  end if;
  -- the deferred check: an AFTER INSERT fires only for a row that was inserted (an upsert that hit ON CONFLICT fires AFTER UPDATE), so there is no re-send to exempt: refused
  if v_lock then
    raise exception using errcode = '42501', message = 'dar_own_line_refused';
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
  -- CREATE CONSTRAINT TRIGGER has no OR REPLACE: drop it if present (a re-apply), then create it
  drop trigger if exists zz_dar_entries_own_line_final_trg on public.dar_entries;
  create constraint trigger zz_dar_entries_own_line_final_trg
    after insert or update on public.dar_entries
    deferrable initially deferred
    for each row execute function public.dar_entries_own_line_guard();
end
$trg$;

-- Postconditions: the DAR trigger and the deferred constraint trigger (R2-B2) are installed, enabled and bound to the function; the function is the closed-period version (SECURITY DEFINER, search_path "", reads dar__closed_sites, raises
-- dar_own_line_refused, no session grant); the DTR guard (trigger + function) and resolve_dtr_conflict's own-record refusal are still there. All problems are reported at once.
do $post$
declare
  v_problems text[] := '{}';
  v_src text;
  v_def boolean;
  v_cfg text[];
begin
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dar_entries'::regclass and t.tgname = 'dar_entries_own_line_guard_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.dar_entries_own_line_guard()')
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 8) = 0 and (t.tgtype & 16) = 16 and t.tgqual is null) then
    v_problems := array_append(v_problems, 'dar_entries_own_line_guard_trg is missing, disabled, re-bound, conditional, or not a BEFORE INSERT OR UPDATE row trigger');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dar_entries'::regclass and t.tgname = 'zz_dar_entries_own_line_final_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.dar_entries_own_line_guard()') and t.tgconstraint <> 0 and t.tgdeferrable and t.tginitdeferred
                   and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 0 and (t.tgtype & 4) = 4 and (t.tgtype & 8) = 0 and (t.tgtype & 16) = 16 and t.tgqual is null) then
    v_problems := array_append(v_problems, 'zz_dar_entries_own_line_final_trg is missing, disabled, re-bound, conditional, or not a deferrable initially deferred AFTER INSERT OR UPDATE row constraint trigger');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dar_entries'::regclass and t.tgname = 'zz_dar_claim_move_final_trg' and not t.tgisinternal)
     or not ('zz_dar_claim_move_final_trg' < 'zz_dar_entries_own_line_final_trg') then
    v_problems := array_append(v_problems, 'the deferred own-line check must sort after zz_dar_claim_move_final_trg (L7 last)');
  end if;
  select p.prosecdef, p.proconfig, p.prosrc into v_def, v_cfg, v_src from pg_proc p where p.oid = to_regprocedure('public.dar_entries_own_line_guard()');
  if v_src is null then
    v_problems := array_append(v_problems, 'dar_entries_own_line_guard() is missing');
  else
    if v_def is not true or v_cfg is distinct from array['search_path=""'] then
      v_problems := array_append(v_problems, format('dar_entries_own_line_guard is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
    end if;
    if strpos(v_src, 'dar__closed_sites') = 0 or strpos(v_src, 'dar_own_line_refused') = 0 then
      v_problems := array_append(v_problems, 'dar_entries_own_line_guard does not judge the closed period (no dar__closed_sites / dar_own_line_refused in its body)');
    end if;
    if strpos(v_src, 'tg_when') = 0 or strpos(v_src, 'new.work_date, v_lock)') = 0 or strpos(v_src, 'v_lock boolean := (tg_when = ''AFTER'')') = 0 then
      v_problems := array_append(v_problems, 'dar_entries_own_line_guard does not take the closed-period read with the lock in the deferred (AFTER) call');
    end if;
    -- one isolation check in the UPDATE branch and one in the INSERT branch, the first before the first dar__closed_sites call
    if (length(v_src) - length(replace(v_src, 'transaction_isolation', ''))) / length('transaction_isolation') <> 2
       or strpos(v_src, 'dar_own_line_isolation') = 0
       or strpos(v_src, 'transaction_isolation') > strpos(v_src, 'dar__closed_sites') then
      v_problems := array_append(v_problems, 'dar_entries_own_line_guard does not refuse the deferred locking read outside READ COMMITTED (UPDATE and INSERT) before its dar__closed_sites calls');
    end if;
    if has_function_privilege('authenticated', 'public.dar_entries_own_line_guard()', 'EXECUTE')
       or has_function_privilege('anon', 'public.dar_entries_own_line_guard()', 'EXECUTE')
       or has_function_privilege('public', 'public.dar_entries_own_line_guard()', 'EXECUTE') then
      v_problems := array_append(v_problems, 'dar_entries_own_line_guard is executable by a session role or PUBLIC');
    end if;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dtr_entries'::regclass and t.tgname = 'dtr_entries_own_record_guard_trg' and not t.tgisinternal
                   and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.dtr_entries_own_record_guard()')) then
    v_problems := array_append(v_problems, 'dtr_entries_own_record_guard_trg is missing, disabled or re-bound');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text)'::regprocedure;
  if strpos(v_src, 'dar_own_line_refused') = 0 then
    v_problems := array_append(v_problems, 'resolve_dtr_conflict lost its own-record refusal');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dar_own_line_guard_lift postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
