-- supabase/migrations/20270420100000_sa_end_names_its_start.sql
-- WHY. An SA's End is checked by the app against ONE open Start (an SA may have just confirmed "yes, this duty"), then inserted. The insert trigger asked only whether SOME Start was open, so a Start closed and
--   replaced in between took the End instead, changing the wrong duty's hours. A guard's End already names its Start through the header x-ew-expected-start (guard_soundoffs_open_start_check).
-- WHAT. One rule in enforce_sa_soundoff_end_open_start, under the per-SA lock, after the "no open Start" check of an End: when x-ew-expected-start is sent and is not the id of the latest live Start, the
--   End is refused sa_end_start_changed (the app already handles it). No header = as before. Nothing else changes and no data is changed.
-- HOW. Patched IN PLACE on the live body (skill eaglewatch-db-changes, hot-function shape): skipped when already there, refused when an anchor is not found exactly once.
-- ORDER. Either way round: the old app sends no header on an SA End, and without this file the new app's header is ignored.
-- ROLLBACK (one transaction): take the live body (pg_proc.prosrc), remove the block from "-- The End names the Start" up to "-- Overnight rule", the ", s.id" and ", v_start_id" of the open-Start read and the three
--   variables v_start_id, v_hdr, v_expected, and create or replace the function with the rest (security definer, search_path = public, pg_temp).
-- replay-ok: the patch reads only the function earlier migrations created.

set local lock_timeout = '5s';

do $patch$
declare
  v_sig    constant text := 'public.enforce_sa_soundoff_end_open_start()';
  v_mark   constant text := 'x-ew-expected-start';
  -- Each anchor must be in the live body exactly once; the text beside it replaces it.
  v_from   constant text[] := array[
    'v_start_at timestamptz;',
    'SELECT s.submitted_at INTO v_start_at',
    '-- Overnight rule:'];
  v_to     constant text[] := array[
    $n$v_start_at timestamptz;
  v_start_id uuid;
  v_hdr      text;
  v_expected text;$n$,
    'SELECT s.submitted_at, s.id INTO v_start_at, v_start_id',
    $n$-- The End names the Start the app checked it against: under the lock, that Start must still be the latest live one. No header = as before.
    v_hdr := nullif(current_setting('request.headers', true), '');
    IF v_hdr IS NOT NULL AND pg_input_is_valid(v_hdr, 'jsonb') THEN
      v_expected := v_hdr::jsonb ->> 'x-ew-expected-start';
    END IF;
    IF v_expected IS NOT NULL AND lower(v_expected) <> v_start_id::text THEN
      RAISE EXCEPTION 'sa_end_start_changed' USING ERRCODE = 'P0001';
    END IF;
    -- Overnight rule:$n$];
  v_src text;
  v_cnt int;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure(v_sig);
  if v_src is null then
    raise exception 'sa_end_names_its_start: % is missing; nothing changed', v_sig;
  end if;
  if strpos(v_src, v_mark) > 0 then
    raise notice 'sa_end_names_its_start: % already patched, skipped', v_sig;
    return;
  end if;
  for i in 1 .. cardinality(v_from) loop
    v_cnt := (length(v_src) - length(replace(v_src, v_from[i], ''))) / length(v_from[i]);
    if v_cnt <> 1 then
      raise exception 'sa_end_names_its_start: anchor % of % was found % times (expected once): the function changed since this file was written; nothing changed', i, v_sig, v_cnt;
    end if;
    v_src := replace(v_src, v_from[i], v_to[i]);
  end loop;
  execute format('create or replace function %s returns trigger language plpgsql security definer set search_path = public, pg_temp as %L', v_sig, v_src);
end
$patch$;

revoke execute on function public.enforce_sa_soundoff_end_open_start() from public, anon, authenticated;

do $post$
declare
  v_problems text[] := array[]::text[];
  v_src text; v_def boolean; v_cfg text[];
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=public, pg_temp'] then
    v_problems := v_problems || format('the function is not SECURITY DEFINER with search_path public, pg_temp (%s)', v_cfg);
  end if;
  if strpos(v_src, 'lower(v_expected) <> v_start_id::text') = 0 or strpos(v_src, 'SELECT s.submitted_at, s.id INTO v_start_at, v_start_id') = 0 then
    v_problems := v_problems || 'the expected-Start rule is missing'::text;
  end if;
  if strpos(v_src, 'pg_advisory_xact_lock(hashtext(''sa_payroll_sa:''') = 0 or strpos(v_src, 'sa_manila_period_settled') = 0 or strpos(v_src, 'sa_engine_open_start_at') = 0
     or strpos(v_src, 'sa_start_already_open') = 0 or strpos(v_src, 'sa_day_off_open_start') = 0 then
    v_problems := v_problems || 'an earlier rule of the function was lost'::text;
  end if;
  if has_function_privilege('authenticated', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE') or has_function_privilege('anon', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE')
     or has_function_privilege('public', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE') then
    v_problems := v_problems || 'the function is executable by a session role'::text;
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'sa_end_names_its_start postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
