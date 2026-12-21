-- Non-Compliance "Approve" becomes admin-only (owner decision 2026-12-21). Until now every SA could approve a deviation, even their own justification, because SA accounts
-- carry the `supervisor` role and public.record_deviation_action let `supervisor` approve (owner 2026-11-16, self-approval). Now `approved` needs the ADMIN TIER holding the
-- reports-sa VIEW and EDIT right (is_admin_tier() + can_view_reports_sa_section() + can_edit_reports_sa_section()), the same approver rule as 7th-Day Duty. `reason` and
-- `for_discipline` are exactly as before (admin tier, or an sa / supervisor for their own sites).
-- The body is the latest definition (20270221100300_seven_day_duty_legacy_closure.sql: no later migration replaces it) with ONE change: step 3, the role check. The 7th-Day
-- closure blocks (4b, 5b), the row-identity step, SECURITY DEFINER, VOLATILE, SET search_path = '' and the grants (authenticated + service_role; nothing for anon) are unchanged.
-- No policy change is needed: since 20261207100001 deviation_actions has no session INSERT grant or policy, so this function is the only session write path (asserted in the test).
--
-- ROLLBACK: re-apply the function body of 20270221100300_seven_day_duty_legacy_closure.sql (create or replace; same signature, SET and grants).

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
  v_view     boolean;
  v_edit     boolean;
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

  -- 3. role. `approved` is admin-tier only (owner 2026-12-21): the admin tier holding the reports-sa VIEW and EDIT right, the same approver rule as 7th-Day Duty
  --    (seven_day_submit / seven_day_decide: can_view_reports_sa_section() and can_edit_reports_sa_section()). An SA or supervisor can no longer approve, their own
  --    justification included. `reason` and `for_discipline` are unchanged: the admin tier, or an sa / supervisor role (own-site scope is step 4).
  --    The three predicates are read in ONE statement so they share a snapshot: a profile edit landing between separate reads must not let the admin status of one state and the section rights of another combine.
  select (select public.is_admin_tier()), (select public.can_view_reports_sa_section()), (select public.can_edit_reports_sa_section())
    into v_tier, v_view, v_edit;
  select coalesce(p.roles, '{}'::text[]) into v_roles from public.profiles p where p.id = v_uid;
  if p_action_type = 'approved' then
    if not (coalesce(v_tier, false) and coalesce(v_view, false) and coalesce(v_edit, false)) then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  elsif not (v_tier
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
