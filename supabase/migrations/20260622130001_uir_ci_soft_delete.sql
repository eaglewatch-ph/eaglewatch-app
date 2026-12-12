-- Soft-delete → Trash for UIRs (guard_uirs) and Critical Incidents
-- (sa_critical_incidents). deleted_at NULL = live; non-null = in Trash.
-- deleted_by = the super-admin who deleted it. Restore clears both.
-- Permanent Purge hard-deletes the row (handled in app code).

-- guard_uirs --------------------------------------------------------------
alter table public.guard_uirs
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles(id);

comment on column public.guard_uirs.deleted_at is
  'Soft-delete timestamp. NULL = live. Non-null = in super-admin Trash (hidden from all normal reads).';
comment on column public.guard_uirs.deleted_by is
  'Super-admin who soft-deleted this UIR. Cleared on restore.';

create index if not exists guard_uirs_not_deleted_idx
  on public.guard_uirs (review_status, incident_date desc)
  where deleted_at is null;

create index if not exists guard_uirs_trash_idx
  on public.guard_uirs (deleted_at desc)
  where deleted_at is not null;

-- sa_critical_incidents ---------------------------------------------------
alter table public.sa_critical_incidents
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles(id);

comment on column public.sa_critical_incidents.deleted_at is
  'Soft-delete timestamp. NULL = live. Non-null = in super-admin Trash (hidden from all normal reads).';
comment on column public.sa_critical_incidents.deleted_by is
  'Super-admin who soft-deleted this incident. Cleared on restore.';

create index if not exists sa_critical_incidents_not_deleted_idx
  on public.sa_critical_incidents (is_resolved, incident_date desc)
  where deleted_at is null;

create index if not exists sa_critical_incidents_trash_idx
  on public.sa_critical_incidents (deleted_at desc)
  where deleted_at is not null;

-- Views that read guard_uirs must exclude soft-deleted rows ----------------
create or replace view public.v_uir_shortfall_daily as
with starts as (
  select
    gs.guard_id,
    gs.store_id,
    gs.detachment_id,
    gs.shift,
    (gs.submitted_at at time zone 'Asia/Manila')::date as report_date
  from public.guard_soundoffs gs
  where gs.type = 'start'
),
uir_counts as (
  select
    u.guard_id,
    (u.incident_date at time zone 'Asia/Manila')::date as report_date,
    count(*)::int as uir_count
  from public.guard_uirs u
  where u.deleted_at is null
  group by u.guard_id, (u.incident_date at time zone 'Asia/Manila')::date
)
select distinct
  s.guard_id,
  e.full_name,
  e.guard_code,
  s.detachment_id,
  d.name as detachment_name,
  s.store_id,
  st.name as store_name,
  s.report_date,
  coalesce(uc.uir_count, 0) as uir_count,
  s.shift
from starts s
left join uir_counts uc
  on uc.guard_id = s.guard_id and uc.report_date = s.report_date
left join public.employees   e  on e.id  = s.guard_id
left join public.detachments d  on d.id  = s.detachment_id
left join public.stores      st on st.id = s.store_id;

grant select on public.v_uir_shortfall_daily to authenticated;

create or replace view public.v_uir_deviations as
select
  s.guard_id,
  s.detachment_id,
  s.store_id,
  s.report_date     as deviation_date,
  'lacking'::text   as kind,
  null::uuid        as uir_id,
  s.uir_count,
  null::timestamptz as deviation_at,
  s.shift
from public.v_uir_shortfall_daily s
where s.uir_count < 2

union all

select
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date at time zone 'Asia/Manila')::date,
  'for_revision',
  u.id,
  null::int,
  u.incident_date,
  null::text
from public.guard_uirs u
where u.review_status = 'for_revision' and u.deleted_at is null

union all

select
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date at time zone 'Asia/Manila')::date,
  'rejected',
  u.id,
  null::int,
  u.incident_date,
  null::text
from public.guard_uirs u
where u.review_status = 'rejected' and u.deleted_at is null;

grant select on public.v_uir_deviations to authenticated;
