-- 20260605_120000_document_register.sql
-- Workforce document expiry register: admin-configurable catalog + per-employee
-- records (file-backed) + dedicated snapshot audit. Mirrors manhour_documents
-- (bucket + storage RLS) and ias_records_audit (AFTER-trigger snapshot).

-- ============================================================ catalog
create table if not exists public.document_types (
  id                      uuid primary key default gen_random_uuid(),
  key                     text not null unique,
  label                   text not null,
  default_validity_months int,
  requires_expiry         boolean not null default true,
  is_required             boolean not null default false,
  applies_to              text not null default 'all'
                            check (applies_to in ('all','supervisor','armed')),
  reminder_days           int[] not null default '{60,30,7}'
                            check (array_length(reminder_days, 1) = 3),
  sort_order              int not null default 0,
  is_active               boolean not null default true,
  created_at              timestamptz not null default now(),
  created_by              uuid references auth.users(id),
  updated_at              timestamptz not null default now(),
  updated_by              uuid references auth.users(id)
);

alter table public.document_types enable row level security;
drop policy if exists document_types_read on public.document_types;
create policy document_types_read on public.document_types
  for select to authenticated using (true);
grant select on public.document_types to authenticated;
grant all    on public.document_types to service_role;

-- ============================================================ records
create table if not exists public.employee_document_records (
  id                  uuid primary key default gen_random_uuid(),
  employee_id         uuid not null references public.employees(id) on delete cascade,
  document_type_id    uuid not null references public.document_types(id) on delete restrict,
  document_number     text,
  issue_date          date,
  expiry_date         date,
  file_path           text,
  file_name           text,
  file_size           int,
  mime_type           text,
  remarks             text,
  reminded_thresholds int[] not null default '{}',
  created_at          timestamptz not null default now(),
  created_by          uuid references auth.users(id),
  updated_at          timestamptz not null default now(),
  updated_by          uuid references auth.users(id),
  unique (employee_id, document_type_id)
);

create index if not exists idx_edr_employee on public.employee_document_records (employee_id);
create index if not exists idx_edr_expiry   on public.employee_document_records (expiry_date)
  where expiry_date is not null;
create index if not exists idx_edr_type     on public.employee_document_records (document_type_id);

alter table public.employee_document_records enable row level security;
drop policy if exists edr_read on public.employee_document_records;
create policy edr_read on public.employee_document_records
  for select to authenticated using (true);
grant select, insert, update, delete on public.employee_document_records to authenticated;
grant all    on public.employee_document_records to service_role;

-- ============================================================ audit (snapshot)
create table if not exists public.employee_document_records_audit (
  id                 uuid        primary key default gen_random_uuid(),
  document_record_id uuid        not null,
  employee_id        uuid,
  op                 text        not null check (op in ('insert','update','delete')),
  changed_by         uuid,
  changed_at         timestamptz not null default now(),
  old_row            jsonb,
  new_row            jsonb,
  changed_fields     text[]
);
create index if not exists idx_edr_audit_record
  on public.employee_document_records_audit (document_record_id, changed_at desc);
create index if not exists idx_edr_audit_employee
  on public.employee_document_records_audit (employee_id, changed_at desc);

create or replace function public.snapshot_employee_document_record()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_old jsonb; v_new jsonb; v_keys text[]; v_diff text[]; v_key text;
begin
  if (TG_OP = 'INSERT') then
    v_new := to_jsonb(NEW);
    insert into public.employee_document_records_audit (document_record_id, employee_id, op, changed_by, new_row)
    values (NEW.id, NEW.employee_id, 'insert', auth.uid(), v_new);
    return NEW;
  elsif (TG_OP = 'UPDATE') then
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    v_keys := array(select jsonb_object_keys(v_new));
    v_diff := array[]::text[];
    foreach v_key in array v_keys loop
      -- exclude bookkeeping + reminder-stamp churn so the cron sweep never
      -- spams the audit and no-op saves are skipped.
      if (v_new -> v_key) is distinct from (v_old -> v_key)
         and v_key not in ('updated_at','updated_by','reminded_thresholds') then
        v_diff := array_append(v_diff, v_key);
      end if;
    end loop;
    if array_length(v_diff, 1) is null then return NEW; end if;
    insert into public.employee_document_records_audit
      (document_record_id, employee_id, op, changed_by, old_row, new_row, changed_fields)
    values (NEW.id, NEW.employee_id, 'update', auth.uid(), v_old, v_new, v_diff);
    return NEW;
  elsif (TG_OP = 'DELETE') then
    v_old := to_jsonb(OLD);
    insert into public.employee_document_records_audit (document_record_id, employee_id, op, changed_by, old_row)
    values (OLD.id, OLD.employee_id, 'delete', auth.uid(), v_old);
    return OLD;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_edr_audit on public.employee_document_records;
create trigger trg_edr_audit
  after insert or update or delete on public.employee_document_records
  for each row execute function public.snapshot_employee_document_record();

alter table public.employee_document_records_audit enable row level security;
drop policy if exists edr_audit_read on public.employee_document_records_audit;
create policy edr_audit_read on public.employee_document_records_audit
  for select to authenticated using (true);
grant select on public.employee_document_records_audit to authenticated;
grant all    on public.employee_document_records_audit to service_role;

-- ============================================================ storage bucket
insert into storage.buckets (id, name, public)
values ('employee-documents','employee-documents', false)
on conflict (id) do nothing;

drop policy if exists employee_documents_obj_select on storage.objects;
create policy employee_documents_obj_select on storage.objects for select to authenticated
  using (bucket_id = 'employee-documents' and exists (
    select 1 from public.profiles p where p.id = (select auth.uid())
      and p.roles && array['admin','supervisor']::text[]));
drop policy if exists employee_documents_obj_insert on storage.objects;
create policy employee_documents_obj_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'employee-documents' and exists (
    select 1 from public.profiles p where p.id = (select auth.uid())
      and p.roles && array['admin']::text[]));
drop policy if exists employee_documents_obj_delete on storage.objects;
create policy employee_documents_obj_delete on storage.objects for delete to authenticated
  using (bucket_id = 'employee-documents' and exists (
    select 1 from public.profiles p where p.id = (select auth.uid())
      and p.roles && array['admin']::text[]));

-- ============================================================ seed catalog
insert into public.document_types (key, label, default_validity_months, requires_expiry, is_required, applies_to, sort_order)
values
  ('security_license','Security License (LESC)', null, true, true,  'all',        10),
  ('nbi_clearance',   'NBI Clearance',           12,   true, true,  'all',        20),
  ('police_clearance','Police Clearance',         6,   true, true,  'all',        30),
  ('drug_test',       'Drug Test',                6,   true, true,  'all',        40),
  ('neuro_psych',     'Neuro-Psychiatric Test',  12,   true, true,  'all',        50),
  ('medical_cert',    'Medical Certificate',     12,   true, true,  'all',        60),
  ('firearms_license','Firearms License',        null, true, false, 'armed',      70),
  ('training_sbr',    'Training / SBR Cert',     null, false,false, 'all',        80)
on conflict (key) do nothing;
