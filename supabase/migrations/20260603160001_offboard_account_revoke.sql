-- Revoke app access when a guard is offboarded.
--
-- Gap: access is gated solely by profiles.status='active' (middleware). When
-- a guard's employees.status becomes terminal (dismissed/backout/resigned/
-- awol_permanent/deceased) nothing touched their linked profile, so an
-- offboarded ex-employee kept full app access. (8 such accounts existed at
-- migration time.)
--
-- Fix: an AFTER UPDATE OF status trigger flips every LINKED profile
-- (employees.user_id + any uuid in linked_user_ids) to 'inactive' the moment
-- the employee enters a terminal status. A trigger (not app code) so it holds
-- across every write path — submitMovement, cron materialization, xls
-- reseed, manual SQL. The set mirrors lib/employee-statuses.ts
-- EMPLOYEE_INACTIVE_STATUSES (includes 'deceased' — a deceased person's
-- account must not be usable; 0 such accounts active today).
--
-- FORWARD-ONLY: reinstatement does NOT auto-reactivate the account (fail
-- safe toward no-access). Bringing an offboarded guard back is a deliberate
-- admin action via the Manage Users link flow — which now also refuses to
-- link an account to a terminal-status employee (see actions.ts), so the two
-- halves can't fight each other.

create or replace function public.revoke_account_on_employee_offboard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.profiles
     set status = 'inactive'
   where status = 'active'
     and (id = new.user_id or id = any(coalesce(new.linked_user_ids, '{}'::uuid[])));
  return new;
end;
$$;

-- Trigger functions don't need EXECUTE granted to fire (the trigger runs with
-- the table owner's rights). Revoke it so the function isn't also exposed as a
-- callable PostgREST RPC (/rest/v1/rpc/...) to anon/authenticated — clears the
-- 0028/0029 security-advisor lints. (Calling it outside trigger context errors
-- anyway, but don't expose it.)
revoke all on function public.revoke_account_on_employee_offboard() from public, anon, authenticated;

drop trigger if exists trg_revoke_account_on_offboard on public.employees;
create trigger trg_revoke_account_on_offboard
  after update of status on public.employees
  for each row
  when (
    old.status is distinct from new.status
    and new.status in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
  )
  execute function public.revoke_account_on_employee_offboard();

-- One-time backfill: existing offboarded employees whose linked account is
-- still active (the 8 ex-employees who can currently log in).
update public.profiles p
   set status = 'inactive'
  from public.employees e
 where p.status = 'active'
   and e.status in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
   and (p.id = e.user_id or p.id = any(coalesce(e.linked_user_ids, '{}'::uuid[])));
