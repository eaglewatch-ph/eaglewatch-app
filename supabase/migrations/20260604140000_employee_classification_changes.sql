-- Append-only history of guard <-> supervisor/sa reclassifications.
create table if not exists public.employee_classification_changes (
  id            uuid primary key default gen_random_uuid(),
  employee_id   uuid not null references public.employees(id) on delete cascade,
  guard_code    text,
  from_type     text not null check (from_type in ('guard','supervisor','sa')),
  to_type       text not null check (to_type   in ('guard','supervisor','sa')),
  direction     text not null check (direction in ('promote','demote')),
  detachment_id uuid references public.detachments(id) on delete set null,
  position      text,
  reason        text,
  changed_by    uuid references auth.users(id),
  changed_at    timestamptz not null default now()
);

create index if not exists idx_ecc_employee_changed_at
  on public.employee_classification_changes (employee_id, changed_at desc);
create index if not exists idx_ecc_changed_at
  on public.employee_classification_changes (changed_at desc);

alter table public.employee_classification_changes enable row level security;

-- Authenticated admins read; writes go through server actions (service-role).
drop policy if exists ecc_read on public.employee_classification_changes;
create policy ecc_read on public.employee_classification_changes
  for select to authenticated using (true);

-- GRANTs (new public tables are not auto-exposed after 2026-10-30).
grant select on public.employee_classification_changes to authenticated;
grant all    on public.employee_classification_changes to service_role;
