-- supabase/migrations/20270105110300_guard_soundoff_edit_store_key.sql
-- EW item 8: moving a sound-off to another post is REFUSED while any extension / undertime report is linked to it.
--
-- WHY. A report (duty_extensions / undertime_reports) carries its own detachment_id and store_id, copied from the End it was filed with and linked by soundoff_id, and its hours
-- are a deviation from the prescribed hours OF THAT POST. Correcting the End to another post therefore either left the report at the old post (the review screens filter by the
-- report's own detachment), or, if the report followed, kept hours that mean something else at the new post, or let a reviewer approve a report whose post changed under the open
-- screen. Owner decision 2026-11-28: report rows are never moved; a sound-off with ANY linked report (any review_status) cannot change post. The claim is denied or settled first.
-- The sound-off's own store is set by the database (20270105110400, guard_soundoffs_store_from_post_trg), so the edit RPC takes no store_id key (a store_id in the patch is
-- refused 22023 like every key outside the allow-list, as before item 8). A report INSERT cannot race this refusal: 20270105110500 makes the report take its post and store from
-- the sound-off it names, reading that row FOR SHARE (it waits for the lock this function takes).
--
-- WHAT THIS CHANGES: public.edit_guard_soundoff_locked, when the patch changes detachment_id:
--   * the sound-off row itself is locked FOR UPDATE first (a report insert for it waits, then sees the post this transaction commits);
--   * then the linked reports are locked FOR UPDATE (a reviewer deciding one waits for this transaction);
--   * if any report row is linked (pending or decided) the edit returns status 'report_linked' and nothing is written.
-- Apart from that block the function is the 20261223100000 definition (section 3; md5 of the live body 57e2364fa94080fcf1a5e5b3fb01e770 on production).
-- Function replacement keeps its owner and grants; the REVOKE / GRANT lines are restated so the intended ACL is visible here.
-- ORDER: any time; the app maps the new status 'report_linked' (an old app would show a generic failure for it). Plan: apply 110300 + 110400 + 110500 on the owner's go BEFORE the
-- merge, the repair 110600 after.
-- ROLLBACK: re-apply the function body from 20261223100000_guard_soundoff_locked_writes.sql (section 3).
-- admin-tier-ok: edit_guard_soundoff_locked — the 'admin' literal is the name of the p_right argument the app passes (the allow-list key), not a caller role test; the tier itself is re-verified under the lock by guard_soundoff_pin_check (has_admin_tier_role), unchanged from 20261223100000.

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
