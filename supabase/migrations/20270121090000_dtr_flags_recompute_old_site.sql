-- supabase/migrations/20270121090000_dtr_flags_recompute_old_site.sql
-- EW #3014. When a DTR cell moves to another site, the flags of the site it LEFT are recomputed too; and the recompute serializes per site-date (an advisory lock) and locks the site-date's cells BEFORE it counts them.
--
-- PROBLEM 1 (exists today). The flag trigger trg_dtr_recompute_flags (AFTER INSERT OR UPDATE OF ..., detachment_id, 022_dtr_undertime.sql) calls trg_recompute_dtr_flags(), whose body (018_dtr_flag_computation.sql) recomputes only
--   (NEW.detachment_id, NEW.work_date). A cell that changes site in an UPDATE (a DAR cross-site overwrite in dar_apply_entry_to_dtr, #2923's DAR claim move, a DMC resolve, merge_detachment) therefore leaves the OLD site's
--   flags for that date as they were: for example two present cells at a one-guard post are both flagged duplicate_soundoff; one moves away, and the cell left behind keeps its duplicate_soundoff flag although it is now the
--   only one present (a false "duplicate" in the SA's DTR review and counts) until some other write happens to land on (old site, date).
--
-- PROBLEM 2 (exposed by the fix of problem 1; R1-B1). recompute_dtr_flags (20260924150000) COUNTS the present cells in one statement and only then UPDATEs the same cells, which is where it first takes their row locks. Under READ COMMITTED a
--   concurrent writer can therefore count a cell that another transaction has already moved away but not committed, and then stamp that stale duplicate verdict on the cells left behind once the mover commits (the UPDATE re-checks only
--   its WHERE, it does not recount). Example: two present guards at a site that authorizes two; session 1 moves one away (its trigger recomputes the old site and leaves its transaction open); session 2 inserts a new present guard at
--   the old site: it counts 3 (the mover is still there for it), waits on the mover's row lock, and after session 1 commits flags BOTH guards now at the old site duplicate_soundoff (2 present of 2 authorized: false).
--
-- PROBLEM 3 (R2-B1; a phantom the row locks of problem 2 cannot stop). When the destination site-date has NO committed cell, two transactions that each insert (or move) one present guard there each count only their own
--   row: a row lock cannot lock a row that does not exist yet, and an uncommitted row is invisible to the other transaction's count. With 1 authorized, neither sees the other, neither sets duplicate_soundoff, and nothing
--   recomputes after both commit.
--
-- WHAT THIS FILE DOES. Restates TWO functions, nothing else (both keep SECURITY DEFINER, their search_path pin and the service_role-only grants):
--   1. public.trg_recompute_dtr_flags(): the body of 018 plus, after the NEW recompute,
--        IF TG_OP = 'UPDATE' AND OLD.detachment_id IS NOT NULL AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN recompute_dtr_flags(OLD.detachment_id, OLD.work_date)
--      The trigger definition (its column list already holds detachment_id) is NOT changed. work_date is not in the trigger's column list, so a cell that changes only its date is not recomputed at the old date: out of scope here, unchanged.
--   2. public.recompute_dtr_flags(uuid, date): the body of 20260924150000 plus THREE statements right after its NULL-argument early return (a NULL site or date still returns early, before any lock):
--        IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'dtr_flags_isolation: ...' USING ERRCODE = 'P0001'; END IF;
--        PERFORM pg_advisory_xact_lock(hashtextextended('dtr_flags:' || p_detachment_id::text || ':' || to_char(p_work_date::timestamp, 'YYYY-MM-DD'), 0));
--        PERFORM 1 FROM public.dtr_entries WHERE detachment_id = p_detachment_id AND work_date = p_work_date FOR NO KEY UPDATE;
--      The isolation check (R3-B2) refuses a REPEATABLE READ / SERIALIZABLE transaction: it keeps the snapshot it took before the lock wait, so its count would not see what the recompute ahead of it committed, and on an empty
--      site-date no shared row exists to make it retry. Every write path runs at READ COMMITTED (PostgREST, the RPCs), so none is affected; the trigger propagates the refusal and the write is rolled back.
--      The advisory key (R3-B1, R4-B1) is built from to_char(p_work_date::timestamp, 'YYYY-MM-DD'), not p_work_date::text (follows the session's DateStyle) and not to_char(p_work_date, ...) (no to_char(date, text) exists: it resolves to to_char(timestamptz, text), which follows the session's TimeZone on a day whose local midnight was skipped, e.g. Pacific/Apia 2011-12-30): two sessions on different settings would take different keys for one site-date.
--      The advisory lock (R2-B1) is held to the end of the transaction: two transactions recomputing one site-date run one after the other, and the second one's count (a LATER statement, a fresh READ COMMITTED snapshot) sees what
--      the first one committed, also when the site-date started empty (problem 3). The row lock takes the locks the function's own UPDATE takes anyway (its WHERE is the same two columns), just earlier: FOR NO KEY UPDATE, the strength
--      that UPDATE already took, so it does NOT conflict with the KEY SHARE locks that foreign-key inserts (sa_coverup_reviews.dtr_entry_id, dtr_confirmation_audit.dtr_entry_id) hold on a cell (R2-B2: FOR UPDATE would make a
--      cover-up review or an audit insert and a DTR edit wait on each other and deadlock). The count is a later statement, so after a wait it sees a mover that committed meanwhile as gone and a mover that rolled back as there;
--      the UPDATE finds its rows already locked by this same transaction (no further wait).
--      What is guaranteed: a verdict computed by a recompute is computed on the site-date's committed cells as of its own count, after every other recompute of that site-date that started earlier has committed. A writer that changes
--      a cell WITHOUT a recompute (a write whose columns are not in the trigger's column list, such as a date-only change) is not serialized by it: out of scope here, unchanged.
--   apply_soundoff_to_dtr is NOT touched: its explicit Day-Off old-post recompute (20270117100700_dayoff_replaces_cell_scope.sql, "#2763 R1-F1") is now redundant but harmless (the second recompute finds nothing to change).
--
-- LOCK ORDER (see the table in 20270118130000_dtr_lock_order_history_scope.sql). The trigger now also takes L6+ (the recompute's UPDATE of the other cells) on (OLD site, d), after the write and after the NEW-site recompute, for every path that
--   moves a cell: #1 DAR overwrite, #5 #2923 move, #7 DMC resolve, #8 Day-Off (which already did it explicitly), #15 merge_detachment. It only adds instances of the existing residual (a) (two writers at one site-date whose recompute
--   UPDATEs cross: 40P01, liveness only, aborts one whole transaction and changes no data), now also at the OLD site-date. The cross-cutting fix stays #2963.
--   NEW LOCK (R2-B1): a site-date `dtr_flags:` advisory lock (key 'dtr_flags:' || site || ':' || date, no other family uses that prefix) is taken at the start of EVERY L6+ recompute, before its row locks, at the position the table gives L6+, i.e.
--   after every other level (L0..L8) the path already holds (no path takes an L0..L8 lock after its L6+; #15's sound-off rebuild, residual (c), is unchanged). It conflicts only with another recompute of the SAME site-date. HONEST RESIDUAL: the trigger recomputes (NEW site, d) and then (OLD site, d'), which takes two `dtr_flags:` keys in no fixed (not ascending) order, so two crosswise moves (one cell A -> B, another
--   B -> A at the same date, in two transactions) can deadlock: 40P01, liveness only, one transaction aborts, no data change. It is the same class as residual (a), whose cross-cutting fix is #2963.
--   The row lock in recompute_dtr_flags locks exactly the rows the same function's UPDATE already locked (dtr_entries rows of (site, date), same predicate, same set), in the same strength (FOR NO KEY UPDATE), only a few statements earlier,
--   with nothing taken in between except the advisory lock above and the read of authorized_guards_on_date (which reads idof_entries and takes no lock). It does not conflict with the KEY SHARE of a foreign-key insert.
--
-- PROOF OF PROBLEM 2. Two sessions cannot be shown in pgTAP; scripts/sql-arms/20270121090000-dtr-flags-recompute-old-site.mjs runs the scenario above on two overlapping sessions (the control, the pre-fix recompute, ends with both guards falsely
--   flagged; the fix ends with none), the empty-destination phantom of problem 3 (the control ends with no flag on two present guards at a one-guard site, the fix with both flagged), and a held foreign-key KEY SHARE on a cell (the
--   control, FOR UPDATE, waits on it; the fix does not), the phantom with the two sessions on different DateStyle settings (the control, a key built from ::text, flags neither), and the refusal of a REPEATABLE READ writer. The single-session behaviour (problem 1) is in supabase/tests/guard_soundoff_locked_writes.test.sql.
--
-- APPLY. Atomic: the whole file is safe to send verbatim as one transaction (the Supabase CLI adds none; every statement is DDL or a DO block; nothing is dropped). The md5 pre-check below refuses (nothing changed) over any body
--   other than the live one (018's trigger function / 20260924150000's recompute) or this file's own exact body (a re-apply, also after the ROLLBACK below, which restores the live bodies byte for byte).
--   PRE-CHECK ON PRODUCTION (read-only: supabase db query --read-only --remote=<ref>):
--     select p.proname, md5(prosrc), prosecdef, proconfig, proacl from pg_proc p where p.oid in ('public.trg_recompute_dtr_flags()'::regprocedure, 'public.recompute_dtr_flags(uuid,date)'::regprocedure);
--     -- trg_recompute_dtr_flags: c189200c9c2311487220f49d80ce1615 · t · {search_path=public} · {postgres=X/postgres,service_role=X/postgres}
--     -- recompute_dtr_flags:     983f5fb33b2a24442c9aad6ab57cb59a · t · {search_path=public} · {postgres=X/postgres,service_role=X/postgres}   (read 2026-12-05)
--
-- ROLLBACK (ONE transaction; restores the live bodies byte for byte once the "--   " comment prefix is stripped (a blank line is a bare "--"), so their md5s are c189200c... and 983f5fb3... again and this file can be applied again; the new behaviour is gone, the stale old-site flags of #3014 and the
--   count-before-lock race return; no data is changed):
--   begin;
--   set local lock_timeout = '5s';
--   CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
--   RETURNS trigger
--   LANGUAGE plpgsql
--   SECURITY DEFINER
--   SET search_path = public
--   AS $$
--   BEGIN
--     PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
--     RETURN NEW;
--   END;
--   $$;
--   revoke execute on function public.trg_recompute_dtr_flags() from public, anon, authenticated;
--   grant  execute on function public.trg_recompute_dtr_flags() to service_role;
--   CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
--    RETURNS void
--    LANGUAGE plpgsql
--    SECURITY DEFINER
--    SET search_path TO 'public'
--   AS $function$
--   DECLARE
--     v_authorized int;
--     v_present_count int;
--     v_is_duplicate boolean;
--   BEGIN
--     IF p_detachment_id IS NULL OR p_work_date IS NULL THEN
--       RETURN;
--     END IF;
--
--     -- NULL = nothing authorized that day (don't judge); 0 = a real requirement of
--     -- zero (a temporary reduction took it there) — see 20260924150000.
--     v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);
--
--     SELECT COUNT(*) INTO v_present_count
--     FROM public.dtr_entries
--     WHERE detachment_id = p_detachment_id
--       AND work_date = p_work_date
--       AND status = 'present';
--
--     v_is_duplicate := v_authorized IS NOT NULL
--                   AND v_present_count > v_authorized;
--
--     UPDATE public.dtr_entries d
--     SET flag_type = CASE
--       WHEN v_is_duplicate AND d.status = 'present' THEN 'duplicate_soundoff'
--       WHEN d.status = 'day_off' AND (d.time_in IS NOT NULL OR d.time_out IS NOT NULL) THEN 'day_off_conflict'
--       WHEN d.status = 'present' AND d.time_in IS NOT NULL AND d.time_out IS NULL THEN 'missing_end'
--       WHEN d.status = 'present' AND d.time_in IS NULL AND d.time_out IS NOT NULL THEN 'missing_start'
--       WHEN d.status = 'present'
--            AND d.hours_rendered IS NOT NULL
--            AND d.hours_worked   IS NOT NULL
--            AND ABS(d.hours_rendered - d.hours_worked) > 0.5
--            AND d.is_extension = false
--            AND d.is_undertime = false
--         THEN 'mismatch'
--       WHEN d.is_extension = true THEN 'extension'
--       WHEN d.is_undertime = true THEN 'undertime'
--       ELSE NULL
--     END
--     WHERE d.detachment_id = p_detachment_id
--       AND d.work_date     = p_work_date;
--   END;
--   $function$;
--   revoke execute on function public.recompute_dtr_flags(uuid, date) from public, anon, authenticated;
--   grant  execute on function public.recompute_dtr_flags(uuid, date) to service_role;
--   commit;

set local lock_timeout = '5s';

-- 0. Guard: restate the two functions only over the live bodies they were written against, or this file's own exact bodies (a re-apply).
do $pre$
declare
  v_fn   record;
  v_md5  text;
  v_n    int;
begin
  for v_fn in
    select * from (values
      ('trg_recompute_dtr_flags', 'c189200c9c2311487220f49d80ce1615', 'd2072144d98899460f5244d194a4a7c2'),
      ('recompute_dtr_flags',     '983f5fb33b2a24442c9aad6ab57cb59a', 'd21079ceacff3c86a6e47345e19391ac')) as t(name, want, want_again)
  loop
    select count(*), max(md5(p.prosrc)) into v_n, v_md5 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_fn.name;
    if v_n <> 1 or (v_md5 is distinct from v_fn.want and v_md5 is distinct from v_fn.want_again) then
      raise exception 'dtr_flags_old_site: % is missing, overloaded or not the body this migration was written against (md5 %, expected % or %): nothing changed', v_fn.name, v_md5, v_fn.want, v_fn.want_again;
    end if;
  end loop;
end
$pre$;

-- BEGIN DTR FLAGS RESTATED
-- 1. 018's trigger body, plus the OLD site's recompute when an UPDATE moves the cell (#3014).
CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
  -- #3014: a cell that moved to another site leaves the old site's flags (duplicate_soundoff ...) stale unless that site-date is recomputed too.
  IF TG_OP = 'UPDATE' AND OLD.detachment_id IS NOT NULL AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN
    PERFORM public.recompute_dtr_flags(OLD.detachment_id, OLD.work_date);
  END IF;
  RETURN NEW;
END;
$function$;

-- 2. 20260924150000's recompute, plus the READ COMMITTED check (R3-B2), the site-date advisory lock (R2-B1) and the cells' row locks BEFORE the count (#3014 R1-B1; these are the only added statements).
CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_authorized int;
  v_present_count int;
  v_is_duplicate boolean;
BEGIN
  IF p_detachment_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  -- #3014 R3-B2: the count below must be a fresh snapshot taken after the lock wait; a REPEATABLE READ / SERIALIZABLE transaction keeps its old one, so it is refused (constant message, fixed SQLSTATE).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'dtr_flags_isolation: the DTR flags recompute must run under READ COMMITTED' USING ERRCODE = 'P0001';
  END IF;

  -- #3014 R2-B1: one recompute of a site-date at a time (also when it holds no committed cell yet, where no row lock can serialize two writers); held to the end of the transaction.
  -- R3-B1/R4-B1: the date is spelled with to_char over a timestamp, not ::text (follows the session's DateStyle) and not over the bare date (resolves to the timestamptz overload, which follows the session's TimeZone): one site-date, one key.
  PERFORM pg_advisory_xact_lock(hashtextextended('dtr_flags:' || p_detachment_id::text || ':' || to_char(p_work_date::timestamp, 'YYYY-MM-DD'), 0));

  -- #3014: lock this site-date's cells (the rows the UPDATE below locks anyway, in the strength it takes: FOR NO KEY UPDATE, so a foreign-key insert's KEY SHARE on a cell does not conflict, R2-B2)
  -- BEFORE counting: the count is a later statement, so after a wait it sees the committed state (a cell another transaction moved away is gone, not counted).
  PERFORM 1 FROM public.dtr_entries WHERE detachment_id = p_detachment_id AND work_date = p_work_date FOR NO KEY UPDATE;

  -- NULL = nothing authorized that day (don't judge); 0 = a real requirement of
  -- zero (a temporary reduction took it there) — see 20260924150000.
  v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);

  SELECT COUNT(*) INTO v_present_count
  FROM public.dtr_entries
  WHERE detachment_id = p_detachment_id
    AND work_date = p_work_date
    AND status = 'present';

  v_is_duplicate := v_authorized IS NOT NULL
                AND v_present_count > v_authorized;

  UPDATE public.dtr_entries d
  SET flag_type = CASE
    WHEN v_is_duplicate AND d.status = 'present' THEN 'duplicate_soundoff'
    WHEN d.status = 'day_off' AND (d.time_in IS NOT NULL OR d.time_out IS NOT NULL) THEN 'day_off_conflict'
    WHEN d.status = 'present' AND d.time_in IS NOT NULL AND d.time_out IS NULL THEN 'missing_end'
    WHEN d.status = 'present' AND d.time_in IS NULL AND d.time_out IS NOT NULL THEN 'missing_start'
    WHEN d.status = 'present'
         AND d.hours_rendered IS NOT NULL
         AND d.hours_worked   IS NOT NULL
         AND ABS(d.hours_rendered - d.hours_worked) > 0.5
         AND d.is_extension = false
         AND d.is_undertime = false
      THEN 'mismatch'
    WHEN d.is_extension = true THEN 'extension'
    WHEN d.is_undertime = true THEN 'undertime'
    ELSE NULL
  END
  WHERE d.detachment_id = p_detachment_id
    AND d.work_date     = p_work_date;
END;
$function$;
-- END DTR FLAGS RESTATED

REVOKE EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() TO service_role;
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO service_role;

-- 3. Postconditions (catalog proof): the OLD-site recompute and the lock-before-count are in the bodies, the definer / search_path pins and the grants are kept, and the trigger still fires on a site change.
do $post$
declare
  v_src  text;
  v_def  boolean;
  v_cfg  text[];
  v_problems text[] := '{}';
  v_fn   text;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.trg_recompute_dtr_flags()'::regprocedure;
  if strpos(v_src, 'recompute_dtr_flags(NEW.detachment_id, NEW.work_date)') = 0
     or strpos(v_src, 'recompute_dtr_flags(OLD.detachment_id, OLD.work_date)') <= strpos(v_src, 'recompute_dtr_flags(NEW.detachment_id, NEW.work_date)')
     or v_src not like '%OLD.detachment_id IS DISTINCT FROM NEW.detachment_id%' then
    v_problems := array_append(v_problems, 'the trigger function does not recompute the OLD site after the NEW one when the cell moves');
  end if;
  if v_def is not true then
    v_problems := array_append(v_problems, 'the trigger function lost SECURITY DEFINER');
  end if;
  if v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('the trigger function lost its search_path pin (proconfig %s)', v_cfg));
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.recompute_dtr_flags(uuid, date)'::regprocedure;
  if strpos(v_src, 'FOR NO KEY UPDATE;') = 0
     or strpos(v_src, 'FOR NO KEY UPDATE;') > strpos(v_src, 'SELECT COUNT(*) INTO v_present_count')
     or strpos(v_src, 'pg_advisory_xact_lock(hashtextextended(''dtr_flags:''') = 0
     or strpos(v_src, 'to_char(p_work_date::timestamp, ''YYYY-MM-DD''), 0)') = 0
     or strpos(v_src, 'p_work_date::text') > 0
     or strpos(v_src, 'transaction_isolation') = 0
     or strpos(v_src, 'dtr_flags_isolation') = 0
     or strpos(v_src, 'transaction_isolation') > strpos(v_src, 'pg_advisory_xact_lock')
     or strpos(v_src, 'pg_advisory_xact_lock(hashtextextended(''dtr_flags:''') > strpos(v_src, 'FOR NO KEY UPDATE;')
     or strpos(v_src, 'SELECT COUNT(*) INTO v_present_count') = 0
     or strpos(v_src, 'UPDATE public.dtr_entries d') = 0 then
    v_problems := array_append(v_problems, 'recompute_dtr_flags does not refuse a non-READ COMMITTED transaction, then take the site-date advisory lock (keyed on a DateStyle- and TimeZone-independent date) and the cells'' FOR NO KEY UPDATE row locks, in that order, before it counts');
  end if;
  if v_def is not true then
    v_problems := array_append(v_problems, 'recompute_dtr_flags lost SECURITY DEFINER');
  end if;
  if v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('recompute_dtr_flags lost its search_path pin (proconfig %s)', v_cfg));
  end if;

  foreach v_fn in array array['public.trg_recompute_dtr_flags()', 'public.recompute_dtr_flags(uuid, date)'] loop
    if has_function_privilege('authenticated', v_fn, 'EXECUTE') or has_function_privilege('anon', v_fn, 'EXECUTE') or has_function_privilege('public', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, v_fn || ' is executable by a session role or PUBLIC');
    end if;
    if not has_function_privilege('service_role', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, v_fn || ' lost its service_role grant');
    end if;
  end loop;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dtr_entries'::regclass and t.tgname = 'trg_dtr_recompute_flags' and t.tgenabled = 'O' and not t.tgisinternal
                   and t.tgfoid = 'public.trg_recompute_dtr_flags()'::regprocedure
                   and pg_get_triggerdef(t.oid) like '%UPDATE OF %detachment_id%') then
    v_problems := array_append(v_problems, 'trigger trg_dtr_recompute_flags is missing, disabled or no longer fires on detachment_id');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dtr_flags_old_site postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
