-- supabase/migrations/20270105110600_clear_wrong_guard_store_link.sql
-- EW item 8, data half. PROD-KEYED DATA: clears the home-store link (employees.store_id -> NULL) of exactly ONE production guard whose link points at a store that is
-- not where they work. Off production nothing matches, the block NOTICE-skips and the replay stays green.
--
-- WHY. guard_soundoffs.store_id used to be stamped from the guard's employees.store_id while detachment_id is the post the guard picked. This one guard's
-- employee record carried a wrong store link (the store of a different post), so every sound-off carried a store that disagreed with its post, and a later data
-- fix that trusted the store moved a batch of sound-offs to the wrong site. The DATABASE now stamps the store from the picked post (guard_soundoffs_store_from_post_trg, 20270105110400, same PR); this
-- migration removes the stale link so nothing else reads it. NUMBERED AFTER the trigger / RPC files (110300, 110400, 110500) on purpose: it RAISES on any state it does not
-- recognise, and a raise here must never stop those files from applying. Owner decision 2026-11-27: fix the cause; NO sound-off or DTR row is moved back (they sit in closed
-- pay periods).
--
-- NO ID IN THIS FILE. The row is found by three salted md5 fingerprints (computed once off-repo from the production values; the values live in the owner's notes):
--   c_fp_full = md5(employees.id::text || ':' || employees.store_id::text || ':ew-item8')       the employee WITH the wrong link (ORIGINAL)
--   c_fp_det  = md5(employees.id::text || ':' || employees.detachment_id::text || ':ew-item8-det')  the same employee at the expected home post (ORIGINAL)
--   c_fp_id   = md5(employees.id::text || ':ew-item8-id')                                       the same employee whatever its link (COMPLETED check)
-- c_fp_det: an earlier data repair also changed this employee's home post, so the link is cleared only while the employee still sits at the post the repair
-- left them at; if anybody has moved them since, the file refuses (the fixed message below) and the owner decides, rather than clearing a link whose context changed.
-- Three states, judged before any write:
--   ORIGINAL   exactly one employee matches c_fp_full AND c_fp_det (it still has that store link and that post)  -> clear that one row, assert row_count = 1.
--   COMPLETED  no employee matches c_fp_full AND exactly one matches c_fp_id with store_id already NULL  -> NOTICE, no write (re-run safe).
--   OFF PROD   nothing matches either fingerprint  -> NOTICE skip.
--   anything else (the link changed to another store, two matches)  -> RAISE a fixed, data-free message; nothing changes.
--
-- SIDE EFFECTS of UPDATE OF store_id on employees (checked against every trigger on public.employees in supabase/migrations): none of the column-specific triggers
-- list store_id; the only trigger that fires is the statement-level nav_badge_signals_employees_upd (recomputes the nav badge signals, no row data). No movement,
-- history or audit-row trigger. guard_soundoffs / dtr_entries rows keep the store_id they already carry.
--
-- ROLLBACK: set the guard's employees.store_id back to the previous store (the id is in the owner's notes, not the repo): update public.employees set store_id = '<id>' where id = '<id>'.

set local lock_timeout = '5s';

do $b$
declare
  c_fp_full constant text := '6ea5ef3319714615efb57183d8f95080';
  c_fp_det  constant text := '4d622ab947e733941ab8ae3c0cfa7263';
  c_fp_id   constant text := 'c864bdb9442717ae2244eb013e33365d';
  v_orig       int;
  v_id         int;
  v_id_cleared int;
  v_rows       int;
begin
  select count(*) into v_orig
    from public.employees e
   where e.store_id is not null and md5(e.id::text || ':' || e.store_id::text || ':ew-item8') = c_fp_full
     and e.detachment_id is not null and md5(e.id::text || ':' || e.detachment_id::text || ':ew-item8-det') = c_fp_det;
  select count(*), count(*) filter (where e.store_id is null) into v_id, v_id_cleared
    from public.employees e
   where md5(e.id::text || ':ew-item8-id') = c_fp_id;

  if v_orig = 0 and v_id = 0 then
    raise notice 'clear_wrong_guard_store_link: the employee is not in this database, not the production database, skipping';
    return;
  end if;

  if v_orig = 0 and v_id = 1 and v_id_cleared = 1 then
    raise notice 'clear_wrong_guard_store_link: already completed (store link is empty), nothing to do';
    return;
  end if;

  if v_orig <> 1 or v_id <> 1 then
    raise exception 'clear_wrong_guard_store_link: neither the original nor the completed state, nothing changed';
  end if;

  update public.employees e
     set store_id = null
   where e.store_id is not null and md5(e.id::text || ':' || e.store_id::text || ':ew-item8') = c_fp_full
     and e.detachment_id is not null and md5(e.id::text || ':' || e.detachment_id::text || ':ew-item8-det') = c_fp_det;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then
    raise exception 'clear_wrong_guard_store_link: expected to clear exactly one store link, rolled back';
  end if;
  raise notice 'clear_wrong_guard_store_link: cleared the store link of one employee';
end
$b$;
