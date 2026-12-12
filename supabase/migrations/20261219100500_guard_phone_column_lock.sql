-- 20261219100500_guard_phone_column_lock.sql
-- PR B, migration F2 (plan: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Task 15; owner item 3b part 3). Idempotent.
--
-- Closes the guard PHONE columns to column-level SELECT for `authenticated` on the three manpower tables:
--   public.branch_guard_slots.guard_phone, public.temp_out_guards.guard_phone,
--   public.guard_slot_history.old_guard_phone and .new_guard_phone.
-- `authenticated` is ONE shared Postgres role (the same for a plain guard and an SA), so the lock closes the columns for every signed-in user:
-- the screens that still show a phone read it through the gated DEFINER readers created by F1 (20261219100400: branch_guard_slot_phones,
-- temp_out_guard_phones, guard_slot_history_phones), which answer only SA / supervisor / admin-tier callers. set_guard_slot, move_guard_slot and
-- link_temp_out_guard (F1) read a phone only through guard_slot_locked_phones / the gated reader, so they keep working. INSERT / UPDATE / DELETE
-- privileges, the RLS policies and service_role / postgres are untouched (a phone can still be WRITTEN; it can no longer be selected, filtered,
-- ordered by, returned by `insert ... returning`, or read by `select *`). `anon` holds nothing on these tables and still holds nothing.
--
-- THIS MIGRATION BREAKS OLD CODE: the pre-PR app selects the phone columns (and `select('*')` on temp_out_guards) through the session client and
-- gets 42501 after this. Apply it to production ONLY after the code of this PR is deployed and live (F1 first, then the deploy, then F2 with its
-- own go and an effect check). CI replays F1 and F2 with the new code, so the repository is consistent either way.
--
-- A column ADDED to one of these tables later is NOT selectable until a migration grants it (revoke-then-column-grant): the drift pin in
-- supabase/tests/guard_phone_lock.test.sql fails with a message telling the author to add the column to the column grant.
--
-- The column list is built from pg_attribute (every live column EXCEPT the phone columns), so a column that exists only in production is not lost.
--
-- ROLLBACK (the app that reads the phone columns directly must be live again first; roll F2 back BEFORE F1):
--   grant select on public.branch_guard_slots, public.temp_out_guards, public.guard_slot_history to authenticated;
--   notify pgrst, 'reload schema';

set local lock_timeout = '5s';

do $lock$
declare
  v_t text;
  v_phone_cols constant text[] := array['guard_phone', 'old_guard_phone', 'new_guard_phone'];
  v_cols text;
  v_bad text;
begin
  foreach v_t in array array['branch_guard_slots', 'temp_out_guards', 'guard_slot_history'] loop
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum)
      into v_cols
      from pg_attribute a
     where a.attrelid = ('public.' || v_t)::regclass
       and a.attnum > 0
       and not a.attisdropped
       and a.attname <> all (v_phone_cols);
    if v_cols is null then
      raise exception 'guard phone lock: % has no non-phone columns', v_t;
    end if;
    -- Revoking the table-level privilege also removes every column-level SELECT, so the column grant below is the COMPLETE new state.
    execute format('revoke select on public.%I from authenticated', v_t);
    execute format('grant select (%s) on public.%I to authenticated', v_cols, v_t);
  end loop;

  -- Postconditions: no phone column selectable by authenticated, every other column selectable, anon holds nothing, writes untouched.
  select string_agg(format('%s.%s', c.relname, a.attname), ', ')
    into v_bad
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
   where c.relname in ('branch_guard_slots', 'temp_out_guards', 'guard_slot_history')
     and (
       (a.attname = any (v_phone_cols) and has_column_privilege('authenticated', c.oid, a.attnum, 'select'))
       or (a.attname <> all (v_phone_cols) and not has_column_privilege('authenticated', c.oid, a.attnum, 'select'))
       or has_column_privilege('anon', c.oid, a.attnum, 'select')
       or has_column_privilege('anon', c.oid, a.attnum, 'insert')
       or has_column_privilege('anon', c.oid, a.attnum, 'update')
     );
  if v_bad is not null then
    raise exception 'guard phone lock: column privileges are not as intended (%)', v_bad;
  end if;
  foreach v_t in array array['branch_guard_slots', 'temp_out_guards', 'guard_slot_history'] loop
    if not (has_table_privilege('authenticated', 'public.' || v_t, 'insert')
        and has_table_privilege('authenticated', 'public.' || v_t, 'update')
        and has_table_privilege('authenticated', 'public.' || v_t, 'delete')) then
      raise exception 'guard phone lock: authenticated lost a write privilege on %', v_t;
    end if;
    if has_table_privilege('authenticated', 'public.' || v_t, 'select') then
      raise exception 'guard phone lock: authenticated still holds table-level SELECT on %', v_t;
    end if;
  end loop;
end
$lock$;

notify pgrst, 'reload schema';
