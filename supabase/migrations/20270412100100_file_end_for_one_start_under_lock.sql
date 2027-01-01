-- supabase/migrations/20270412100100_file_end_for_one_start_under_lock.sql
-- WHY. "File End" files a staff End for ONE named Start. The app reads the Start and what follows it, then inserts: two filers at once both pass the read and both End rows land (and a Start trashed in between still
--   takes one). A guard's own End is already judged under the per-guard lock through the header x-ew-expected-start; staff filings skipped guard_soundoffs_open_start_check on its first line.
-- WHAT. One branch before that line: a live staff End (filed_on_behalf) that carries x-ew-expected-start lands only when the named Start is a live Start of this guard at the End's store, strictly before the End, with no other live
--   Start or End of the guard at or after it; else EWS03 open_start_changed. No header = as before. Nothing else changes and no data is changed.
-- HOW. Patched IN PLACE on the live body (skill eaglewatch-db-changes, hot-function shape): skipped when already there, refused when the anchor is not found exactly once.
--   A database that ran this file under its earlier number (20270412100000, before the store was compared) gets the store comparison added to the branch it has.
-- ORDER. Either way round: the old app sends no header on a staff End, and without this file the new app's header is ignored.
-- ROLLBACK (one transaction): take the live body (pg_proc.prosrc), remove the block from "-- File End for ONE Start" up to "if new.type not in", and create or replace the function with the rest.
-- replay-ok: the patch reads only the function earlier migrations created.

set local lock_timeout = '5s';

do $patch$
declare
  v_sig    constant text := 'public.guard_soundoffs_open_start_check()';
  v_mark   constant text := 'new.type = ''end'' and new.filed_on_behalf and new.deleted_at is null';
  v_anchor constant text := 'if new.type not in (''start'', ''end'') or new.filed_on_behalf or new.deleted_at is not null then';
  v_store  constant text := 's.guard_id = new.guard_id and s.detachment_id = new.detachment_id and s.id::text = lower(v_expected)';
  v_before constant text := 's.guard_id = new.guard_id and s.id::text = lower(v_expected)';
  v_new    constant text := $n$-- File End for ONE Start (createGuardSoundoffAsSA sends the header): judged under the guard lock, so two File Ends at once cannot both land.
  if new.type = 'end' and new.filed_on_behalf and new.deleted_at is null then
    v_hdr := nullif(current_setting('request.headers', true), '');
    if v_hdr is not null and pg_input_is_valid(v_hdr, 'jsonb') then
      v_expected := v_hdr::jsonb ->> 'x-ew-expected-start';
    end if;
    if v_expected is not null and not exists (
      select 1 from public.guard_soundoffs s
       where s.guard_id = new.guard_id and s.detachment_id = new.detachment_id and s.id::text = lower(v_expected) and s.type = 'start' and s.deleted_at is null and s.submitted_at < new.submitted_at
         and not exists (select 1 from public.guard_soundoffs o
                          where o.guard_id = s.guard_id and o.id <> s.id and o.type in ('start', 'end') and o.deleted_at is null and o.submitted_at >= s.submitted_at)) then
      raise exception using errcode = 'EWS03', message = 'open_start_changed';
    end if;
  end if;
  $n$;
  v_src text;
  v_from text;
  v_to text;
  v_cnt int;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure(v_sig);
  if v_src is null then
    raise exception 'file_end_for_one_start_under_lock: % is missing; nothing changed', v_sig;
  end if;
  if strpos(v_src, v_store) > 0 then
    raise notice 'file_end_for_one_start_under_lock: % already patched, skipped', v_sig;
    return;
  end if;
  if strpos(v_src, v_mark) > 0 then
    v_from := v_before;
    v_to   := v_store;
  else
    v_from := v_anchor;
    v_to   := v_new || v_anchor;
  end if;
  v_cnt := (length(v_src) - length(replace(v_src, v_from, ''))) / length(v_from);
  if v_cnt <> 1 then
    raise exception 'file_end_for_one_start_under_lock: the anchor of % was found % times (expected once): the function changed since this file was written; nothing changed', v_sig, v_cnt;
  end if;
  execute format('create or replace function %s returns trigger language plpgsql security definer set search_path = '''' as %L', v_sig, replace(v_src, v_from, v_to));
end
$patch$;

revoke all on function public.guard_soundoffs_open_start_check() from public, anon, authenticated;

do $post$
declare
  v_problems text[] := array[]::text[];
  v_src text; v_def boolean; v_cfg text[];
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_open_start_check()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] then
    v_problems := v_problems || format('the function is not SECURITY DEFINER with search_path "" (%s)', v_cfg);
  end if;
  if strpos(v_src, 'new.type = ''end'' and new.filed_on_behalf and new.deleted_at is null') = 0 then
    v_problems := v_problems || 'the File End branch is missing'::text;
  end if;
  if strpos(v_src, 's.guard_id = new.guard_id and s.detachment_id = new.detachment_id and s.id::text = lower(v_expected)') = 0 then
    v_problems := v_problems || 'the File End branch does not compare the store'::text;
  end if;
  if strpos(v_src, 'open_start_exists') = 0 or strpos(v_src, 'no_open_start') = 0 or strpos(v_src, 'later_start_by_staff') = 0 or strpos(v_src, 'guard_soundoffs_replace_day') = 0 then
    v_problems := v_problems || 'an earlier rule of the function was lost'::text;
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_open_start_check()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_open_start_check()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_open_start_check()', 'EXECUTE') then
    v_problems := v_problems || 'the function is executable by a session role'::text;
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'file_end_for_one_start_under_lock postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
