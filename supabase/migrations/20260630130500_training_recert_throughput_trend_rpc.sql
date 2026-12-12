-- Phase 9 / PR7b — retroactive recert-activity throughput trend. Buckets
-- training_module_completions.completed_at by PHT month, split by source
-- (initial / retake / recert). Works day 1 (reads existing timestamps).
-- SECURITY DEFINER + service_role-only execute (mirrors snapshot_kpis_for_today):
-- training_module_completions SELECT is admin-gated (roles && ['admin']) and the
-- Analytics page calls this via the service-role admin client. p_group_by reserved
-- for future cohort splits ('source' only in v1; raises otherwise).
create or replace function training_recert_throughput_trend(
  p_from     date,
  p_to       date,
  p_group_by text default 'source'
) returns table (
  bucket_key   text,
  bucket_start date,
  source       text,
  n            bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if p_group_by <> 'source' then
    raise exception 'invalid p_group_by: % (only ''source'' supported in v1)', p_group_by;
  end if;

  return query
    select
      to_char((c.completed_at at time zone 'Asia/Manila'), 'YYYY-MM')          as bucket_key,
      date_trunc('month', (c.completed_at at time zone 'Asia/Manila'))::date   as bucket_start,
      c.source                                                                 as source,
      count(*)::bigint                                                         as n
    from training_module_completions c
    where c.completed_at is not null
      and (c.completed_at at time zone 'Asia/Manila')::date between p_from and p_to
    group by 1, 2, 3;
end;
$$;

revoke all on function training_recert_throughput_trend(date, date, text) from public;
revoke all on function training_recert_throughput_trend(date, date, text) from anon;
revoke all on function training_recert_throughput_trend(date, date, text) from authenticated;
grant execute on function training_recert_throughput_trend(date, date, text) to service_role;
