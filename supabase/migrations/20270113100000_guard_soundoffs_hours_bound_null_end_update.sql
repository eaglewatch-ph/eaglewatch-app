-- supabase/migrations/20270113100000_guard_soundoffs_hours_bound_null_end_update.sql
-- EW #2732. public.guard_soundoffs_hours_bound() (20270111100200) refused an End with NULL hours only on INSERT, so a session UPDATE that set an End's hours_rendered to NULL
-- passed, and so did an UPDATE flipping a Start (NULL hours) to an End: apply_soundoff_to_dtr would then derive hours_worked from the whole Start->End gap, with no 24 h cap.
-- That cannot be reached through PostgREST today (no session UPDATE policy on guard_soundoffs; every update path is a service-role RPC), so this closes the trigger itself.
--
-- CHANGED, nothing else:
--   1. The "unchanged UPDATE" pass moves ABOVE the NULL branch and now needs hours_rendered AND type both unchanged (a legacy NULL-hours End that is merely touched still passes).
--   2. A NULL hours_rendered on type = 'end' is refused on INSERT and on UPDATE (same constant error text and errcode).
--   3. The trigger is re-created to fire on INSERT or UPDATE OF hours_rendered, type: an UPDATE of type alone (start -> end with NULL hours) did not fire it before.
--      Name, timing (BEFORE) and FOR EACH ROW are those of 20270111100000.
-- UNCHANGED: SECURITY DEFINER, set search_path = '', the revoke from public / anon / authenticated, the service_role / null-uid exemption, the staff / own-employee ranges of 20270111100200.
--
-- ROLLBACK: re-run the `create or replace function public.guard_soundoffs_hours_bound()` body of 20270111100200_guard_soundoffs_hours_bound_own_end_cap.sql (and its revoke), then the
-- trigger definition of 20270111100000_guard_soundoffs_hours_bound.sql (`before insert or update of hours_rendered`).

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
  -- an UPDATE that changes neither the hours nor the type is not what this guard judges (a legacy NULL-hours End stays editable elsewhere)
  if tg_op = 'UPDATE'
     and new.hours_rendered is not distinct from old.hours_rendered
     and new.type is not distinct from old.type then
    return new;
  end if;
  if new.hours_rendered is null then
    -- an End must carry hours, on INSERT and UPDATE: apply_soundoff_to_dtr would otherwise derive hours_worked from the whole Start->End gap (no 24 h cap)
    if new.type = 'end' then
      raise exception 'guard_soundoffs.hours_rendered out of range for this caller' using errcode = '23514';
    end if;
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

do $drop$
begin
  drop trigger if exists guard_soundoffs_hours_bound_trg on public.guard_soundoffs;
end
$drop$;
create trigger guard_soundoffs_hours_bound_trg
  before insert or update of hours_rendered, type on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_hours_bound();

do $post$
begin
  if not exists (select 1 from pg_trigger t
                  where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_hours_bound_trg' and not t.tgisinternal and t.tgenabled <> 'D'
                    and pg_get_triggerdef(t.oid) like '%BEFORE INSERT OR UPDATE OF hours_rendered, type ON %'
                    and pg_get_triggerdef(t.oid) like '%FOR EACH ROW%') then
    raise exception 'guard_soundoffs hours bound NULL-End postcondition failed: the trigger is missing, disabled, or does not fire on type';
  end if;
  if has_function_privilege('anon', 'public.guard_soundoffs_hours_bound()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.guard_soundoffs_hours_bound()', 'EXECUTE') then
    raise exception 'guard_soundoffs hours bound NULL-End postcondition failed: the function is executable by anon or authenticated';
  end if;
  if not exists (select 1 from pg_proc p
                  where p.oid = 'public.guard_soundoffs_hours_bound()'::regprocedure
                    and p.prosecdef and p.proconfig @> array['search_path=""']
                    and p.prosrc like '%linked_user_ids%'
                    and p.prosrc like '%new.type is not distinct from old.type%'
                    and p.prosrc not like '%tg_op = ''INSERT'' and new.type%') then
    raise exception 'guard_soundoffs hours bound NULL-End postcondition failed: the body is not the NULL-End version, or is not a definer with a pinned search_path';
  end if;
end
$post$;
