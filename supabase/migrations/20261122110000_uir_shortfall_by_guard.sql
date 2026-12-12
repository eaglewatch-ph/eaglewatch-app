-- uir_shortfall_by_guard: one row per guard for the "Guards with no UIR" modal.
--
-- Why: the modal was fed by uir_shortfall (20260622120000), which returns ONE ROW PER LACKING GUARD-DAY.
-- Over a 365-day window that is ~24.6k rows for all clients, but PostgREST caps a response at
-- max_rows = 1000 (supabase/config.toml), so for admins and wide SA scopes the list silently dropped guards and
-- undercounted days. This aggregates in SQL: ~one row per guard (402 on prod over 365 days). uir_shortfall stays in
-- place for the code that is deployed today; dropping it is a follow-up.
--
--   zero_days        distinct duty days with 0 UIRs
--   one_days         distinct duty days with exactly 1 UIR (the "1 of 2" shortfall)
--   last_missed_date latest lacking (0 or 1) day
--   last_store_id / last_detachment_id  the store/detachment of that latest day (deterministic pick)
--   home_detachment_id  the guard's CURRENT home detachment (employees.detachment_id; NULL when unassigned or unreadable under the
--                       caller's RLS). The modal's "See days" link opens the guard's Deviations page, which only admits an SA whose
--                       direct detachment_supervisors rows include THIS detachment (a guard who worked an SA's store but is homed
--                       elsewhere would be bounced), so the client needs it to decide between that link and the UIR history link.
--
-- Counts DISTINCT days: a guard on two stores the same day is one day (uir_count is per guard-day, so every row of
-- that day agrees). The result is ordered by guard_id (a unique key) so the server can page it past 1,000 rows.
--
-- SECURITY INVOKER: same RLS as uir_shortfall. Scope is the server-built store/detachment arrays (app-enforced:
-- guard_soundoffs/dtr RLS is role-wide for SA and above) -- unchanged by this migration, not a new exposure.
-- Grants: PUBLIC/anon revoked, authenticated + service_role granted (functions are born closed, h28).

create or replace function public.uir_shortfall_by_guard(
  p_store_ids      uuid[],
  p_detachment_ids uuid[],
  p_from           date,
  p_to             date,
  p_store_id       uuid default null
)
returns table (
  guard_id         uuid,
  zero_days        integer,
  one_days         integer,
  last_missed_date date,
  last_store_id    uuid,
  last_detachment_id uuid,
  home_detachment_id uuid
)
language sql
stable
security invoker
set search_path = public
as $fn$
  with agg as (
  select v.guard_id,
         (count(distinct v.report_date) filter (where v.uir_count = 0))::integer as zero_days,
         (count(distinct v.report_date) filter (where v.uir_count = 1))::integer as one_days,
         max(v.report_date) as last_missed_date,
         -- Both picks use the SAME order, so they come from the same (latest, then lowest store/detachment id) row.
         (array_agg(v.store_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_store_id,
         (array_agg(v.detachment_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_detachment_id
  from public.v_uir_shortfall_daily v
  where v.uir_count < 2
    and v.report_date between p_from and p_to
    and (v.store_id = any(p_store_ids) or v.detachment_id = any(p_detachment_ids))
    and (p_store_id is null or v.store_id = p_store_id)
  group by v.guard_id
  )
  select a.guard_id, a.zero_days, a.one_days, a.last_missed_date, a.last_store_id, a.last_detachment_id,
         e.detachment_id as home_detachment_id
  from agg a
  left join public.employees e on e.id = a.guard_id
  order by a.guard_id;
$fn$;

revoke all on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid) from public, anon;
grant execute on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid) to authenticated, service_role;
