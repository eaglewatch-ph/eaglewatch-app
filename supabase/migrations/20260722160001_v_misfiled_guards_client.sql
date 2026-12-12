-- Add client linkage to v_misfiled_guards so the drill-down table can tag each
-- reassignment as a same-client vs a cross-client move (home & actual store
-- belong to one client, or the guard drifted to a different client's site).
-- Recreates the view adding home/actual client id + name; the misfiled
-- definition is otherwise unchanged from 20260722120000_v_misfiled_guards.sql.
create or replace view public.v_misfiled_guards
with (security_invoker = true) as
with recent as (
  select gs.guard_id, gs.detachment_id,
         count(*) as c,
         max(gs.submitted_at) as last_at
  from public.guard_soundoffs gs
  where gs.deleted_at is null
    and gs.detachment_id is not null
    and gs.submitted_at > now() - interval '45 days'
  group by gs.guard_id, gs.detachment_id
),
dominant as (
  select distinct on (guard_id)
         guard_id,
         detachment_id as actual_detachment_id,
         c as recent_soundoffs,
         last_at
  from recent
  order by guard_id, c desc, last_at desc
)
select
  e.id,
  e.full_name,
  e.guard_code,
  e.status,
  e.detachment_id                              as home_detachment_id,
  home.name                                    as home_name,
  dm.actual_detachment_id,
  act.name                                     as actual_name,
  dm.recent_soundoffs,
  (dm.last_at at time zone 'Asia/Manila')::date as last_filed,
  -- appended (CREATE OR REPLACE VIEW only allows adding columns at the end)
  home.client_id                               as home_client_id,
  hc.name                                      as home_client_name,
  act.client_id                                as actual_client_id,
  ac.name                                      as actual_client_name
from dominant dm
join public.employees e            on e.id = dm.guard_id
left join public.detachments home  on home.id = e.detachment_id
left join public.clients hc        on hc.id = home.client_id
join public.detachments act        on act.id = dm.actual_detachment_id
left join public.clients ac        on ac.id = act.client_id
where e.employee_type = 'guard'
  and e.status in ('on_duty', 'borrowed')
  and dm.actual_detachment_id is distinct from e.detachment_id
  and dm.recent_soundoffs >= 5
  and act.status <> 'terminated';

grant select on public.v_misfiled_guards to authenticated;
