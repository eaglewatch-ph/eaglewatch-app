-- 20270118100100_guard_phone_reads_client_scope.sql
-- EW #2448: limit guard phone numbers to an SA's own client (plan: ~/claude-notes/plans/2026-12-04-ew-2448-guard-phone-scope-plan.md, Rev 4).
-- Narrows the F1 display readers (20261219100400_guard_phone_gated_reads.sql). No table, column or privilege on a table changes. The old app works
-- against the new database (a caller outside the scope simply gets rows without phones); the NEW app on the OLD database shows no guard-picker numbers
-- (guard_picker_phones is missing) until this migration is applied, so apply it right after the merge (it auto-applies).
--
-- WHY. can_read_guard_phones() let ANY active user whose profile role is sa or supervisor read the phone of every guard in the company, directly
-- through PostgREST too. Every real SA profile also carries the `supervisor` role (owner decision 2026-10-19), so scoping only an "SA arm" would have
-- changed nothing: the company-wide supervisor arm had to go as well.
--
-- WHAT
--   1. can_read_guard_phones()                    now the COMPANY-WIDE gate only: service role, or an active admin-tier caller.
--   2. guard_phone_readable_detachment_ids(bool)  NEW DEFINER helper: the detachments whose phones the caller may read.
--        SA arm         = can_write_guard_slot_phones(det): the SA of that client (incl. linked accounts) or the head SA of that client. For the
--                         temp-out reader (p_profile_only = true) the caller must also hold the profile role sa, so a guard-role slot writer
--                         (fails the display gate by design) does not gain temp-out phones.
--        supervisor arm = owner decision A (2026-12-04): the caller's OWN detachment_supervisors rows (user_id or linked_user_ids), ANY position,
--                         active profile with the role `supervisor`. The login resolves to ONE employee by the portal's pick rule
--                         (primary user_id, else the lone linked_user_ids match, two alias matches and no primary = none). Per assignment: an sa+supervisor who is SA of client X and a commander at one
--                         detachment of client Y reads that detachment of Y and not its siblings.
--      Admin tier and the service role never evaluate it (can_read_guard_phones() short-circuits first).
--   3. branch_guard_slot_phones / temp_out_guard_phones / guard_slot_history_phones re-created: signature, columns, ORDER BY, 1000-id cap, comments
--      and grants unchanged; only the predicate changes to `can_read() OR detachment_id = any (helper)`. Out-of-scope callers get ZERO rows
--      (no error, no oracle). A temp-out row without a detachment is readable by the admin tier and the service role only.
--   4. guard_picker_phones(p_employee_id)         NEW DEFINER reader for the guard picker (owner decision E): (employee_id, contact_number) of the CURRENT
--        guards (the picker's own predicate: employee_type guard, status not terminal, a NULL status is not current) whose detachment's client the
--        caller may edit RIGHT NOW. The entitlement is computed in the same statement that reads the number (admin tier / service role: every
--        current guard; an SA: an active profile with the role sa, and the clients of the ONE employee the login resolves to (as loadSaAccess
--        does: exactly one employee_type 'sa' employee matched across user_id OR linked_user_ids; otherwise none): its Security Assistant assignments and, for an
--        sa employee in a current status, its head clients; a guard with no detachment shows no number to an SA), so an assignment revoked a
--        moment ago or a guard transferred to another client yields no row: no application-supplied client list, no service-role read.
--   5. guard_slot_locked_phones / can_write_guard_slot_phones are NOT re-created: the narrower can_read flows into the mutation reader, so a
--      supervisor-only caller or an SA of another client now gets 42501 on a direct call (they could never write the slot).
--
-- OWNER DECISIONS (2026-12-04): A supervisors read their own detachments' phones only (any position). E the guard picker shows an SA the numbers
-- of their own client's guards only (app side). F residual accepted: an SA can still learn ONE guard's number per pick by assigning that guard to a
-- slot of their own client (rate limit slot_guard_pick 120/h; every pick writes a guard_slot_history row). Also: guards with no detachment show no
-- number to any SA, so the typed-phone "link this guard" hint cannot match them for SAs.
--
-- ROLLBACK (deliberately reopens company-wide RPC reads for sa/supervisor profiles): re-run sections 1 and 3 of 20261219100400 verbatim, then
--   drop function if exists public.guard_phone_readable_detachment_ids(boolean);
--   drop function if exists public.guard_picker_phones(uuid);
--   notify pgrst, 'reload schema';
-- APP FIRST: roll the app back (or accept the effect) BEFORE dropping guard_picker_phones: the picker's number read then fails and the picker
-- shows no number to anyone, admins included. The restored display readers (slots, history, temp-out) return company-wide numbers to active
-- sa/supervisor profiles again, so the rollback widens what those profiles can read; it is not a degrade to rows without phones.

set local lock_timeout = '5s';

-- ── 1. can_read_guard_phones: the company-wide gate ────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.can_read_guard_phones()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(auth.role() = 'service_role' or current_setting('role', true) = 'service_role', false)
      or (
        coalesce((select public.is_active_user()), false)
        and coalesce((select public.is_admin_tier()), false)
      )
$fn$;
revoke execute on function public.can_read_guard_phones() from public, anon;
grant execute on function public.can_read_guard_phones() to authenticated, service_role;
comment on function public.can_read_guard_phones() is
  'Guard-phone company-wide gate (#2448): service role or an active admin-tier caller. SA / supervisor reads are per detachment (guard_phone_readable_detachment_ids). Not a write predicate; see can_write_guard_slot_phones.';

-- ── 2. guard_phone_readable_detachment_ids: the per-detachment scope ─────────────────────────────────────────────────────────────────────
-- The SA rule is can_write_guard_slot_phones(det), which depends on the detachment ONLY through its client: it is evaluated once per client (on one
-- detachment of that client), not once per detachment (600 x ~0.17 ms was ~100 ms per read). A detachment without a client keeps the per-row call.
-- The supervisor arm is one uncorrelated set (initplans), not a per-detachment EXISTS.
create or replace function public.guard_phone_readable_detachment_ids(p_profile_only boolean)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(array_agg(d.id), '{}'::uuid[])
    from public.detachments d
   where (
           (
             d.client_id in (select x.client_id
                               from (select distinct on (dd.client_id) dd.id, dd.client_id
                                       from public.detachments dd
                                      where dd.client_id is not null
                                      order by dd.client_id, dd.id) x
                              where public.can_write_guard_slot_phones(x.id))
             or (d.client_id is null and public.can_write_guard_slot_phones(d.id))
           )
           and (
             not coalesce(p_profile_only, false)
             or exists (select 1 from public.profiles p
                         where p.id = (select auth.uid())
                           and p.status = 'active'
                           and 'sa' = any (coalesce(p.roles, '{}'::text[])))
           )
         )
      or (
           -- ONE employee for the login, by the supervisor portal's rule (pickPrimaryOrLoneAlias; beyond12__caller_employee_id for ties): the employee
           -- whose user_id is the login (legacy duplicate primaries: the lowest id), else the lone employee listing it in linked_user_ids;
           -- two alias matches and no primary resolve to NONE (never both sets).
           d.id in (select ds.detachment_id
                      from public.detachment_supervisors ds
                     where ds.employee_id in (
                             (select e.id from public.employees e where e.user_id = (select auth.uid()) order by e.id limit 1)
                             union all
                             select e.id from public.employees e
                              where (select auth.uid()) = any (e.linked_user_ids)
                                and e.user_id is distinct from (select auth.uid())
                                and not exists (select 1 from public.employees p where p.user_id = (select auth.uid()))
                                and (select count(*) from public.employees a
                                      where (select auth.uid()) = any (a.linked_user_ids)
                                        and a.user_id is distinct from (select auth.uid())) = 1))
           and coalesce((select public.is_active_user()), false)
           and exists (select 1 from public.profiles p
                        where p.id = (select auth.uid())
                          and p.status = 'active'
                          and 'supervisor' = any (coalesce(p.roles, '{}'::text[])))
         )
$fn$;
revoke execute on function public.guard_phone_readable_detachment_ids(boolean) from public, anon, authenticated;
grant execute on function public.guard_phone_readable_detachment_ids(boolean) to service_role;
comment on function public.guard_phone_readable_detachment_ids(boolean) is
  'Detachment ids whose guard phones the caller may read (#2448): SA of the client (can_write_guard_slot_phones; with p_profile_only also the profile role sa) or own detachment_supervisors row with the profile role supervisor. Called only by the DEFINER readers.';

-- ── 3. the display readers: predicate only ──────────────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.branch_guard_slot_phones(p_detachment_ids uuid[] default null)
returns table (detachment_id uuid, slot_number int, guard_phone text)
language sql
stable
security definer
set search_path = ''
as $fn$
  select s.detachment_id, s.slot_number, s.guard_phone
    from public.branch_guard_slots s
   where s.guard_phone is not null
     and (p_detachment_ids is null or s.detachment_id = any (p_detachment_ids))
     and ((select public.can_read_guard_phones())
          or s.detachment_id = any ((select public.guard_phone_readable_detachment_ids(false))::uuid[]))
   order by s.detachment_id, s.slot_number
$fn$;
revoke execute on function public.branch_guard_slot_phones(uuid[]) from public, anon;
grant execute on function public.branch_guard_slot_phones(uuid[]) to authenticated, service_role;
comment on function public.branch_guard_slot_phones(uuid[]) is
  'Guard phones of occupied slots (page with .range(); ordered by detachment_id, slot_number). Rows the caller may not read are simply absent.';

create or replace function public.temp_out_guard_phones()
returns table (id uuid, guard_phone text)
language sql
stable
security definer
set search_path = ''
as $fn$
  select t.id, t.guard_phone
    from public.temp_out_guards t
   where t.guard_phone is not null
     and ((select public.can_read_guard_phones())
          or t.detachment_id = any ((select public.guard_phone_readable_detachment_ids(true))::uuid[]))
   order by t.id
$fn$;
revoke execute on function public.temp_out_guard_phones() from public, anon;
grant execute on function public.temp_out_guard_phones() to authenticated, service_role;
comment on function public.temp_out_guard_phones() is
  'Guard phones of temp-out rows (ordered by id). Rows outside the caller''s detachment scope (and rows with no detachment, unless admin tier) are absent.';

create or replace function public.guard_slot_history_phones(p_ids uuid[])
returns table (id uuid, old_guard_phone text, new_guard_phone text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if p_ids is not null and cardinality(p_ids) > 1000 then
    raise exception 'guard_slot_history_phones: at most 1000 ids per call' using errcode = '22023';
  end if;
  return query
    select h.id, h.old_guard_phone, h.new_guard_phone
      from public.guard_slot_history h
     where h.id = any (coalesce(p_ids, '{}'::uuid[]))
       and (h.old_guard_phone is not null or h.new_guard_phone is not null)
       and ((select public.can_read_guard_phones())
            or h.detachment_id = any ((select public.guard_phone_readable_detachment_ids(false))::uuid[]))
     order by h.id;
end
$fn$;
revoke execute on function public.guard_slot_history_phones(uuid[]) from public, anon;
grant execute on function public.guard_slot_history_phones(uuid[]) to authenticated, service_role;
comment on function public.guard_slot_history_phones(uuid[]) is
  'Phones of the guard_slot_history rows the caller already selected (<= 1000 ids). Rows the caller may not read are simply absent.';

-- ── 4. guard_picker_phones: the picker's numbers, entitlement and number in ONE statement ──────────────────────────────────────────────────
-- The SA arm mirrors can_write_guard_slot_phones (own Security Assistant assignment, or head SA of the client) but for ONE employee: the login
-- resolves as loadSaAccess in lib/auth.ts does: exactly ONE employee with employee_type 'sa' matched across user_id and linked_user_ids, else
-- none (fail closed, exactly as the app's .maybeSingle() does), so a login on two SA employees never gets any client's numbers. The head arm
-- needs that employee to be an sa in a current status, as sa_head_client_ids(). The caller must hold the profile role sa (the picker page's own gate), unlike
-- the slot-writer predicate. Admin tier and service role short-circuit through can_read_guard_phones() and also reach guards with no detachment.
-- Callers outside both get zero rows (no error). p_employee_id = null reads every eligible guard (page with .range(); ORDER BY employee_id is
-- unique); a uuid reads just that guard.
create or replace function public.guard_picker_phones(p_employee_id uuid default null)
returns table (employee_id uuid, contact_number text)
language sql
stable
security definer
set search_path = ''
as $fn$
  with me as (
    select (array_agg(e.id))[1] as id
      from public.employees e
     where e.employee_type = 'sa'
       and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
    having count(*) = 1
  )
  select e.id, e.contact_number
    from public.employees e
    left join public.detachments d on d.id = e.detachment_id
   where e.employee_type = 'guard'
     -- the picker's activeGuards: all but the five terminal statuses (EMPLOYEE_INACTIVE_STATUSES); NULL status is not current
     and e.status not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
     and e.contact_number is not null
     and (p_employee_id is null or e.id = p_employee_id)
     and (
           (select public.can_read_guard_phones())
           or (
                coalesce((select public.is_active_user()), false)
                and exists (select 1 from public.profiles p
                             where p.id = (select auth.uid())
                               and p.status = 'active'
                               and 'sa' = any (coalesce(p.roles, '{}'::text[])))
                and d.client_id in (
                      select asg_d.client_id
                        from public.detachment_supervisors ds
                        join public.detachments asg_d on asg_d.id = ds.detachment_id
                       where ds."position" = 'Security Assistant'
                         and ds.employee_id = (select me.id from me)
                         and asg_d.client_id is not null
                      union
                      select h.client_id
                        from public.sa_client_heads h
                        join public.employees he on he.id = h.employee_id
                       where h.employee_id = (select me.id from me)
                         and he.employee_type = 'sa'
                         and coalesce(he.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
              )
         )
   order by e.id
$fn$;
revoke execute on function public.guard_picker_phones(uuid) from public, anon;
grant execute on function public.guard_picker_phones(uuid) to authenticated, service_role;
comment on function public.guard_picker_phones(uuid) is
  'Guard picker phones (#2448, decision E): current guards whose detachment''s client the caller may edit now, as the ONE employee the login resolves to and with the profile role sa (admin tier / service role: all current guards). Entitlement and number come from one statement; rows the caller may not read are absent.';

notify pgrst, 'reload schema';
