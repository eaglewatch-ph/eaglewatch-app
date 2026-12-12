-- supabase/migrations/20261219100000_soundoff_insert_scope_deviation_ias_source.sql
-- PR B, migration A (plan docs: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Tasks 2-4 + Revision 3 #1). Idempotent; every statement is
-- re-runnable.
--
--   Part 1 (item 31)  guard_soundoffs INSERT scope. The old policy "guard_soundoffs: guard insert" only said `is_active_user() and submitted_by =
--                     auth.uid()`, so any signed-in user could file a sound-off for ANY guard at ANY site. New rule (WITH CHECK runs after the BEFORE
--                     derive trigger, so `filed_on_behalf` is the DERIVED marker, never the one sent):
--                       - own report: not filed_on_behalf and the caller owns guard_id (caller_owns_employee: user_id or linked_user_ids), or
--                       - staff filing: filed_on_behalf and detachment_id inside viewer_scope_detachment_ids(), or
--                       - the admin tier.
--                     caller_owns_employee is SECURITY DEFINER so a guard's own report never depends on the employees read policy.
--                     Rev 3 #1: the derive trigger function also refuses a non-staff, non-admin caller RE-POINTING guard_id on an UPDATE to an employee it
--                     does not own (42501, 'soundoff_guard_change_refused'); the trigger already fires on UPDATE OF guard_id, submitted_by,
--                     filed_on_behalf. Not a policy rule: WITH CHECK cannot see OLD, and an own-row check on every UPDATE would freeze the 12 legacy
--                     rows that are not their submitter's own.
--   Part 2 (item 31)  guard_soundoffs_period_backstop(): BEFORE INSERT refuses a staff-filed Start / Day-off whose PHT date falls in a closed payroll
--                     period of the detachment's batch (soundoff_period_closed, P0001). End legs stay app-checked; admin tier and service role exempt.
--   Part 3 (item 32)  ias_records.source_type 'deviation_action' + partial unique index on source_id (one IAS per deviation).
--
-- Service-role writers (createAdminClient) and migrations are untouched: the trigger rule needs a real auth.uid() and the policy applies to sessions.
--
-- ROLLBACK (app revert first; then, in this order):
--   drop policy if exists "guard_soundoffs: guard insert" on public.guard_soundoffs;
--   create policy "guard_soundoffs: guard insert" on public.guard_soundoffs
--     for insert to authenticated with check ((select is_active_user()) and submitted_by = (select auth.uid()));   -- the pre-B text
--   -- restore guard_soundoffs_derive_filed_on_behalf() from section 4 of 20261207100001_own_site_write_scope.sql (the body without the UPDATE rule)
--   drop trigger if exists guard_soundoffs_period_backstop_trg on public.guard_soundoffs;
--   drop function if exists public.guard_soundoffs_period_backstop();
--   drop index if exists public.ias_records_deviation_action_source_uniq;
--   alter table public.ias_records drop constraint ias_records_source_type_check;      -- then re-add it WITHOUT 'deviation_action' (the 8 earlier values)
--   drop function if exists public.caller_owns_employee(uuid);                                                   -- after the policy above no longer names it

set local lock_timeout = '5s';

-- 1. caller_owns_employee(p_employee): TRUE when the caller's login is the employee's user_id or one of its linked aliases. DEFINER so the check never
--    depends on the caller's employees RLS; reads nothing else and returns only a boolean.
create or replace function public.caller_owns_employee(p_employee uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.employees e
     where e.id = p_employee
       and ((select auth.uid()) = e.user_id or (select auth.uid()) = any (e.linked_user_ids))
  )
$fn$;
revoke execute on function public.caller_owns_employee(uuid) from public, anon;
grant execute on function public.caller_owns_employee(uuid) to authenticated, service_role;

-- 2. The INSERT policy (name kept).
drop policy if exists "guard_soundoffs: guard insert" on public.guard_soundoffs;
create policy "guard_soundoffs: guard insert" on public.guard_soundoffs
  as permissive for insert to authenticated
  with check (
    (select public.is_active_user())
    and submitted_by = (select auth.uid())
    and (
      (select public.is_admin_tier())
      or (not filed_on_behalf and (select public.caller_owns_employee(guard_id)))
      or (filed_on_behalf and detachment_id is not null
          and detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[]))
    )
  );

-- 3. Derive trigger function: the body of 20261207100001 plus the UPDATE re-point rule (Rev 3 #1), placed AFTER the marker is derived, so a staff
--    re-point is still judged by the staff UPDATE arm of the policy. Everything else is unchanged (DEFINER, pinned search_path, no session EXECUTE).
create or replace function public.guard_soundoffs_derive_filed_on_behalf()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_uid   uuid := auth.uid();
  v_staff boolean;
  v_own   boolean;
begin
  if v_uid is null or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.guard_id is not distinct from old.guard_id and new.submitted_by is not distinct from old.submitted_by then
    return new;
  end if;

  select exists (select 1 from public.profiles p
                  where p.id = v_uid and p.status = 'active'
                    and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[])
    into v_staff;
  select exists (select 1 from public.employees e
                  where e.id = new.guard_id
                    and (e.user_id = v_uid or v_uid = any (e.linked_user_ids)))
    into v_own;
  new.filed_on_behalf := v_staff and not v_own;

  -- Rev 3 #1: a plain guard may not re-point its report to a guard it does not own (v_own is the caller_owns_employee predicate on the NEW guard).
  if tg_op = 'UPDATE' and new.guard_id is distinct from old.guard_id and not new.filed_on_behalf and not v_own then
    raise exception using errcode = '42501', message = 'soundoff_guard_change_refused';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_derive_filed_on_behalf() from public, anon, authenticated;

-- The trigger already covers UPDATE OF guard_id (live definition: BEFORE INSERT OR UPDATE OF guard_id, submitted_by, filed_on_behalf); re-created
-- under the same name so a replay from any state ends identical.
drop trigger if exists guard_soundoffs_derive_filed_on_behalf_trg on public.guard_soundoffs;
create trigger guard_soundoffs_derive_filed_on_behalf_trg
  before insert or update of guard_id, submitted_by, filed_on_behalf on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_derive_filed_on_behalf();

-- 4. Part 2: DB backstop for the payroll period lock (invariant 8) on STAFF-FILED Start / Day-off. Same rule as lib/dtr-scope.ts periodLockState: the
--    row's PHT date against a closed payroll_periods row of detachments.batch_id; a NULL batch or no period is open. The app still judges anchored
--    cells and neighbours (End legs stay app-checked), so the DB check is a strict subset of the app's. Skipped for the service role / no auth.uid(),
--    the admin tier and anything that is not a derived staff filing (own reports). A NULL detachment is left to the INSERT policy (42501).
--    Trigger name sorts AFTER guard_soundoffs_derive_filed_on_behalf_trg, so NEW.filed_on_behalf is already the derived marker (pgTAP asserts it).
create or replace function public.guard_soundoffs_period_backstop()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_work_date date;
begin
  if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if not new.filed_on_behalf or new.type not in ('start', 'day_off') or new.detachment_id is null then
    return new;
  end if;
  if (select public.is_admin_tier()) then
    return new;
  end if;
  v_work_date := (new.submitted_at at time zone 'Asia/Manila')::date;
  if exists (select 1
               from public.detachments d
               join public.payroll_periods p on p.batch_id = d.batch_id
              where d.id = new.detachment_id
                and p.status = 'closed'
                and v_work_date between p.start_date and p.end_date) then
    raise exception 'soundoff_period_closed';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_period_backstop() from public, anon, authenticated;

drop trigger if exists guard_soundoffs_period_backstop_trg on public.guard_soundoffs;
create trigger guard_soundoffs_period_backstop_trg
  before insert on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_period_backstop();

-- 5. Part 3 (item 32): a deviation filed as an IAS carries source_type 'deviation_action' + source_id = the deviation_actions id, so the IAS flow can
--    find an existing case instead of minting a second one. The allowed list is the LIVE one (20260902120000, 8 values incl. post_inspection_finding)
--    plus the new value; NULL stays allowed. One live row per deviation: partial unique index (the same shape as the other *_source_uniq indexes).
alter table public.ias_records drop constraint if exists ias_records_source_type_check;
alter table public.ias_records add constraint ias_records_source_type_check
  check (source_type is null or source_type in (
    'biometric_violation', 'extension_review', 'unmanned_post', 'standalone', 'single_post_recon',
    'arrival_soundoff_chronic', 'awol_case', 'post_inspection_finding', 'deviation_action'));
create unique index if not exists ias_records_deviation_action_source_uniq
  on public.ias_records (source_id) where source_type = 'deviation_action';
