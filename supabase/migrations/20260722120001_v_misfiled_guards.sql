-- Misfiled guards: active guards whose sound-offs consistently land on a store
-- OTHER than their home assignment (employees.detachment_id). They keep filing
-- at the store they actually cover, so their duty is invisible to whoever
-- monitors that store's home roster until an admin reassigns them. 109 guards
-- were in this state as of 2026-07 (reported via one guard: 85 recent sound-offs
-- at the store actually covered vs 6 at the home store).
--
-- Definition of "misfiled": over the trailing 45 days the guard's DOMINANT
-- (most-frequent) sound-off detachment differs from their home assignment, with
-- at least 5 sound-offs there, and that actual worksite is still active (so the
-- one-click reassign target is valid).
--
-- security_invoker so the underlying-table RLS applies (admins see all; a
-- non-admin hitting the view directly sees only their own rows — harmless).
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
  (dm.last_at at time zone 'Asia/Manila')::date as last_filed
from dominant dm
join public.employees e            on e.id = dm.guard_id
left join public.detachments home  on home.id = e.detachment_id
join public.detachments act        on act.id = dm.actual_detachment_id
where e.employee_type = 'guard'
  and e.status in ('on_duty', 'borrowed')
  and dm.actual_detachment_id is distinct from e.detachment_id
  and dm.recent_soundoffs >= 5
  and act.status <> 'terminated';

grant select on public.v_misfiled_guards to authenticated;
