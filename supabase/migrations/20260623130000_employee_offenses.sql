-- Employee Offenses & Warnings — single table holding both record types
-- (kind = 'offense' | 'warning'), modelled on the owner's old system.
-- Admin/HR maintains (CRUD on the employee profile); supervisors are
-- view-only on the roster. Historical import is deferred.
--
-- Read RLS mirrors awol_cases / disciplinary_records (admin/supervisor/
-- accounting via is_active_user()); write is admin-only at the DB layer,
-- with the finer human-resources-section gate enforced in the server action
-- (requireSectionEdit('human-resources')).

create table public.employee_offenses (
  id                  uuid primary key default gen_random_uuid(),
  employee_id         uuid not null references public.employees(id) on delete cascade,
  kind                text not null check (kind in ('offense','warning')),
  date_reported       date,                 -- "Date Reported"
  deviation           text not null,        -- offense/warning name, e.g. "AWOL"
  detachment_id       uuid references public.detachments(id),  -- linked when matched
  detachment_name     text,                 -- snapshot for unmatched/old sites
  date_served         date,                 -- offenses only; null for warnings
  is_past_employment  boolean not null default false,
  remarks             text,
  source              text,                 -- provenance: 'profiling_import_<date>' for bulk-imported rows; null for manual HR entries (lets a future richer import replace its own rows without clobbering manual edits)
  created_at          timestamptz not null default now(),
  created_by          uuid references auth.users(id),
  updated_at          timestamptz,
  updated_by          uuid references auth.users(id)
);

create index employee_offenses_employee_idx   on public.employee_offenses (employee_id);
create index employee_offenses_emp_kind_idx    on public.employee_offenses (employee_id, kind);
create index employee_offenses_detachment_idx  on public.employee_offenses (detachment_id);
create index employee_offenses_source_idx       on public.employee_offenses (source) where source is not null;

alter table public.employee_offenses enable row level security;

-- Read: admin / supervisor / accounting (mirrors awol_cases read)
create policy employee_offenses_read on public.employee_offenses
  for select using (
    public.is_active_user() and (
      (select roles from public.profiles where id = (select auth.uid()))
        && array['admin','supervisor','accounting']
    )
  );

-- Write: admin only (HR maintains; finer HR-classification gate enforced in the
-- server action via requireSectionEdit). Supervisors are view-only.
create policy employee_offenses_write on public.employee_offenses
  for all using (
    public.is_active_user() and (
      (select roles from public.profiles where id = (select auth.uid()))
        && array['admin']
    )
  ) with check (
    public.is_active_user() and (
      (select roles from public.profiles where id = (select auth.uid()))
        && array['admin']
    )
  );

grant select, insert, update, delete on public.employee_offenses to authenticated;
grant all on public.employee_offenses to service_role;
