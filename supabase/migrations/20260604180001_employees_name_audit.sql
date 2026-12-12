-- Audit log for employee NAME changes (first/middle/last/suffix/full_name).
-- Mirrors employees_status_audit. Motivation: names are identity + appear on
-- official documents (AOs, IAS, promotion orders); a April-2026 import silently
-- mangled hundreds of names (glued initials, "V." mis-suffix) with no trace of
-- when/where. Every name-part UPDATE now records actor + old/new + timestamp.
--
-- Fires AFTER the full_name-sync trigger (employees_sync_full_name, a BEFORE
-- trigger), so the logged full_name is the final stored value.

create table if not exists public.employees_name_audit (
  id            bigserial primary key,
  employee_id   uuid not null references public.employees(id) on delete cascade,
  old_first_name  text, new_first_name  text,
  old_middle_name text, new_middle_name text,
  old_last_name   text, new_last_name   text,
  old_suffix      text, new_suffix      text,
  old_full_name   text, new_full_name   text,
  changed_by    uuid,
  changed_at    timestamptz not null default now()
);

create index if not exists employees_name_audit_emp_idx
  on public.employees_name_audit (employee_id, changed_at desc);

create or replace function public.log_employee_name_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if NEW.first_name  is distinct from OLD.first_name
     or NEW.middle_name is distinct from OLD.middle_name
     or NEW.last_name   is distinct from OLD.last_name
     or NEW.suffix      is distinct from OLD.suffix
     or NEW.full_name   is distinct from OLD.full_name then
    insert into public.employees_name_audit (
      employee_id,
      old_first_name,  new_first_name,
      old_middle_name, new_middle_name,
      old_last_name,   new_last_name,
      old_suffix,      new_suffix,
      old_full_name,   new_full_name,
      changed_by
    ) values (
      NEW.id,
      OLD.first_name,  NEW.first_name,
      OLD.middle_name, NEW.middle_name,
      OLD.last_name,   NEW.last_name,
      OLD.suffix,      NEW.suffix,
      OLD.full_name,   NEW.full_name,
      auth.uid()
    );
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_employees_name_audit on public.employees;
create trigger trg_employees_name_audit
  after update of first_name, middle_name, last_name, suffix, full_name on public.employees
  for each row execute function public.log_employee_name_change();

alter table public.employees_name_audit enable row level security;

drop policy if exists "employees_name_audit: admin select" on public.employees_name_audit;
create policy "employees_name_audit: admin select"
  on public.employees_name_audit for select to authenticated
  using ((select roles from public.profiles where id = auth.uid()) @> array['admin']::text[]);

-- New-table grants (Supabase no longer auto-exposes new public tables to PostgREST).
grant select, insert, update, delete on public.employees_name_audit to authenticated;
grant all on public.employees_name_audit to service_role;
grant usage, select on sequence public.employees_name_audit_id_seq to authenticated, service_role;

comment on table public.employees_name_audit is
  'Append-only audit of employee name-part changes (mirrors employees_status_audit). Written by trg_employees_name_audit.';
