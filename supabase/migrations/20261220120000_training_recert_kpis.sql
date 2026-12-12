-- 20261220120000_training_recert_kpis.sql
--
-- The dashboard Recert card read its five headline numbers (guards tracked, compliant, due soon, overdue, modules tracked) by paging
-- EVERY current completed training cycle (4,436 on prod 2026-11-19, with module + employee embeds) plus the cadence overrides, every
-- employee id and their detachments into Node, then resolving cadence and due dates in JS: ~962 ms and 1.5 MB for 5 integers. With any
-- cadence override present the "recurring modules only" prefilter is dropped, so the whole table is paged.
--
-- training_recert_kpis() computes the same five integers in one query. It mirrors the JS EXACTLY (source of truth: lib/training/
-- recert-classify.ts, recert.ts, cadence-context.ts, cadence.ts, recert-analytics.ts; pinned by scripts/sql-arms/fixtures/
-- recert-kpis-cases.json, asserted by the sql-arm AND by lib/training/recert-kpis-parity.test.ts):
--   * cohort: current (superseded_at is null), completed cycles; terminal employee statuses dropped (a NULL status is KEPT); audience
--     split by p_training_only_statuses (office_staff = office, everyone else incl. a NULL status = guards). Both status lists are
--     passed from TypeScript (EMPLOYEE_INACTIVE_STATUSES / EMPLOYEE_TRAINING_ONLY_STATUSES stay the one definition).
--   * cadence: the lowest-rank matching training_cadence_overrides row wins (detachment+module 0, detachment+track 1, client+module 2,
--     client+track 3); a `never` winner or an interval with a NULL value drops the row; no match = the module default. A row without a usable
--     value AND unit, or with value 0, is dropped (same as the JS `!cadence.value || !cadence.unit`).
--   * due date follows JS Date semantics, NOT Postgres interval semantics: `days` = completed_at + value x 24 h exactly (never
--     `interval '1 day'`, which follows the session TimeZone's DST); `months` = setUTCMonth(getUTCMonth() + value), which keeps the UTC
--     day-of-month and lets it OVERFLOW (Jan 31 + 1 month = Mar 3; Postgres' `+ interval '1 month'` would clamp to Feb 28). Here: the first
--     of the target UTC month plus the original offset into its month. completed_at is cut to milliseconds first (JS parses PostgREST's
--     microsecond text to ms), so a boundary row cannot flip.
--   * state: p_now > due = overdue; due - p_now <= p_due_soon_days x 24 h = due soon; else up to date. Per employee the WORST state
--     counts; modules_tracked = surviving rows. The rate (percent) stays in TypeScript (recertRate), one definition.
--
-- LANGUAGE sql STABLE SECURITY INVOKER, search_path = public, pg_temp. Called only by the service-role admin client (which bypasses
-- RLS, like today's loader); EXECUTE for service_role only, revoked from PUBLIC / anon / authenticated.
-- Additive: nothing else changes (Analytics tab, Refreshers lens, Expiring Files, snapshot cron, profile chip stay on the JS path).
--
-- Restore (a prod drop needs its own owner go): revert the app commit (the card returns to the JS loader); the function may stay, or
-- DROP FUNCTION public.training_recert_kpis(timestamptz, integer, boolean, text[], text[]).

create or replace function public.training_recert_kpis(
  p_now timestamptz,
  p_due_soon_days integer,
  p_office boolean,
  p_inactive_statuses text[],
  p_training_only_statuses text[]
)
returns table (
  total_guards integer,
  compliant integer,
  due_soon integer,
  overdue integer,
  modules_tracked integer
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with base as (
    select c.employee_id,
           date_trunc('milliseconds', c.completed_at) as done,
           coalesce(ov.mode_never, false) as never,
           case when ov.rank is not null then ov.v else m.refresher_interval_value end as v,
           case when ov.rank is not null then ov.u else m.refresher_interval_unit end as u
    from public.training_module_completions c
    join public.training_modules m on m.id = c.module_id
    join public.employees e on e.id = c.employee_id
    left join public.detachments d on d.id = e.detachment_id
    left join lateral (
      select (o.mode = 'never') as mode_never,
             o.refresher_interval_value as v,
             o.refresher_interval_unit as u,
             (case when o.detachment_id is not null then 0 else 2 end)
               + (case when o.module_id is null then 1 else 0 end) as rank
      from public.training_cadence_overrides o
      where o.curriculum_id = c.curriculum_id
        and (o.module_id is null or o.module_id = c.module_id)
        and ((o.detachment_id is not null and o.detachment_id = e.detachment_id)
          or (o.client_id is not null and o.client_id = d.client_id))
      order by rank
      limit 1
    ) ov on true
    where c.superseded_at is null
      and c.completed_at is not null
      and (e.status is null or not (e.status = any(coalesce(p_inactive_statuses, '{}'::text[]))))
      and (coalesce(e.status = any(coalesce(p_training_only_statuses, '{}'::text[])), false) = p_office)
  ),
  due as (
    select employee_id,
           case when u = 'days'
                then done + v * interval '24 hours'
                else ((date_trunc('month', done at time zone 'UTC') + make_interval(months => v)
                       + ((done at time zone 'UTC') - date_trunc('month', done at time zone 'UTC'))) at time zone 'UTC')
           end as due_at
    from base
    where not never and v is not null and v <> 0 and u is not null
  ),
  st as (
    select employee_id,
           max(case when p_now > due_at then 2
                    when due_at - p_now <= p_due_soon_days * interval '24 hours' then 1
                    else 0 end) as worst,
           count(*) as n
    from due
    group by employee_id
  )
  select count(*)::integer,
         (count(*) filter (where worst = 0))::integer,
         (count(*) filter (where worst = 1))::integer,
         (count(*) filter (where worst = 2))::integer,
         coalesce(sum(n), 0)::integer
  from st
$$;

revoke all on function public.training_recert_kpis(timestamptz, integer, boolean, text[], text[]) from public, anon, authenticated;
grant execute on function public.training_recert_kpis(timestamptz, integer, boolean, text[], text[]) to service_role;
