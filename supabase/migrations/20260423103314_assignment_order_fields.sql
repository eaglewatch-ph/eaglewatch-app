-- Assignment Order-specific fields on guard_movement_reports.
-- These columns are null for all non-assignment_order rows.
alter table public.guard_movement_reports
  add column if not exists ao_report_time     time,
  add column if not exists ao_shift           text check (ao_shift in ('DS','NS')),
  add column if not exists ao_sounded_off     boolean not null default false,
  add column if not exists ao_sounded_off_at  timestamptz,
  add column if not exists ao_sic_id          uuid references public.employees(id),
  add column if not exists ao_control_no      text;

-- Control numbers are unique when present. NULL for non-AO rows is allowed.
create unique index if not exists guard_movement_reports_ao_control_no_uidx
  on public.guard_movement_reports (ao_control_no)
  where ao_control_no is not null;

-- Settings for the Assignment Order PDF footer / approver block.
insert into public.app_settings (key, value) values
  ('assignment_order_approver_id',    ''),
  ('assignment_order_soundoff_phone', ''),
  ('assignment_order_footer_text',    '')
on conflict (key) do nothing;
