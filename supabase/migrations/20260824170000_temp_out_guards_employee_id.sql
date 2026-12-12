-- temp_out_guards has always stored a typed guard_name/guard_phone with no
-- link to the employees table — the same disease branch_guard_slots had.
-- Additive, nullable; existing table GRANTs cover the new column.
alter table public.temp_out_guards
  add column if not exists employee_id uuid references public.employees(id);

create index if not exists idx_temp_out_guards_employee_id
  on public.temp_out_guards (employee_id);
