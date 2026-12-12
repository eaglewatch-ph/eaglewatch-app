-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- View: sa_other_activities enriched with the most recent prior submission
-- across all six SA submission tables (for the "Time Since Last Activity" column).
create or replace view public.sa_other_activities_with_prev as
with all_subs as (
  select submitted_by, submitted_at as filed_at from public.sa_soundoffs
  union all
  select submitted_by, submitted_at from public.sa_inspections_sp
  union all
  select submitted_by, submitted_at from public.sa_inspections_det
  union all
  select submitted_by, created_at  from public.sa_critical_incidents
  union all
  select submitted_by, created_at  from public.sa_accessibility_reports
  union all
  select submitted_by, created_at  from public.sa_other_activities
)
select
  o.*,
  (
    select max(a.filed_at)
    from all_subs a
    where a.submitted_by = o.submitted_by
      and a.filed_at < o.created_at
  ) as previous_activity_at
from public.sa_other_activities o;

grant select on public.sa_other_activities_with_prev to authenticated;

-- RPC: returns the most recent submission timestamp across all 6 SA tables for a given user.
-- Used by the new-entry form to show "Time Since Last Activity" before a row exists in the view.
create or replace function public.sa_last_submission_at(p_submitted_by uuid)
returns timestamptz language sql stable security invoker as $$
  select max(filed_at) from (
    select submitted_at as filed_at from public.sa_soundoffs            where submitted_by = p_submitted_by
    union all
    select submitted_at                from public.sa_inspections_sp     where submitted_by = p_submitted_by
    union all
    select submitted_at                from public.sa_inspections_det    where submitted_by = p_submitted_by
    union all
    select created_at                  from public.sa_critical_incidents where submitted_by = p_submitted_by
    union all
    select created_at                  from public.sa_accessibility_reports where submitted_by = p_submitted_by
    union all
    select created_at                  from public.sa_other_activities   where submitted_by = p_submitted_by
  ) t;
$$;

grant execute on function public.sa_last_submission_at(uuid) to authenticated;
