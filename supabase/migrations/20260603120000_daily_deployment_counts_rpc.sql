-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Spec A (A3): daily deployment stats. Source = applied Assignment Orders
-- (review_status='deployed'), attributed by effective_date (the locked
-- day-attribution). Two SECURITY INVOKER functions, modeled on gm_type_counts:
--
-- 1. daily_deployment_counts — RAW per-origin groupings. Deliberately does NOT
--    derive the Back-to-Duty/Fresh/Transferred category in SQL; it returns
--    prior_status + whether the detachment changed, and the TS helper
--    lib/movements/deployment-category.ts classifies (single source of truth).
-- 2. deployment_distinct_guards — exact overall distinct-guard count for the
--    report headline (a guard deployed twice in the window = 2 in total, 1 here).

create or replace function public.daily_deployment_counts(
  p_from date,
  p_to date,
  p_detachment uuid default null
)
returns table (
  prior_status text,
  detachment_changed boolean,
  distinct_guards int,
  total int
)
language sql stable security invoker as $$
  select
    gmr.prior_status::text                                          as prior_status,
    (gmr.prior_detachment_id is distinct from gmr.detachment_id)    as detachment_changed,
    count(distinct gmr.guard_id)::int                               as distinct_guards,
    count(*)::int                                                   as total
  from public.guard_movement_reports gmr
  where gmr.review_status = 'deployed'
    and gmr.movement_type = 'assignment_order'
    and gmr.effective_date >= p_from
    and gmr.effective_date <= p_to
    and (p_detachment is null or gmr.detachment_id = p_detachment)
  group by gmr.prior_status, (gmr.prior_detachment_id is distinct from gmr.detachment_id);
$$;

grant execute on function public.daily_deployment_counts(date, date, uuid) to authenticated;

create or replace function public.deployment_distinct_guards(
  p_from date,
  p_to date,
  p_detachment uuid default null
)
returns int
language sql stable security invoker as $$
  select count(distinct gmr.guard_id)::int
  from public.guard_movement_reports gmr
  where gmr.review_status = 'deployed'
    and gmr.movement_type = 'assignment_order'
    and gmr.effective_date >= p_from
    and gmr.effective_date <= p_to
    and (p_detachment is null or gmr.detachment_id = p_detachment);
$$;

grant execute on function public.deployment_distinct_guards(date, date, uuid) to authenticated;
