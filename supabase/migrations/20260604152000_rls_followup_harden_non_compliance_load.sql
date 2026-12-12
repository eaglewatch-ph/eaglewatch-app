-- Harden non_compliance_load (SA non-compliance reports RPC). It was
-- EXECUTE-able by anon/PUBLIC and ran as INVOKER reading 6 RLS-protected
-- objects (incl. the v_dtr_consecutive_streaks matview + unmanned_post_reviews).
-- As INVOKER its reads are already RLS-scoped to the caller, so real exposure
-- was low, but: (a) anon/PUBLIC has no business calling it (the only caller is
-- the authenticated SA reports loader), and (b) an inactive-but-valid-JWT
-- account could still invoke it. Add an is_active_user() gate and tighten the
-- grants. Kept INVOKER (NOT definer) so its reads stay RLS-scoped — converting
-- to definer would bypass RLS on unmanned_post_reviews + the embedded views.
--
-- This does NOT close the direct v_dtr_consecutive_streaks matview read (the
-- deferred "streak piece B") — that needs a definer-RPC refactor of this
-- function's matview reads, deliberately left for later.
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
  -- Defense-in-depth: only active signed-in users may pull non-compliance data.
  if not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'incidents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',       guard_id,
        'detachment_id',  detachment_id,
        'incident_date',  incident_date,
        'incident_type',  incident_type,
        'incident_at',    incident_at,
        'shift',          shift
      ))
      FROM v_dtr_noncompliance_incidents
      WHERE detachment_id = ANY(p_detachment_ids)
        AND incident_date BETWEEN p_period_start AND p_period_end
        AND incident_type IN ('late_start', 'missing_end')
    ), '[]'::jsonb),

    'streaks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',          guard_id,
        'detachment_id',     detachment_id,
        'work_date',         work_date,
        'duty_streak_days',  duty_streak_days,
        'off_streak_days',   off_streak_days,
        'shift',             shift
      ))
      FROM v_dtr_consecutive_streaks
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND (duty_streak_days >= 7 OR off_streak_days >= 2)
    ), '[]'::jsonb),

    'uir_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',       guard_id,
        'detachment_id',  detachment_id,
        'store_id',       store_id,
        'deviation_date', deviation_date,
        'kind',           kind,
        'uir_id',         uir_id,
        'uir_count',      uir_count,
        'deviation_at',   deviation_at,
        'shift',          shift
      ))
      FROM v_uir_deviations
      WHERE detachment_id = ANY(p_detachment_ids)
        AND deviation_date BETWEEN p_period_start AND p_period_end
    ), '[]'::jsonb),

    'inspection_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id',                   id,
        'client_kind',          client_kind,
        'guard_id',             guard_id,
        'guard_name',           guard_name,
        'detachment_id',        detachment_id,
        'sa_id',                sa_id,
        'submitted_at',         submitted_at,
        'haircut_flagged',      haircut_flagged,
        'uniform_flagged',      uniform_flagged,
        'bearing_low',          bearing_low,
        'attitude_low',         attitude_low,
        'logbook_flagged',      logbook_flagged,
        'sec_procedures_low',   sec_procedures_low
      ))
      FROM v_inspection_deviations
      WHERE client_kind = p_client_kind
        AND detachment_id = ANY(p_detachment_ids)
        AND submitted_at >= (p_period_start::timestamptz)
        AND submitted_at <= ((p_period_end + INTERVAL '1 day')::timestamptz)
    ), '[]'::jsonb),

    'unmanned', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id',            id,
        'detachment_id', detachment_id,
        'work_date',     work_date,
        'shift',         shift
      ))
      FROM unmanned_post_reviews
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND review_status = 'approved'
    ), '[]'::jsonb),

    'duty_warnings', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id',             guard_id,
        'detachment_id',        detachment_id,
        'latest_work_date',     latest_work_date,
        'current_duty_streak',  current_duty_streak,
        'shift',                shift
      ))
      FROM v_dtr_duty_streak_current
      WHERE detachment_id = ANY(p_detachment_ids)
        AND current_duty_streak IN (5, 6)
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.non_compliance_load(uuid[], date, date, text) from public, anon;
grant execute on function public.non_compliance_load(uuid[], date, date, text) to authenticated, service_role;
