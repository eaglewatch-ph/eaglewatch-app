-- supabase/migrations/20260531_020000_manhour_crosscheck_trend_rpcs.sql
-- OOS5 Crosscheck trend: numerator (violations) + denominator (observed guard-shifts).
-- Half-month bucket of work_date. SECURITY INVOKER so existing RLS scopes both
-- admin (all) and supervisor (own). Type lists are passed in (DRY w/ reconcile-dar.ts).

-- Numerator: violation counts per (half-month bucket, group).
create or replace function manhour_crosscheck_trend(
  p_from            date,
  p_to              date,
  p_violation_types text[],   -- NULL = all families
  p_group_by        text,     -- 'detachment' | 'supervisor' | 'violation_type' | 'status'
  p_detachment_ids  uuid[]    -- NULL = no extra filter (rely on RLS)
) returns table (
  bucket_key      text,
  bucket_start    date,
  group_key       text,
  violation_count bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_group_by not in ('detachment','supervisor','violation_type','status') then
    raise exception 'invalid p_group_by: %', p_group_by;
  end if;

  -- NOTE: supervisor attribution uses the CURRENT detachment_supervisors snapshot
  -- (no effective/until dates exist on that table), so a violation is attributed to
  -- the detachment's present supervisor(s), not whoever was assigned on work_date.
  -- A NULL-shift row = a detachment-wide (DC) / roving (SA) supervisor and is matched
  -- for BOTH shifts; a detachment with multiple concurrent supervisors fans each
  -- violation out to each of them (portfolio view).
  if p_group_by = 'supervisor' then
    return query
      select
        to_char(v.work_date, 'YYYY-MM') ||
          case when extract(day from v.work_date) <= 15 then '-H1' else '-H2' end,
        (case when extract(day from v.work_date) <= 15
              then date_trunc('month', v.work_date)::date
              else (date_trunc('month', v.work_date) + interval '15 days')::date end),
        ds.employee_id::text,
        count(*)::bigint
      from biometric_violations v
      join detachment_supervisors ds
        on ds.detachment_id = v.detachment_id and (ds.shift = v.shift or ds.shift is null)
      where v.work_date between p_from and p_to
        and (p_detachment_ids is null or v.detachment_id = any (p_detachment_ids))
        and (p_violation_types is null or v.violation_type = any (p_violation_types))
      group by 1, 2, 3;
  else
    return query
      select
        to_char(v.work_date, 'YYYY-MM') ||
          case when extract(day from v.work_date) <= 15 then '-H1' else '-H2' end,
        (case when extract(day from v.work_date) <= 15
              then date_trunc('month', v.work_date)::date
              else (date_trunc('month', v.work_date) + interval '15 days')::date end),
        (case p_group_by
           when 'detachment'     then v.detachment_id::text
           when 'violation_type' then v.violation_type
           when 'status'         then v.status
         end),
        count(*)::bigint
      from biometric_violations v
      where v.work_date between p_from and p_to
        and (p_detachment_ids is null or v.detachment_id = any (p_detachment_ids))
        and (p_violation_types is null or v.violation_type = any (p_violation_types))
      group by 1, 2, 3;
  end if;
end;
$$;

-- Denominator: observed guard-shifts (distinct guard×date×shift) per (bucket, group).
-- detachment/supervisor → per entity; violation_type/status → bucket total (group_key NULL).
create or replace function manhour_crosscheck_observed_shifts(
  p_from           date,
  p_to             date,
  p_group_by       text,
  p_detachment_ids uuid[]
) returns table (
  bucket_key            text,
  bucket_start          date,
  group_key             text,
  observed_guard_shifts bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_group_by not in ('detachment','supervisor','violation_type','status') then
    raise exception 'invalid p_group_by: %', p_group_by;
  end if;

  -- NOTE: supervisor attribution uses the CURRENT detachment_supervisors snapshot
  -- (no effective/until dates exist on that table), so a violation is attributed to
  -- the detachment's present supervisor(s), not whoever was assigned on work_date.
  -- A NULL-shift row = a detachment-wide (DC) / roving (SA) supervisor and is matched
  -- for BOTH shifts; a detachment with multiple concurrent supervisors fans each
  -- violation out to each of them (portfolio view).
  if p_group_by = 'supervisor' then
    return query
      select
        to_char(se.work_date, 'YYYY-MM') ||
          case when extract(day from se.work_date) <= 15 then '-H1' else '-H2' end,
        (case when extract(day from se.work_date) <= 15
              then date_trunc('month', se.work_date)::date
              else (date_trunc('month', se.work_date) + interval '15 days')::date end),
        ds.employee_id::text,
        count(distinct (se.guard_id, se.work_date, se.shift))::bigint
      from biometric_scan_events se
      join detachment_supervisors ds
        on ds.detachment_id = se.detachment_id and (ds.shift = se.shift or ds.shift is null)
      where se.work_date between p_from and p_to
        and se.guard_id is not null
        and (p_detachment_ids is null or se.detachment_id = any (p_detachment_ids))
      group by 1, 2, 3;
  elsif p_group_by = 'detachment' then
    return query
      select
        to_char(se.work_date, 'YYYY-MM') ||
          case when extract(day from se.work_date) <= 15 then '-H1' else '-H2' end,
        (case when extract(day from se.work_date) <= 15
              then date_trunc('month', se.work_date)::date
              else (date_trunc('month', se.work_date) + interval '15 days')::date end),
        se.detachment_id::text,
        count(distinct (se.guard_id, se.work_date, se.shift))::bigint
      from biometric_scan_events se
      where se.work_date between p_from and p_to
        and se.guard_id is not null
        and (p_detachment_ids is null or se.detachment_id = any (p_detachment_ids))
      group by 1, 2, 3;
  else
    -- violation_type / status: bucket total, broadcast to each series in TS.
    return query
      select
        to_char(se.work_date, 'YYYY-MM') ||
          case when extract(day from se.work_date) <= 15 then '-H1' else '-H2' end,
        (case when extract(day from se.work_date) <= 15
              then date_trunc('month', se.work_date)::date
              else (date_trunc('month', se.work_date) + interval '15 days')::date end),
        null::text,
        count(distinct (se.guard_id, se.work_date, se.shift))::bigint
      from biometric_scan_events se
      where se.work_date between p_from and p_to
        and se.guard_id is not null
        and (p_detachment_ids is null or se.detachment_id = any (p_detachment_ids))
      group by 1, 2;
  end if;
end;
$$;

revoke all on function manhour_crosscheck_trend(date, date, text[], text, uuid[]) from public;
revoke all on function manhour_crosscheck_trend(date, date, text[], text, uuid[]) from anon;
grant execute on function manhour_crosscheck_trend(date, date, text[], text, uuid[]) to authenticated, service_role;

revoke all on function manhour_crosscheck_observed_shifts(date, date, text, uuid[]) from public;
revoke all on function manhour_crosscheck_observed_shifts(date, date, text, uuid[]) from anon;
grant execute on function manhour_crosscheck_observed_shifts(date, date, text, uuid[]) to authenticated, service_role;
