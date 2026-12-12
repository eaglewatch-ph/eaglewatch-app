-- Accessibility compliance is per GUARD, not per login account.
--
-- A guard can own several Google accounts linked to one employees row
-- (user_id + linked_user_ids). The old bump_last_accessibility() stamped only
-- the submitting profile, so a guard's secondary account stayed "Never
-- submitted" forever on the admin Overdue tab (and kept receiving nudges)
-- even while the guard filed on time from their primary account.
--
-- 1. bump_last_accessibility(): stamp EVERY profile linked to the report's
--    employee (raise-only), falling back to the submitter when the employee
--    row is gone.
-- 2. AFTER DELETE recompute: deleting a report re-derives each affected
--    profile's stamp from the remaining reports (NULL when none survive →
--    the middleware gate is re-imposed). Previously a deleted report left
--    the stamp behind, so the guard stayed "compliant" with no report.
-- 3. employees link-sync: linking a new account to an employee (user_id or
--    linked_user_ids change) propagates the group's best stamp to all linked
--    profiles, so a freshly linked account doesn't start "Never submitted".
-- 4. Backfill: raise every multi-account group to its best stamp now.

-- 1) Insert trigger v2 — same trigger binding, function replaced in place.
create or replace function public.bump_last_accessibility()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ids uuid[];
begin
  select array_remove(array_prepend(e.user_id, coalesce(e.linked_user_ids, '{}')), null)
    into v_ids
    from public.employees e
   where e.id = new.employee_id;

  -- Employee row missing (or carries no linked accounts) → stamp the
  -- submitter, preserving the old behavior.
  if v_ids is null or coalesce(array_length(v_ids, 1), 0) = 0 then
    v_ids := array[new.submitted_by];
  end if;

  -- Raise-only: never let an older (backfilled/edited) report lower a stamp.
  update public.profiles p
     set last_accessibility_at = new.submitted_at
   where p.id = any(v_ids)
     and (p.last_accessibility_at is null or p.last_accessibility_at < new.submitted_at);

  return new;
end;
$$;

-- 2) Delete trigger — exact recompute from the surviving reports.
create or replace function public.recompute_last_accessibility_on_delete()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ids uuid[];
begin
  select array_remove(array_prepend(e.user_id, coalesce(e.linked_user_ids, '{}')), null)
    into v_ids
    from public.employees e
   where e.id = old.employee_id;

  if v_ids is null or coalesce(array_length(v_ids, 1), 0) = 0 then
    v_ids := array[old.submitted_by];
  end if;

  -- Newest remaining report across ANY employee linked to each profile
  -- (covers accounts linked to more than one employees row). NULL when no
  -- report survives → the guard is gated again on next request.
  update public.profiles p
     set last_accessibility_at = (
       select max(ar.submitted_at)
         from public.accessibility_reports ar
         join public.employees e on e.id = ar.employee_id
        where e.user_id = p.id
           or p.id = any(coalesce(e.linked_user_ids, '{}'))
     )
   where p.id = any(v_ids);

  return old;
end;
$$;

drop trigger if exists trg_accessibility_reports_recompute_on_delete on public.accessibility_reports;
create trigger trg_accessibility_reports_recompute_on_delete
  after delete on public.accessibility_reports
  for each row execute function public.recompute_last_accessibility_on_delete();

-- 3) Link-sync — newly linked accounts inherit the group's best stamp.
create or replace function public.sync_accessibility_on_account_link()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_ids uuid[];
  v_max timestamptz;
begin
  v_ids := array_remove(array_prepend(new.user_id, coalesce(new.linked_user_ids, '{}')), null);
  if v_ids is null or coalesce(array_length(v_ids, 1), 0) < 2 then
    return new;
  end if;

  -- greatest() ignores NULL args unless all are NULL.
  select greatest(
           (select max(p.last_accessibility_at) from public.profiles p where p.id = any(v_ids)),
           (select max(ar.submitted_at) from public.accessibility_reports ar where ar.employee_id = new.id)
         )
    into v_max;
  if v_max is null then
    return new;
  end if;

  update public.profiles p
     set last_accessibility_at = v_max
   where p.id = any(v_ids)
     and (p.last_accessibility_at is null or p.last_accessibility_at < v_max);

  return new;
end;
$$;

drop trigger if exists trg_employees_sync_accessibility_on_link on public.employees;
create trigger trg_employees_sync_accessibility_on_link
  after insert or update of user_id, linked_user_ids on public.employees
  for each row execute function public.sync_accessibility_on_account_link();

-- 4) Backfill: raise every multi-account group to its best stamp
--    (best of the group's profile stamps and the employee's newest report).
with grp as (
  select e.id as employee_id,
         array_remove(array_prepend(e.user_id, coalesce(e.linked_user_ids, '{}')), null) as ids
    from public.employees e
   where coalesce(array_length(e.linked_user_ids, 1), 0) >= 1
),
tgt as (
  select g.ids,
         greatest(
           (select max(p.last_accessibility_at) from public.profiles p where p.id = any(g.ids)),
           (select max(ar.submitted_at) from public.accessibility_reports ar where ar.employee_id = g.employee_id)
         ) as max_at
    from grp g
   where coalesce(array_length(g.ids, 1), 0) >= 2
)
update public.profiles p
   set last_accessibility_at = t.max_at
  from tgt t
 where p.id = any(t.ids)
   and t.max_at is not null
   and (p.last_accessibility_at is null or p.last_accessibility_at < t.max_at);
