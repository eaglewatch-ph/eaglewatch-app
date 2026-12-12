-- supabase/migrations/20270126110000_soundoff_report_store_and_home_read.sql
-- EW #2806 + #3292. Two database-side pieces, one file.
--
-- WHY.
--   #2806. edit_guard_soundoff_locked refuses a changed POST while a duty-extension / undertime report is linked to the sound-off (report_linked, owner 2026-11-28), but "changed post" was only
--   "the patch carries a detachment_id different from the stored one". A row with NO post (detachment_id null) that an admin turns into a day_off (or a day_off back into a Start / End) keeps its
--   null post, so the refusal never fired and the type changed under the claim. v_moves is now also true when the post stays NULL (stored null, patch leaves it null) and the patch moves type into or out
--   of 'day_off'. Same lock-then-refuse block, same 'report_linked' answer.
--   #3292. The guard's home page read today's sound-offs under RLS, where a login sees only the rows it filed: a Start filed from the guard's OTHER login read as "no Start today". The new
--   public.my_soundoffs_on reads the guard's own logins' rows for one Manila day through the same ownership gate as my_open_start (20270125090000).
--
-- WHAT.
--   1. public.edit_guard_soundoff_locked: CREATE OR REPLACE restating the 20270111100400 body verbatim, with TWO changes: (a) v_moves widened as above (it reads v_old_type next to v_old_det); (b) v_old_det / v_old_type re-read from the row, now locked, right after the pin check returns ok, so the move is judged on what is stored and not on a read taken before the lock (R1-B4).
--      SECURITY INVOKER, search_path = '', REVOKE ALL FROM public, anon, authenticated, GRANT EXECUTE TO service_role: all as live. The pre-check below refuses over any other body.
--   2. public.my_soundoffs_on(p_guard uuid, p_day date) returns (type text, submitted_at timestamptz): live rows of p_guard whose submitted_at falls in the Manila day p_day, filed by one of the guard's own
--      logins (the guard_soundoffs__own_open_start rule: not filed_on_behalf, submitted_by not null, current employees.user_id / linked_user_ids only for rows before the 2026-11-16 18:36:57+00 cutoff), newest first, at most 50; nothing unless the caller is an active user AND owns p_guard (caller_owns_employee). SECURITY DEFINER, search_path = '',
--      EXECUTE to authenticated only. A row a staff member filed on the guard's behalf is not the guard's own and is not returned.
--
-- PRE-CHECK (read-only on production: supabase db query --read-only --remote=<ref>):
--   select md5(p.prosrc) from pg_proc p where p.oid = 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)'::regprocedure;   -- f4444270b7ac1ddbe91fc782d3257303 (20270111100400; computed on the replayed local stack)
--   After this file the body's md5 is dafb65e68b02fc310b0c6ee94c34f231.
--
-- ROLLBACK (one transaction):
--   re-run the create or replace function public.edit_guard_soundoff_locked of 20270111100400_dtr_entries_session_hours_bound_and_own_end_rpc_cap.sql verbatim (md5 f4444270b7ac1ddbe91fc782d3257303; its revoke / grant are unchanged),
--   then   drop function if exists public.my_soundoffs_on(uuid, date);
--   (the app falls back to its direct read when the function is missing, so the drop is safe at any time).
-- admin-tier-ok: edit_guard_soundoff_locked — the 'admin' literal is the name of the p_right argument the app passes (the allow-list key), not a caller role test; the tier itself is re-verified under the lock by guard_soundoff_pin_check (has_admin_tier_role), unchanged from 20261223100000.
-- replay-ok: the guard reads only objects earlier migrations created.

set local lock_timeout = '5s';

-- 0. Guard: only the live and replayed body of 20270111100400; its own result is refused too (md5 differs), so a re-apply changes nothing it did not mean to.
do $pre$
declare
  v_md5 text;
begin
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)');
  if v_md5 is distinct from 'f4444270b7ac1ddbe91fc782d3257303' then
    raise exception 'soundoff_report_store_and_home_read: edit_guard_soundoff_locked is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
  if to_regprocedure('public.is_active_user()') is null or to_regprocedure('public.caller_owns_employee(uuid)') is null then
    raise exception 'soundoff_report_store_and_home_read: is_active_user or caller_owns_employee is missing; nothing changed';
  end if;
end
$pre$;

-- 1. #2806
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
  v_old_type text;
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

  select s.guard_id, s.detachment_id, s.type into v_guard, v_old_det, v_old_type from public.guard_soundoffs s where s.id = p_id;
  if v_guard is null then
    return jsonb_build_object('status', 'gone');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_guard::text, 0));

  v_status := public.guard_soundoff_pin_check(v_guard, p_id, p_actor, p_right, p_expected_row, p_rows, p_cells, p_dates);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  -- R1-B4: the post and type read above came before the lock, and the pin does not pin them across an A-B-A change; re-read them from the now-locked row so v_moves judges what is stored.
  select s.detachment_id, s.type into v_old_det, v_old_type from public.guard_soundoffs s where s.id = p_id;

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
  -- #2806: a row with NO post (detachment_id null) moves too when the patch turns it into, or out of, a day_off: the report-bearing End / Start of a no-post row would otherwise change type under its claim.
  v_moves := (p_patch ? 'detachment_id' and nullif(p_patch ->> 'detachment_id', '')::uuid is distinct from v_old_det)
          or (v_old_det is null
              and (not p_patch ? 'detachment_id' or nullif(p_patch ->> 'detachment_id', '') is null)
              and p_patch ? 'type' and ((p_patch ->> 'type') = 'day_off') is distinct from (v_old_type = 'day_off'));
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

-- 2. #3292: the guard's own logins' sound-offs for one Manila day (the home page's "what did I file today").
create or replace function public.my_soundoffs_on(p_guard uuid, p_day date)
returns table (type text, submitted_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $fn$
  select s.type, s.submitted_at
    from public.guard_soundoffs s
   where (select public.is_active_user()) and (select public.caller_owns_employee(p_guard))
     and s.guard_id = p_guard
     and s.deleted_at is null
     and s.submitted_at >= (p_day::timestamp at time zone 'Asia/Manila')
     and s.submitted_at <  ((p_day + 1)::timestamp at time zone 'Asia/Manila')
     -- the same "own filing" rule as guard_soundoffs__own_open_start (20270125090000): the filing-time marker decides; rows before the 2026-11-16 18:36:57+00 cutoff (the marker was only a column default)
     -- are judged by the guard's current logins instead.
     and not s.filed_on_behalf
     and s.submitted_by is not null
     and (s.submitted_at >= timestamptz '2026-11-16 18:36:57+00'
          or exists (select 1 from public.employees e
                      where e.id = p_guard and (s.submitted_by = e.user_id or s.submitted_by = any (e.linked_user_ids))))
   order by s.submitted_at desc
   limit 50
$fn$;
revoke execute on function public.my_soundoffs_on(uuid, date) from public, anon;
grant execute on function public.my_soundoffs_on(uuid, date) to authenticated;

-- 3. Postconditions: every problem is collected and raised once.
do $post$
declare
  v_problems text[] := array[]::text[];
  v_src text;
  v_def boolean;
  v_cfg text[];
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'v_old_type') = 0 or strpos(v_src, 'report_linked') = 0 or strpos(v_src, 'linked_user_ids') = 0 then
    v_problems := v_problems || format('edit_guard_soundoff_locked is not SECURITY INVOKER with search_path "" or lost its rules (%s)', v_cfg);
  end if;
  if has_function_privilege('authenticated', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE')
     or has_function_privilege('anon', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE')
     or has_function_privilege('public', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE') then
    v_problems := v_problems || format('edit_guard_soundoff_locked is not executable by service_role only');
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.my_soundoffs_on(uuid, date)'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'caller_owns_employee') = 0 or strpos(v_src, 'is_active_user') = 0
     or strpos(v_src, 'deleted_at is null') = 0 or strpos(v_src, 'linked_user_ids') = 0 or strpos(v_src, 'Asia/Manila') = 0 then
    v_problems := v_problems || format('my_soundoffs_on is not SECURITY DEFINER with search_path "" or lost its ownership / active gate or filters (%s)', v_cfg);
  end if;
  if not has_function_privilege('authenticated', 'public.my_soundoffs_on(uuid, date)', 'EXECUTE')
     or has_function_privilege('anon', 'public.my_soundoffs_on(uuid, date)', 'EXECUTE')
     or has_function_privilege('public', 'public.my_soundoffs_on(uuid, date)', 'EXECUTE') then
    v_problems := v_problems || format('my_soundoffs_on is not executable by authenticated only (anon / PUBLIC must not)');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'soundoff_report_store_and_home_read postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
