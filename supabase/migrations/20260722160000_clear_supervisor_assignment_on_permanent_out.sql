-- When an employee transitions INTO a permanently-out status (deceased /
-- dismissed / resigned / backout / awol_permanent), drop any
-- `detachment_supervisors` assignment rows still pointing at them.
--
-- Why: the Promotion Order sheet and other consumers read every
-- `detachment_supervisors` row for a detachment. A dead / terminated commander
-- whose assignment row was never cleared silently reappears on an official,
-- signed order (this happened with [name removed], at Celadon Residences,
-- 2026-07-22). The detachment supervisors UI *hides* permanent-out rows via
-- isPermanentOutStatus, so an admin can't even remove them by hand — the row
-- gets stuck. Employee status can flip to a permanent-out value through many
-- paths (guard movements, the profile edit form, the AWOL sweep, direct SQL),
-- so the only catch-all fix is a DB trigger on `employees` itself.
--
-- The permanent-out set mirrors EMPLOYEE_INACTIVE_STATUSES in
-- lib/employee-statuses.ts. Deleting from detachment_supervisors also
-- propagates to sa_store_assignments via the existing auto-sync trigger
-- (20260513004000), so a permanent-out SA loses their store assignment too.

create or replace function public.clear_supervisor_assignment_on_permanent_out()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.detachment_supervisors
  where employee_id = new.id;
  return new;
end;
$$;

drop trigger if exists trg_clear_supervisor_assignment_on_permanent_out on public.employees;

create trigger trg_clear_supervisor_assignment_on_permanent_out
  after update of status on public.employees
  for each row
  when (
    new.status is distinct from old.status
    and new.status in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
  )
  execute function public.clear_supervisor_assignment_on_permanent_out();
