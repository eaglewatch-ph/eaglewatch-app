-- supabase/migrations/20270111100400_dtr_entries_session_hours_bound_and_own_end_rpc_cap.sql
-- EW #2651 + #2695, round-1 review of PR #2754. Two database-side closures:
--
-- 1. #2651 (R1-B1): dtr_entries had no database bound on the hours a SESSION could write. editDtrEntry / createDtrEntry now refuse hours outside 0-48 in the app, but PostgREST
--    reaches the table directly, so hours_rendered / hours_worked get a BEFORE INSERT OR UPDATE OF hours_rendered, hours_worked trigger: 0 <= value <= 48, 23514 with a constant message.
--    It judges ONLY a write made by a session role itself (current_user in ('authenticated','anon')) and only a column whose value changed, like dtr_entries_dar_owned_guard
--    (20261008190000): SECURITY INVOKER on purpose, so the SECURITY DEFINER derive paths (apply_soundoff_to_dtr, rederive_dtr_cell, the DAR writers, flag recompute) run as the function owner and
--    pass, as does the service role. Live audit 2026-11-28 (read-only): hours_rendered never above 48 (max 24.67); hours_worked above 48 on 319 rows (max 935.88), all derived, none
--    manually edited: those rows stay editable for every other column (an UPDATE that leaves the value unchanged passes). R2-B2: clearing hours_rendered to NULL is refused while the
--    resulting hours_worked is outside 0-48, because the hours reader then falls back to hours_worked. R3-B1: so is flipping a non-working status (day_off / absent / leave) to a working
--    one while coalesce(hours_rendered, hours_worked) is outside 0-48 (status is in the trigger's column list for that; R4-B1 widened it from hours_rendered NULL only).
--
-- 2. #2695 (R1-B3): edit_guard_soundoff_locked is the service role's write, which guard_soundoffs_hours_bound (20270111100200) exempts. The app decides "is this the caller's own End"
--    BEFORE calling it, so an employee link committed in between could land 30 h on what is now the caller's own End. The function now rechecks, when the patch carries hours outside
--    0.5-24, whether the sound-off's guard_id is one of p_actor's own employees (user_id or linked_user_ids, the test of guard_soundoffs_derive_filed_on_behalf). It locks that employee row
--    BY ID with FOR SHARE and tests ownership on the locked row, so an account link or unlink of that employee waits for this transaction; a link committed before the re-check is seen
--    and refused with 23514, one committing after the edit is the same as linking after it. Everything else is the 20270105110300 definition, byte for byte (security invoker, search_path = '', the revoke / grant).
--
-- ROLLBACK:
--   drop trigger if exists dtr_entries_session_hours_bound_trg on public.dtr_entries;
--   drop function if exists public.dtr_entries_session_hours_bound();
--   and re-run the function body of 20270105110300_guard_soundoff_edit_store_key.sql (create or replace function public.edit_guard_soundoff_locked ... plus its revoke / grant).
-- admin-tier-ok: edit_guard_soundoff_locked — the 'admin' literal is the name of the p_right argument the app passes (the allow-list key), not a caller role test; the tier itself is re-verified under the lock by guard_soundoff_pin_check (has_admin_tier_role), unchanged from 20261223100000.

create or replace function public.dtr_entries_session_hours_bound()
returns trigger
language plpgsql
set search_path = ''
as $tf$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if new.hours_rendered is not null and (tg_op = 'INSERT' or new.hours_rendered is distinct from old.hours_rendered)
     and (new.hours_rendered < 0 or new.hours_rendered > 48) then
    raise exception 'dtr_entries hours out of range' using errcode = '23514';
  end if;
  if new.hours_worked is not null and (tg_op = 'INSERT' or new.hours_worked is distinct from old.hours_worked)
     and (new.hours_worked < 0 or new.hours_worked > 48) then
    raise exception 'dtr_entries hours out of range' using errcode = '23514';
  end if;
  -- R2-B2: dtrEntryHours falls back to hours_worked when hours_rendered is NULL, so clearing hours_rendered on a legacy row would make its out-of-range hours_worked count again.
  -- Clearing is refused while the resulting hours_worked is outside 0-48 (editDtrEntry's non-working path clears it with hours_worked = 0 in the same update, which passes).
  if tg_op = 'UPDATE' and new.hours_rendered is null and old.hours_rendered is not null
     and new.hours_worked is not null and (new.hours_worked < 0 or new.hours_worked > 48) then
    raise exception 'dtr_entries hours out of range' using errcode = '23514';
  end if;
  -- R3-B1: dtrEntryHours counts 0 for a non-working status (day_off / absent / leave, lib/dtr/hours.ts) but falls back to hours_worked for a working one. Flipping such a cell to a working
  -- status would make the value dtrEntryHours reads count, hours_rendered when set, else hours_worked (R4-B1: also an unchanged out-of-range hours_rendered written by the service role);
  -- refused when that value is outside 0-48 (a flip that sets an in-range hours_rendered passes).
  if tg_op = 'UPDATE' and old.status in ('day_off', 'absent', 'leave') and new.status is distinct from old.status
     and coalesce(new.status, '') not in ('day_off', 'absent', 'leave')
     and coalesce(new.hours_rendered, new.hours_worked) is not null
     and (coalesce(new.hours_rendered, new.hours_worked) < 0 or coalesce(new.hours_rendered, new.hours_worked) > 48) then
    raise exception 'dtr_entries hours out of range' using errcode = '23514';
  end if;
  return new;
end;
$tf$;
revoke execute on function public.dtr_entries_session_hours_bound() from public, anon, authenticated;

do $drop$
begin
  drop trigger if exists dtr_entries_session_hours_bound_trg on public.dtr_entries;
end
$drop$;
create trigger dtr_entries_session_hours_bound_trg
  before insert or update of hours_rendered, hours_worked, status on public.dtr_entries
  for each row execute function public.dtr_entries_session_hours_bound();

create or replace function public.edit_guard_soundoff_locked(
  p_actor uuid, p_id uuid, p_right text, p_patch jsonb, p_expected_row jsonb, p_rows jsonb, p_cells jsonb, p_dates date[], p_unconfirm_date date)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guard  uuid;
  v_status text;
  v_key    text;
  v_n      integer;
  v_old_det uuid;
  v_moves  boolean;
  v_own    boolean;
begin
  if p_actor is null or p_id is null or p_right is null or p_patch is null or p_expected_row is null or p_rows is null or p_cells is null
     or p_dates is null or p_right not in ('admin', 'super-admin', 'own-report', 'own-site', 'cover')
     or jsonb_typeof(p_patch) <> 'object' or p_patch = '{}'::jsonb then
    raise exception 'edit_guard_soundoff_locked: bad arguments' using errcode = '22023';
  end if;
  -- the allow-list per right, BEFORE any lock: nothing a right may not set ever reaches the UPDATE
  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key not in ('type', 'detachment_id', 'shift', 'hours_rendered', 'edit_reason_code', 'edit_reason_detail')
       or (v_key = 'type' and p_right not in ('admin', 'super-admin'))
       or (v_key = 'detachment_id' and p_right not in ('admin', 'super-admin', 'own-report')) then
      raise exception 'edit_guard_soundoff_locked: patch key not allowed for this right' using errcode = '22023';
    end if;
  end loop;
  set local lock_timeout = '5s';

  select s.guard_id, s.detachment_id into v_guard, v_old_det from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  v_status := public.guard_soundoff_pin_check(v_guard, p_id, p_actor, p_right, p_expected_row, p_rows, p_cells, p_dates);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  -- #2695 / R1-B3: an End on the actor's OWN employee record stays inside 0.5-24 on this service-role path too (guard_soundoffs_hours_bound exempts the service role). The app checks
  -- first; this re-checks on the employee row locked BY ID (FOR SHARE, ownership read from the locked row, not filtered in the WHERE), so a link committed before this statement is seen and
  -- refused, and one that commits later waits for this edit: the same end state as linking after it.
  if p_patch ? 'hours_rendered' and nullif(p_patch ->> 'hours_rendered', '') is not null
     and ((p_patch ->> 'hours_rendered')::numeric < 0.5 or (p_patch ->> 'hours_rendered')::numeric > 24) then
    select (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) into v_own
      from public.employees e where e.id = v_guard for share;
    if coalesce(v_own, false) then
      raise exception 'guard_soundoffs.hours_rendered out of range for this caller' using errcode = '23514';
    end if;
  end if;

  -- a changed post is refused while any report is linked (owner 2026-11-28). The sound-off row is locked FIRST, so a report INSERT for it (20270105110500 reads this row FOR SHARE)
  -- either already committed (seen below) or waits and then sees the new post; then the linked reports are locked so a reviewer's decision cannot slip in. Nothing is written.
  v_moves := p_patch ? 'detachment_id' and nullif(p_patch ->> 'detachment_id', '')::uuid is distinct from v_old_det;
  if v_moves then
    perform 1 from public.guard_soundoffs s where s.id = p_id for update;
    perform 1 from public.duty_extensions e where e.soundoff_id = p_id order by e.id for update;
    perform 1 from public.undertime_reports u where u.soundoff_id = p_id order by u.id for update;
    if exists (select 1 from public.duty_extensions e where e.soundoff_id = p_id)
       or exists (select 1 from public.undertime_reports u where u.soundoff_id = p_id) then
      return jsonb_build_object('status', 'report_linked');
    end if;
  end if;

  update public.guard_soundoffs s set
    type               = case when p_patch ? 'type' then p_patch ->> 'type' else s.type end,
    detachment_id      = case when p_patch ? 'detachment_id' then nullif(p_patch ->> 'detachment_id', '')::uuid else s.detachment_id end,
    shift              = case when p_patch ? 'shift' then p_patch ->> 'shift' else s.shift end,
    hours_rendered     = case when p_patch ? 'hours_rendered' then nullif(p_patch ->> 'hours_rendered', '')::numeric else s.hours_rendered end,
    edit_reason_code   = case when p_patch ? 'edit_reason_code' then p_patch ->> 'edit_reason_code' else s.edit_reason_code end,
    edit_reason_detail = case when p_patch ? 'edit_reason_detail' then p_patch ->> 'edit_reason_detail' else s.edit_reason_detail end,
    updated_at         = now(),
    last_edited_by     = p_actor
   where s.id = p_id and s.deleted_at is null;
  get diagnostics v_n = row_count;
  if v_n <> 1 then
    raise exception 'edit_guard_soundoff_locked: wrote % rows, rolled back', v_n;
  end if;

  -- the DMC un-confirm of the anchored cell, in the SAME transaction (it used to be a separate best-effort statement)
  -- #2355 R1-B4: a non-admin un-confirms ONLY a cell the app judged (its detachment is in p_cells, or it has none: open by the owner rule). The detachment is part of this
  -- UPDATE's predicate, so it is re-evaluated on the cell's CURRENT row version after the row lock: a DAR reassignment to another store that lands between the DTR pin and here
  -- (DAR propagation does not take the guard lock) leaves that store's confirmation alone, whatever its payroll period.
  if p_unconfirm_date is not null then
    update public.dtr_entries d set confirmed_by = null, confirmed_at = null
     where d.guard_id = v_guard and d.work_date = p_unconfirm_date and (d.confirmed_by is not null or d.confirmed_at is not null)
       and (p_right in ('admin', 'super-admin') or d.detachment_id is null
            or exists (select 1 from jsonb_array_elements(p_cells) c
                        where nullif(c ->> 'detachment_id', '')::uuid = d.detachment_id and (c ->> 'work_date')::date = d.work_date));
  end if;
  return jsonb_build_object('status', 'ok');
end
$$;

revoke all on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) from public, anon, authenticated;
grant execute on function public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date) to service_role;

do $post$
begin
  if not exists (select 1 from pg_trigger t
                  where t.tgrelid = 'public.dtr_entries'::regclass and t.tgname = 'dtr_entries_session_hours_bound_trg' and not t.tgisinternal and t.tgenabled <> 'D') then
    raise exception 'dtr_entries session hours bound postcondition failed: the trigger is missing or disabled';
  end if;
  if has_function_privilege('anon', 'public.dtr_entries_session_hours_bound()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.dtr_entries_session_hours_bound()', 'EXECUTE') then
    raise exception 'dtr_entries session hours bound postcondition failed: the function is executable by anon or authenticated';
  end if;
  if not exists (select 1 from pg_proc p
                  where p.oid = 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)'::regprocedure
                    and not p.prosecdef and p.prosrc like '%linked_user_ids%' and p.proconfig @> array['search_path=""'])
     or has_function_privilege('authenticated', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE') then
    raise exception 'edit_guard_soundoff_locked own-End cap postcondition failed: wrong body, search_path or grants';
  end if;
end
$post$;
