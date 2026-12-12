-- supabase/migrations/20270111100200_guard_soundoffs_hours_bound_own_end_cap.sql
-- EW #2695 (owner decision 2026-11-28, "Cap own Ends at 24"). 20270111100000 gave every staff caller (admin tier, or an ACTIVE sa / supervisor) the 0-48 correction range, so a
-- staff member could still INSERT / UPDATE an End on their OWN employee record above 24 h through the session. It is now closed: when new.guard_id is one of the caller's OWN
-- employee records, the guard range 0.5-24 applies instead of 0-48, whoever filed the row. Staff correcting SOMEONE ELSE's End keep 0-48; a non-staff caller keeps 0.5-24.
--
-- "The caller's own employee" is the test public.guard_soundoffs_derive_filed_on_behalf() uses (20261219100000, section 3) and caller_owns_employee() states: an employees row
-- with id = new.guard_id whose user_id is the caller or whose linked_user_ids holds the caller. It is read inside this DEFINER function, so it never depends on the employees read
-- policy. The app mirrors it (app/dashboard/reports/guard/soundoff/actions.ts: ownEndHoursRefusal; lib/sa-payroll/own-employees.ts).
--
-- UNCHANGED from 20270111100000: the service_role / null-uid exemption, the refusal of a NEW End with NULL hours, the pass for an UPDATE that leaves hours_rendered unchanged, SECURITY DEFINER,
-- set search_path = '', the revoke from public / anon / authenticated, the constant error text, the trigger (not re-created: its definition does not change). The
-- "NOT CLOSED HERE ... #2695" note of that header is now closed by this file.
--
-- ROLLBACK: restore the function body of 20270111100000_guard_soundoffs_hours_bound.sql (re-run its `create or replace function public.guard_soundoffs_hours_bound()` and the revoke below it).

create or replace function public.guard_soundoffs_hours_bound()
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
  if new.hours_rendered is null then
    -- a new End must carry hours: apply_soundoff_to_dtr would otherwise derive hours_worked from the whole Start->End gap (no 24 h cap)
    if tg_op = 'INSERT' and new.type = 'end' then
      raise exception 'guard_soundoffs.hours_rendered out of range for this caller' using errcode = '23514';
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' and new.hours_rendered is not distinct from old.hours_rendered then
    return new;
  end if;

  v_staff := (select public.is_admin_tier())
    or exists (select 1 from public.profiles p
                where p.id = v_uid and p.status = 'active'
                  and coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[]);
  -- #2695: whose hours, not who filed: the same own-employee test as guard_soundoffs_derive_filed_on_behalf()
  v_own := v_staff and exists (select 1 from public.employees e
                                where e.id = new.guard_id
                                  and (e.user_id = v_uid or v_uid = any (e.linked_user_ids)));

  if v_staff and not v_own then
    if new.hours_rendered < 0 or new.hours_rendered > 48 then
      raise exception 'guard_soundoffs.hours_rendered out of range for this caller' using errcode = '23514';
    end if;
  elsif new.hours_rendered < 0.5 or new.hours_rendered > 24 then
    raise exception 'guard_soundoffs.hours_rendered out of range for this caller' using errcode = '23514';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.guard_soundoffs_hours_bound() from public, anon, authenticated;

do $post$
begin
  if not exists (select 1 from pg_trigger t
                  where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_hours_bound_trg' and not t.tgisinternal and t.tgenabled <> 'D') then
    raise exception 'guard_soundoffs hours bound own-End cap postcondition failed: the trigger is missing or disabled';
  end if;
  if has_function_privilege('anon', 'public.guard_soundoffs_hours_bound()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.guard_soundoffs_hours_bound()', 'EXECUTE') then
    raise exception 'guard_soundoffs hours bound own-End cap postcondition failed: the function is executable by anon or authenticated';
  end if;
  if not exists (select 1 from pg_proc p
                  where p.oid = 'public.guard_soundoffs_hours_bound()'::regprocedure
                    and p.prosecdef and p.prosrc like '%linked_user_ids%' and p.proconfig @> array['search_path=""']) then
    raise exception 'guard_soundoffs hours bound own-End cap postcondition failed: the body is not the own-employee version, or is not a definer with a pinned search_path';
  end if;
end
$post$;
