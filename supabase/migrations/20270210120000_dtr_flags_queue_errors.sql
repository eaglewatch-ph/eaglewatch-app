-- supabase/migrations/20270210120000_dtr_flags_queue_errors.sql
-- EW #70 (Cron Health notices a DTR-flags queue key that fails every time).
--
-- PROBLEM. drain_dtr_flags_dirty (20270123090000) catches an error of one site-date's recompute, logs a WARNING with the SQLSTATE and puts ONE replacement ticket back (attempts + 1, backed off to 10 min). The run then returns normally, so pg_cron
--   records it as SUCCEEDED and Cron Health shows `dtr-flags-drain` green while that site-date keeps stale flags for as long as the error lasts. The queue row cannot tell an error from a lock deferral (both only raise `attempts`).
--
-- WHAT THIS FILE DOES (owner decisions 2026-12-13: alert when a site-date has errored 3 times in a row OR the oldest ticket is older than 2 h; a stuck key is NEVER moved aside or dropped, the 10-minute retries continue and the alert clears by itself):
--   1. public.dtr_flags_dirty gains `errors` (consecutive recompute errors of the key, 0 = none), `last_error_sqlstate` (the 5-character SQLSTATE only, never message text: CHECK) and `last_error_at`.
--   2. public.drain_dtr_flags_dirty restated from its 20270123090000 body: the handler keeps SQLSTATE; the grouping takes max(errors) and the matching code of the tickets of a key; an ERROR makes the replacement ticket errors + 1 / the code / now();
--      a DEFERRAL (a held site-date) and the untried put-back carry errors, code and time unchanged (a stop must not clear a stuck key; contention must not raise errors). Retries, backoff and the one-ticket-per-key rule are unchanged; no ticket is dropped.
--      A key that succeeds leaves no ticket, which is what clears it.
--   3. public.dtr_flags_queue_health(p_min_errors int default 3) -> (pending, oldest, failing_keys, first_sqlstate): service_role only; read by Cron Health (lib/cron-health/backlog.ts, kind 'dtr-flags-queue').
--
-- ROLLBACK (the queue columns may stay: nothing else reads them):
--   drop function public.dtr_flags_queue_health(integer);
--   then restore public.drain_dtr_flags_dirty(integer) from the body in 20270123090000_dtr_flags_wait_then_queue.sql (same grants, SET search_path TO 'public').
--
-- PROOF. scripts/sql-arms/20270210120000-dtr-flags-queue-errors.mjs; supabase/tests/guard_soundoff_locked_writes.test.sql (health on an empty queue, denied to anon / authenticated).

set local lock_timeout = '5s';

-- 0. Guard: restate the drain only over the body it was written against (20270123090000's), or this file's own exact body (a re-apply).
do $pre$
declare
  v_md5  text;
  v_n    int;
begin
  select count(*), max(md5(p.prosrc)) into v_n, v_md5 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'drain_dtr_flags_dirty';
  if v_n <> 1 or (v_md5 is distinct from '9a4b207dd3d6aae4b17996ca876e650a' and v_md5 is distinct from '2ec316548a9c3eb631c7cb7a1af1f40b') then
    raise exception 'dtr_flags_queue_errors: drain_dtr_flags_dirty is missing, overloaded or not the body this migration was written against (md5 %): nothing changed', v_md5;
  end if;
end
$pre$;

-- 1. The queue's error memory. Constant defaults: no table rewrite.
ALTER TABLE public.dtr_flags_dirty
  ADD COLUMN IF NOT EXISTS errors integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error_sqlstate text CONSTRAINT dtr_flags_dirty_last_error_sqlstate_chk CHECK (last_error_sqlstate ~ '^[0-9A-Z]{5}$'),
  ADD COLUMN IF NOT EXISTS last_error_at timestamptz;
COMMENT ON COLUMN public.dtr_flags_dirty.errors IS 'Consecutive recompute errors of this site-date (errors only; a lock deferral does not count). Carried by every replacement ticket, cleared when the key succeeds (no ticket left).';
COMMENT ON COLUMN public.dtr_flags_dirty.last_error_sqlstate IS 'SQLSTATE of the last recompute error (5 characters, never message text).';

-- BEGIN DTR FLAGS DRAIN RESTATED
-- 2. The drain.
CREATE OR REPLACE FUNCTION public.drain_dtr_flags_dirty(p_limit integer DEFAULT 50)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_ids  bigint[];
  v_d    uuid[];
  v_w    date[];
  v_fq   timestamptz[];
  v_na   timestamptz[];
  v_att  int[];
  v_en   int[];
  v_cd   text[];
  v_ea   timestamptz[];
  v_i    int;
  v_ok   boolean;
  v_err  boolean;
  v_sq   text;
  v_stop boolean := false;
  v_done int := 0;
  v_t0   timestamptz := clock_timestamp();
  v_dl   timestamptz;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    RETURN 0;
  END IF;
  -- one drain at a time; a second one never waits
  IF NOT pg_try_advisory_xact_lock(hashtextextended('dtr_flags_drain', 0)) THEN
    RETURN 0;
  END IF;

  -- claim a bounded set of raw ticket ids that are due (C5): oldest eligibility first, rows another transaction holds are skipped
  SELECT coalesce(array_agg(c.id), '{}') INTO v_ids
  FROM (SELECT t.id FROM public.dtr_flags_dirty t WHERE t.next_attempt_at <= now() ORDER BY t.next_attempt_at, t.id LIMIT least(p_limit, 200) FOR UPDATE SKIP LOCKED) c;
  IF cardinality(v_ids) = 0 THEN
    RETURN 0;
  END IF;

  -- delete exactly the claimed ids, grouped per key (the ticket of a key that is claimed twice collapses into one). The key's error memory is the worst of its tickets: max(errors), and the code / time that go with it (a fresh ticket must not hide a failing key).
  WITH d AS (DELETE FROM public.dtr_flags_dirty WHERE id = ANY (v_ids) RETURNING id, detachment_id, work_date, first_queued_at, next_attempt_at, attempts, errors, last_error_sqlstate, last_error_at),
       g AS (SELECT detachment_id, work_date, min(first_queued_at) AS fq, max(attempts) AS att, min(next_attempt_at) AS na, min(id) AS mid, max(errors) AS en,
                    (array_agg(last_error_sqlstate ORDER BY errors DESC, last_error_at DESC NULLS LAST, id DESC) FILTER (WHERE last_error_sqlstate IS NOT NULL))[1] AS cd,
                    max(last_error_at) AS ea
             FROM d GROUP BY detachment_id, work_date)
  SELECT array_agg(detachment_id ORDER BY na, mid), array_agg(work_date ORDER BY na, mid), array_agg(fq ORDER BY na, mid), array_agg(na ORDER BY na, mid), array_agg(att ORDER BY na, mid),
         array_agg(en ORDER BY na, mid), array_agg(cd ORDER BY na, mid), array_agg(ea ORDER BY na, mid)
    INTO v_d, v_w, v_fq, v_na, v_att, v_en, v_cd, v_ea FROM g;

  FOR v_i IN 1 .. cardinality(v_d) LOOP
    -- one deferral (a held site-date, 200 ms spent) ends the drain's waiting: this transaction still holds the row locks of the keys it repaired, so a second wait could keep a foreground save of that
    -- day past its statement_timeout. The keys not tried yet go back UNCHANGED (age, attempts, errors, code and due time kept; no backoff penalty): the next drain, a minute later, takes them.
    -- The same applies once 1 s has gone by since the drain started (many waits that each end just under 200 ms, or errors after a wait, never set v_stop but still add up while those locks are held).
    IF v_stop OR clock_timestamp() - v_t0 > interval '1 second' THEN
      INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at, attempts, errors, last_error_sqlstate, last_error_at)
      VALUES (v_d[v_i], v_w[v_i], v_fq[v_i], v_na[v_i], v_att[v_i], v_en[v_i], v_cd[v_i], v_ea[v_i]);
      CONTINUE;
    END IF;
    v_err := false;
    v_sq := NULL;
    BEGIN
      -- the key gets its own 200 ms budget (D3's per-transaction budget is a per-REQUEST rule)
      PERFORM set_config('ew.dtr_flags_defer', 'off', true);
      -- R3-B1: take the key's rows under ONE 200 ms deadline for all of them. _try's own row scan restarts lock_timeout at every row it waits for while it keeps the rows already locked, so many rows each held just under 200 ms add up far beyond
      -- the budget. NOWAIT never waits for a ROW, and the table lock is taken NOWAIT too (R4-B2: a locking clause's NOWAIT does not cover the ROW SHARE table lock, which would wait under the session's lock_timeout behind an ACCESS EXCLUSIVE holder or its queue):
      -- a refused try (a lock held elsewhere) rolls its subtransaction back, which gives back what it had got, and is repeated every 10 ms until the deadline. _try then finds the rows it saw already ours, and (R4-B1) refuses at once, NOWAIT, a row committed since.
      v_dl := clock_timestamp() + interval '200 milliseconds';
      v_ok := false;
      LOOP
        BEGIN
          LOCK TABLE public.dtr_entries IN ROW SHARE MODE NOWAIT;
          PERFORM 1 FROM public.dtr_entries WHERE detachment_id = v_d[v_i] AND work_date = v_w[v_i] FOR NO KEY UPDATE NOWAIT;
          v_ok := true;
        EXCEPTION WHEN lock_not_available THEN
          NULL;
        END;
        EXIT WHEN v_ok OR clock_timestamp() >= v_dl;
        PERFORM pg_sleep(0.01);
      END LOOP;
      IF v_ok THEN
        PERFORM set_config('ew.dtr_flags_rows_held', 'on', true);
        v_ok := public.recompute_dtr_flags_try(v_d[v_i], v_w[v_i]);
        PERFORM set_config('ew.dtr_flags_rows_held', 'off', true);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_sq := SQLSTATE;
      PERFORM set_config('ew.dtr_flags_rows_held', 'off', true);
      v_ok := false;
      v_err := true;
      RAISE WARNING 'drain_dtr_flags_dirty: a site-date recompute errored (SQLSTATE %)', v_sq;
    END;
    IF v_ok THEN
      v_done := v_done + 1;
    ELSE
      -- a deferral (not an error, which costs no wait) spent the budget: stop trying further keys
      v_stop := NOT v_err;
      -- ONE replacement ticket, the first-dirty age kept, retry pushed back so a failing key cannot starve the healthy ones. An ERROR counts (errors + 1, its SQLSTATE, now()); a deferral carries the key's error memory unchanged.
      INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at, attempts, errors, last_error_sqlstate, last_error_at)
      VALUES (v_d[v_i], v_w[v_i], v_fq[v_i], now() + make_interval(secs => least(600, 30 * power(2, least(v_att[v_i] + 1, 5)))), v_att[v_i] + 1,
              v_en[v_i] + CASE WHEN v_err THEN 1 ELSE 0 END,
              CASE WHEN v_err THEN v_sq ELSE v_cd[v_i] END,
              CASE WHEN v_err THEN now() ELSE v_ea[v_i] END);
    END IF;
  END LOOP;
  PERFORM set_config('ew.dtr_flags_defer', 'off', true);
  PERFORM set_config('ew.dtr_flags_rows_held', 'off', true);
  RETURN v_done;
END;
$function$;
-- END DTR FLAGS DRAIN RESTATED

REVOKE EXECUTE ON FUNCTION public.drain_dtr_flags_dirty(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.drain_dtr_flags_dirty(integer) TO service_role;

-- 3. The health read (Cron Health, service role). failing_keys = site-dates whose recompute errored p_min_errors times in a row; first_sqlstate = the code of the worst such key. pending / oldest are the whole queue.
CREATE OR REPLACE FUNCTION public.dtr_flags_queue_health(p_min_errors integer DEFAULT 3)
 RETURNS TABLE (pending integer, oldest timestamptz, failing_keys integer, first_sqlstate text)
 LANGUAGE sql
 STABLE
 SET search_path = public, pg_temp
AS $function$
  WITH k AS (
    SELECT t.detachment_id, t.work_date, max(t.errors) AS errs,
           (array_agg(t.last_error_sqlstate ORDER BY t.errors DESC, t.last_error_at DESC NULLS LAST, t.id DESC) FILTER (WHERE t.last_error_sqlstate IS NOT NULL))[1] AS code
    FROM public.dtr_flags_dirty t
    GROUP BY t.detachment_id, t.work_date)
  SELECT (SELECT count(*)::integer FROM public.dtr_flags_dirty),
         (SELECT min(t.first_queued_at) FROM public.dtr_flags_dirty t),
         (SELECT count(*)::integer FROM k WHERE k.errs >= greatest(1, coalesce(p_min_errors, 3))),
         (SELECT k.code FROM k WHERE k.errs >= greatest(1, coalesce(p_min_errors, 3)) ORDER BY k.errs DESC, k.detachment_id, k.work_date LIMIT 1)
$function$;
REVOKE ALL ON FUNCTION public.dtr_flags_queue_health(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dtr_flags_queue_health(integer) TO service_role;
COMMENT ON FUNCTION public.dtr_flags_queue_health(integer) IS 'DTR flag queue health for Cron Health: queued tickets, oldest first_queued_at, site-dates failing p_min_errors times in a row and the worst one''s SQLSTATE. service_role only.';

-- 4. Postconditions (catalog proof).
do $post$
declare
  v_src  text;
  v_def  boolean;
  v_cfg  text[];
  v_problems text[] := '{}';
  v_fn   text;
begin
  if (select count(*) from pg_attribute a where a.attrelid = 'public.dtr_flags_dirty'::regclass and not a.attisdropped
        and ((a.attname = 'errors' and a.attnotnull and a.atttypid = 'integer'::regtype)
          or (a.attname = 'last_error_sqlstate' and a.atttypid = 'text'::regtype)
          or (a.attname = 'last_error_at' and a.atttypid = 'timestamptz'::regtype))) <> 3 then
    v_problems := array_append(v_problems, 'dtr_flags_dirty lacks errors / last_error_sqlstate / last_error_at');
  end if;
  if not exists (select 1 from pg_constraint c where c.conrelid = 'public.dtr_flags_dirty'::regclass and c.contype = 'c' and c.conname = 'dtr_flags_dirty_last_error_sqlstate_chk' and pg_get_constraintdef(c.oid) like '%last_error_sqlstate%[0-9A-Z]{5}%') then
    v_problems := array_append(v_problems, 'dtr_flags_dirty.last_error_sqlstate lost its 5-character SQLSTATE check');
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.drain_dtr_flags_dirty(integer)'::regprocedure;
  if strpos(v_src, 'pg_try_advisory_xact_lock') = 0 or strpos(v_src, 'FOR UPDATE SKIP LOCKED') = 0 or strpos(v_src, 'next_attempt_at <= now()') = 0
     or strpos(v_src, 'DELETE FROM public.dtr_flags_dirty WHERE id = ANY') = 0 or strpos(v_src, 'EXCEPTION WHEN OTHERS') = 0
     or strpos(v_src, 'LOCK TABLE public.dtr_entries IN ROW SHARE MODE NOWAIT') = 0 or strpos(v_src, 'ew.dtr_flags_rows_held') = 0
     or strpos(v_src, 'v_sq := SQLSTATE') = 0 or strpos(v_src, 'v_en[v_i] + CASE WHEN v_err THEN 1 ELSE 0 END') = 0
     or strpos(v_src, 'CASE WHEN v_err THEN v_sq ELSE v_cd[v_i] END') = 0 or strpos(v_src, 'max(errors) AS en') = 0 then
    v_problems := array_append(v_problems, 'drain_dtr_flags_dirty does not keep the claim / delete / re-queue shape and the error memory (errors + 1 on an error, carried on a deferral and a put-back)');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('drain_dtr_flags_dirty lost its definer / search_path pins (proconfig %s)', v_cfg));
  end if;

  select p.prosecdef, p.proconfig into v_def, v_cfg from pg_proc p where p.oid = 'public.dtr_flags_queue_health(integer)'::regprocedure;
  if v_def is true or v_cfg is distinct from array['search_path=public, pg_temp'] then
    v_problems := array_append(v_problems, format('dtr_flags_queue_health is not an INVOKER function pinned to search_path public, pg_temp (proconfig %s)', v_cfg));
  end if;

  foreach v_fn in array array['public.drain_dtr_flags_dirty(integer)', 'public.dtr_flags_queue_health(integer)'] loop
    if has_function_privilege('authenticated', v_fn, 'EXECUTE') or has_function_privilege('anon', v_fn, 'EXECUTE') or has_function_privilege('public', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, v_fn || ' is executable by a session role or PUBLIC');
    end if;
    if not has_function_privilege('service_role', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, v_fn || ' lost its service_role grant');
    end if;
  end loop;

  if cardinality(v_problems) > 0 then
    raise exception 'dtr_flags_queue_errors postconditions not met: %', v_problems::text;
  end if;
end
$post$;
