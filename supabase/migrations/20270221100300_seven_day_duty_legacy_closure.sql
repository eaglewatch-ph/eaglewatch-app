-- 7th-Day Duty approval, PR A task 4: the legacy closure of public.record_deviation_action. The body below is the LIVE body (pulled read-only 2026-12-14; identical to
-- 20261207100001_own_site_write_scope.sql) with ONE addition: once the feature has been durably activated (seven_day_status().active, i.e. seven_day_control.activated_at is set),
--   * `approved` and `reason` on a seven_day row whose work date is on or after the floor are refused (42501) when the DATABASE resolves the row's detachment to McDonalds or Planet Sports
--     (seven_day_client_kind of the stored detachment; the client hint the caller sends is never used). Each day of a streak is judged by its OWN work date, so a streak that crosses the floor
--     keeps its pre-floor days on the old path and sends its post-floor days to the 7th-Day Duty tab.
--   * every `warning:duty:` key is refused, whatever the action (the day-5/6 warning moves to the tab as an advance request).
-- Pausing the reconcile (seven_day_control.reconcile_paused) never reopens the path: only `activated_at` is read, and it is immutable once set. `for_discipline` on a seven_day row, and every
-- other deviation kind, are unchanged. The function keeps SECURITY DEFINER, VOLATILE, SET search_path = '', its signature and its grants (authenticated + service_role, nothing for anon).
-- Before activation (the state this migration ships in) the added branches never run: behaviour is byte-for-byte the previous one.
--
-- ROLLBACK: re-apply the function body of 20261207100001_own_site_write_scope.sql (create or replace; same signature, SET and grants).

create or replace function public.record_deviation_action(
  p_deviation_key text, p_detachment_id uuid, p_row_date date, p_guard_id uuid,
  p_client_kind text, p_action_type text, p_reason text)
returns table (id uuid, guard_id uuid)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid      uuid := auth.uid();
  v_reason   text := nullif(btrim(p_reason), '');
  v_tier     boolean;
  v_roles    text[];
  v_guard    uuid;
  v_det      uuid;
  v_category text;
  v_kind     text;
  v_found    boolean := false;
  v_active   boolean;
  v_floor    date;
begin
  -- 1. caller. The service role has no auth.uid(): it has its own table grant and never goes through this function.
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 2. validation (fixed messages; nothing from the arguments is echoed)
  if p_deviation_key is null or btrim(p_deviation_key) = '' or p_detachment_id is null or p_row_date is null
     or p_action_type is null or p_action_type not in ('reason', 'for_discipline', 'approved')
     or (p_action_type in ('reason', 'approved') and v_reason is null)
     or char_length(coalesce(v_reason, '')) > 2000 then
    raise exception 'Invalid deviation action' using errcode = '22023';
  end if;

  -- 3. role. Self-approval stays allowed (owner 2026-11-16).
  v_tier := (select public.is_admin_tier());
  select coalesce(p.roles, '{}'::text[]) into v_roles from public.profiles p where p.id = v_uid;
  if not (v_tier
          or (p_action_type = 'approved' and v_roles && array['supervisor']::text[])
          or (p_action_type in ('reason', 'for_discipline') and v_roles && array['sa', 'supervisor']::text[])) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 4. scope: the readers below bypass RLS, so the caller's sites are checked first. Coverers have no arm here.
  if not (v_tier or p_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 4b. 7th-Day Duty (task 4): once activated (durable; a pause never reopens it) a duty warning is no longer justified or approved through this function.
  select s.active, s.floor into v_active, v_floor from public.seven_day_status() s;
  if coalesce(v_active, false) and p_deviation_key like 'warning:duty:%' then
    raise exception '7th-day duty now goes through the 7th-Day Duty tab' using errcode = '42501';
  end if;

  -- 5. identity: the deviation row must exist here, for this guard, that day, under that key; the stored values are the server's.
  if p_deviation_key like 'warning:duty:%' then
    select s.guard_id, s.detachment_id, 'warning'::text, 'day_' || s.current_duty_streak::text
      into v_guard, v_det, v_category, v_kind
      from public.get_current_duty_streaks(array[p_detachment_id], p_guard_id, 5, null, null, null) s
     where s.current_duty_streak in (5, 6)
       and s.detachment_id = p_detachment_id
       and s.guard_id is not null and s.guard_id is not distinct from p_guard_id
       and s.latest_work_date = p_row_date
       and 'warning:duty:' || s.guard_id::text || ':' || to_char(s.latest_work_date, 'YYYY-MM-DD') = p_deviation_key
     limit 1;
    v_found := found;
  else
    select r.guard_id, r.detachment_id, r.category, r.kind
      into v_guard, v_det, v_category, v_kind
      from public.non_compliance_rows(array[p_detachment_id], p_row_date, p_row_date, p_client_kind, p_guard_id) r
     where r.row_key = p_deviation_key
       and r.detachment_id = p_detachment_id
       and r.guard_id is not distinct from p_guard_id
       and r.row_date = p_row_date
     order by r.row_uid
     limit 1;
    v_found := found;
  end if;
  if not v_found then
    raise exception 'Deviation not found' using errcode = 'P0002';
  end if;

  -- 5b. 7th-Day Duty (task 4): a seven_day row on or after the floor at a McDonalds / Planet Sports detachment (resolved HERE from the stored detachment, never from the hint) goes through the tab.
  --      `for_discipline` is not a justification and stays open. Each day is judged by its own work date.
  if coalesce(v_active, false) and v_kind = 'seven_day' and p_action_type in ('approved', 'reason')
     and p_row_date >= v_floor and public.seven_day_client_kind(v_det) is not null then
    raise exception '7th-day duty now goes through the 7th-Day Duty tab' using errcode = '42501';
  end if;

  return query
    insert into public.deviation_actions
      (deviation_key, action_type, reason, submitted_by, guard_id, detachment_id, deviation_category, deviation_kind)
    values
      (p_deviation_key, p_action_type, v_reason, v_uid, v_guard, v_det, v_category, v_kind)
    returning public.deviation_actions.id, public.deviation_actions.guard_id;
end;
$fn$;
revoke execute on function public.record_deviation_action(text, uuid, date, uuid, text, text, text) from public, anon;
grant execute on function public.record_deviation_action(text, uuid, date, uuid, text, text, text) to authenticated, service_role;
