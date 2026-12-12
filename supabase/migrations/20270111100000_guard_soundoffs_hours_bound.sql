-- supabase/migrations/20270111100000_guard_soundoffs_hours_bound.sql
-- EW #2652. A signed-in session could INSERT a guard_soundoffs row through PostgREST with ANY hours_rendered (the column is numeric(5,2): up to 999.99), bypassing the caps the app
-- enforces, and apply_soundoff_to_dtr then copies that value into the DTR. The only session write left on the table is INSERT (UPDATE / DELETE policies were dropped in
-- 20261223100100_guard_soundoffs_session_write_policies.sql; every update path is a service-role RPC), so a BEFORE INSERT OR UPDATE trigger closes it.
--
-- THE TWO RANGES (each mirrors one app path in app/dashboard/reports/guard/soundoff/actions.ts; constants in lib/soundoff/hours-range.ts):
--   staff caller (admin tier, or an ACTIVE sa / supervisor profile)  0 <= hours <= 48   = createGuardSoundoffAsSA, isCorrectionHoursInRange (MAX_CORRECTION_HOURS 48)
--   anyone else (the guard filing their own End)                     0.5 <= hours <= 24 = the guard's own filing, isSoundoffHoursInRange (MIN 0.5, MAX_SOUNDOFF_HOURS 24)
-- "Staff" is the test public.guard_soundoffs_derive_filed_on_behalf() already uses (20261207100001 / 20261219100000). NULL hours are allowed for a Start / day-off row and for an UPDATE that leaves hours_rendered unchanged (legacy rows), but a session INSERT of an End with NULL hours is refused
-- (same error): apply_soundoff_to_dtr would otherwise derive hours_worked from the whole Start->End gap, which has no 24 h cap.
--
-- EXEMPT BY DESIGN: auth.uid() is null or auth.role() = 'service_role' (migrations, crons, createAdminClient, the locked service-role RPCs, Tag as Start + End #2690). Those paths
-- validate in the app / RPC; this trigger only bounds what a SESSION can write. An UPDATE that leaves hours_rendered unchanged is also let through.
-- NOT CLOSED HERE: a staff caller filing their OWN End above 24 h still passes (staff range is 48); that stays open as #2695.
--
-- Trigger order: BEFORE row triggers fire alphabetically by name. guard_soundoffs_hours_bound_trg ('h') sorts AFTER guard_soundoffs_derive_filed_on_behalf_trg ('d'), so it
-- runs after the marker is derived; it reads no column the derive trigger writes, so the order is not load-bearing, only deterministic.
--
-- Live audit before writing: no existing row has hours_rendered < 0.5 or > 24 (some NULLs; 7 legacy Starts carry hours <= 13.5). No data repair needed.
--
-- DEFINER with pinned search_path (it reads profiles); decides on JWT claims, never current_user (CLAUDE.md invariant 17). No session EXECUTE (functions_born_closed + the
-- explicit revoke below; a trigger function needs no caller grant). The error text is a constant: no value, no id.
--
-- ROLLBACK:
--   drop trigger if exists guard_soundoffs_hours_bound_trg on public.guard_soundoffs;
--   drop function if exists public.guard_soundoffs_hours_bound();

create or replace function public.guard_soundoffs_hours_bound()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_uid   uuid := auth.uid();
  v_staff boolean;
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

  if v_staff then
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
  before insert or update of hours_rendered on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_hours_bound();

do $post$
begin
  if not exists (select 1 from pg_trigger t
                  where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_hours_bound_trg' and not t.tgisinternal and t.tgenabled <> 'D') then
    raise exception 'guard_soundoffs hours bound postcondition failed: the trigger is missing or disabled';
  end if;
  if has_function_privilege('anon', 'public.guard_soundoffs_hours_bound()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.guard_soundoffs_hours_bound()', 'EXECUTE') then
    raise exception 'guard_soundoffs hours bound postcondition failed: the function is executable by anon or authenticated';
  end if;
end
$post$;
