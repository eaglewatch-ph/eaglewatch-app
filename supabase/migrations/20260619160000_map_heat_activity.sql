-- 20260619160000_map_heat_activity.sql
-- Map PR8 heat metric: per-detachment ACTIVITY counts over a date range, for the
-- ops-map heatmap. Returns aggregate counts only — never row-level data. Density +
-- under-coverage are NOT here (density reuses workforce_lens_live_counts; coverage
-- gap is computed client-side from detachment_coverage_health already on the row).
-- RBAC is enforced by the calling server action (this definer bypasses RLS).
--   p_metric ∈ 'movements' | 'discipline' | 'requests'
--   movements   → guard_movement_reports, effective_date ∈ [start,end], non-cancelled.
--   discipline  → ias_records (NO status col; void = voided_at IS NULL),
--                 attribute COALESCE(ias.detachment_id, guard.detachment_id),
--                 filed_at::date ∈ [start,end].
--   requests    → guard_requests, status <> 'cancelled', start_date ∈ [start,end].
create or replace function public.map_heat_activity(p_metric text, p_start date, p_end date)
returns table(detachment_id uuid, value bigint)
language sql
security definer
set search_path to 'public'
as $$
  select g.detachment_id, count(*)::bigint as value
    from guard_movement_reports g
   where p_metric = 'movements'
     and g.detachment_id is not null
     and g.review_status not in ('cancelled','withdrawn')
     and g.effective_date between p_start and p_end
   group by g.detachment_id

  union all

  select coalesce(i.detachment_id, e.detachment_id) as detachment_id, count(*)::bigint as value
    from ias_records i
    join employees e on e.id = i.guard_id
   where p_metric = 'discipline'
     and i.voided_at is null
     and (i.filed_at at time zone 'Asia/Manila')::date between p_start and p_end
     and coalesce(i.detachment_id, e.detachment_id) is not null
   group by coalesce(i.detachment_id, e.detachment_id)

  union all

  select r.detachment_id, count(*)::bigint as value
    from guard_requests r
   where p_metric = 'requests'
     and r.status <> 'cancelled'
     and r.start_date between p_start and p_end
   group by r.detachment_id;
$$;

revoke execute on function public.map_heat_activity(text, date, date) from public, anon;
grant  execute on function public.map_heat_activity(text, date, date) to authenticated, service_role;

-- Supporting indexes for the range scans (guard_movement_reports already has
-- idx_gmr_effdate_det from the workforce migration).
create index if not exists idx_ias_detachment_filed on ias_records (detachment_id, filed_at);
create index if not exists idx_ias_filed on ias_records (filed_at);
create index if not exists idx_guard_requests_det_start on guard_requests (detachment_id, start_date);
