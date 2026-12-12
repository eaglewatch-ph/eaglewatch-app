-- Close the streak-data read for inactive accounts (the deferred "piece B"),
-- the proper way. v_dtr_consecutive_streaks (matview) and v_dtr_duty_streak_current
-- (security_invoker view over it) are both authenticated-SELECTable directly via
-- PostgREST, so an offboarded account with a valid JWT can read streak data. We
-- can't put RLS on a matview, so we funnel every legit read through gated
-- SECURITY DEFINER RPCs and then REVOKE the direct grants (the REVOKE ships in a
-- SEPARATE migration applied AFTER the app deploys, so prod's current direct
-- readers don't hard-break in the window between migrate and deploy).
--
-- This migration is the ADDITIVE half: the two definer RPCs + rerouting
-- non_compliance_load's two streak reads through them. Safe to apply immediately.
--
-- Inside a definer function owned by postgres, the security_invoker view
-- v_dtr_duty_streak_current evaluates as postgres, so it keeps working after the
-- matview grant is revoked from authenticated.

create or replace function public.get_consecutive_streaks(
  p_guard_id       uuid    default null,
  p_detachment_ids uuid[]  default null,
  p_start          date    default null,
  p_end            date    default null
) returns table (
  guard_id         uuid,
  detachment_id    uuid,
  work_date        date,
  duty_streak_days bigint,
  off_streak_days  bigint,
  shift            text
)
language plpgsql security definer stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select s.guard_id, s.detachment_id, s.work_date,
           s.duty_streak_days, s.off_streak_days, s.shift
    from public.v_dtr_consecutive_streaks s
    where (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$$;

create or replace function public.get_current_duty_streaks(
  p_detachment_ids uuid[]  default null,
  p_guard_id       uuid    default null,
  p_min_streak     int     default null,
  p_since          date    default null
) returns table (
  guard_id           uuid,
  detachment_id      uuid,
  latest_work_date   date,
  current_duty_streak bigint,
  shift              text
)
language plpgsql security definer stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select d.guard_id, d.detachment_id, d.latest_work_date, d.current_duty_streak, d.shift
    from public.v_dtr_duty_streak_current d
    where (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_guard_id   is null or d.guard_id = p_guard_id)
      and (p_min_streak is null or d.current_duty_streak >= p_min_streak)
      and (p_since      is null or d.latest_work_date >= p_since);
end;
$$;

revoke all on function public.get_consecutive_streaks(uuid, uuid[], date, date) from public, anon;
revoke all on function public.get_current_duty_streaks(uuid[], uuid, int, date) from public, anon;
grant execute on function public.get_consecutive_streaks(uuid, uuid[], date, date) to authenticated, service_role;
grant execute on function public.get_current_duty_streaks(uuid[], uuid, int, date) to authenticated, service_role;

-- Reroute non_compliance_load's two streak reads through the definer RPCs so the
-- upcoming REVOKE doesn't break the SA non-compliance reports. The other four
-- subqueries keep reading their (un-revoked) RLS-scoped objects directly.
create or replace function public.non_compliance_load(
  p_detachment_ids uuid[],
  p_period_start   date,
  p_period_end     date,
  p_client_kind    text
) returns jsonb
language plpgsql
stable
set search_path = public
as $$
begin
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'incidents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'incident_date', incident_date,
        'incident_type', incident_type, 'incident_at', incident_at, 'shift', shift))
      FROM v_dtr_noncompliance_incidents
      WHERE detachment_id = ANY(p_detachment_ids)
        AND incident_date BETWEEN p_period_start AND p_period_end
        AND incident_type IN ('late_start', 'missing_end')
    ), '[]'::jsonb),
    'streaks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'work_date', work_date,
        'duty_streak_days', duty_streak_days, 'off_streak_days', off_streak_days, 'shift', shift))
      FROM public.get_consecutive_streaks(null, p_detachment_ids, p_period_start, p_period_end)
      WHERE duty_streak_days >= 7 OR off_streak_days >= 2
    ), '[]'::jsonb),
    'uir_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'store_id', store_id,
        'deviation_date', deviation_date, 'kind', kind, 'uir_id', uir_id, 'uir_count', uir_count,
        'deviation_at', deviation_at, 'shift', shift))
      FROM v_uir_deviations
      WHERE detachment_id = ANY(p_detachment_ids)
        AND deviation_date BETWEEN p_period_start AND p_period_end
    ), '[]'::jsonb),
    'inspection_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'client_kind', client_kind, 'guard_id', guard_id, 'guard_name', guard_name,
        'detachment_id', detachment_id, 'sa_id', sa_id, 'submitted_at', submitted_at,
        'haircut_flagged', haircut_flagged, 'uniform_flagged', uniform_flagged, 'bearing_low', bearing_low,
        'attitude_low', attitude_low, 'logbook_flagged', logbook_flagged, 'sec_procedures_low', sec_procedures_low))
      FROM v_inspection_deviations
      WHERE client_kind = p_client_kind
        AND detachment_id = ANY(p_detachment_ids)
        AND submitted_at >= (p_period_start::timestamptz)
        AND submitted_at <= ((p_period_end + INTERVAL '1 day')::timestamptz)
    ), '[]'::jsonb),
    'unmanned', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'detachment_id', detachment_id, 'work_date', work_date, 'shift', shift))
      FROM unmanned_post_reviews
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND review_status = 'approved'
    ), '[]'::jsonb),
    'duty_warnings', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'latest_work_date', latest_work_date,
        'current_duty_streak', current_duty_streak, 'shift', shift))
      FROM public.get_current_duty_streaks(p_detachment_ids, null, 5, null)
      WHERE current_duty_streak IN (5, 6)
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.non_compliance_load(uuid[], date, date, text) from public, anon;
grant execute on function public.non_compliance_load(uuid[], date, date, text) to authenticated, service_role;
