-- supabase/migrations/20270123090000_dtr_flags_wait_then_queue.sql
-- EW #3099, #3114, #2963. The DTR flag recompute can no longer be part of a deadlock cycle: it waits briefly (200 ms, below deadlock_timeout), and a site-date it cannot get is put on a queue that a per-minute job drains.
--
-- PROBLEM (one root cause, three reports). recompute_dtr_flags (20270121090000) WAITS: it takes a blocking `dtr_flags:` advisory lock on the site-date and FOR NO KEY UPDATE on every cell of it, while the writer that called it
--   (through trg_dtr_recompute_flags or an explicit call) already holds its OWN cell row and often another site-date's key. Two such writers cross and one transaction aborts with 40P01 (the whole save is lost and must be resent; no data changes):
--   #3099 two departures from one site (each locks its own cell, each recomputes the site it left: key held by one, the other's cell held by the other);
--   #2963 two Day-Offs leaving one post (same shape: cell to a NULL site, then the old post's recompute);
--   #3114 two inserts into two empty site-dates in opposite order (T1 holds key X and wants key Y, T2 the reverse).
--
-- WHAT THIS FILE DOES ("wait briefly, then queue"; owner 2026-12-07, plan Rev 3 + Rev 4 of 2026-12-07-ew-2963-dtr-site-date-locks-plan):
--   1. public.dtr_flags_dirty: the queue (identity PK, detachment_id, work_date, first_queued_at = age for health, next_attempt_at = retry eligibility, attempts). NO unique key (ON CONFLICT would WAIT on an open inserter: #3114 again) and NO foreign key
--      (KEY SHARE on detachments would wait behind merge_detachment's FOR UPDATE). RLS on, no policies, no session-role grants.
--   2. public.recompute_dtr_flags_try(uuid, date) returns boolean (true = recomputed, false = deferred). Today's body (20270121090000: isolation check, `dtr_flags:` key, FOR NO KEY UPDATE pre-lock, count, UPDATE) verbatim inside a
--      BEGIN .. EXCEPTION WHEN lock_not_available block, with a function-level lock_timeout of 200 ms. A timeout rolls the subtransaction back (the advisory key and the sibling row locks it got are released; the caller's own row locks stay)
--      and returns false. ONLY 55P03 is caught: dtr_flags_isolation, 40P01 and 57014 propagate. D1: it NEVER enqueues; each caller owns its ticket.
--      D3 (budget per transaction, not per lock): after the first timeout every later _try in the same transaction returns false at once (transaction-local setting ew.dtr_flags_defer), so a 100-line save meeting one held site-date
--      waits 200 ms once, not 100 times (the authenticated statement_timeout is 8 s).
--   3. public.recompute_dtr_flags(uuid, date) (same signature, definer, search_path pin, service_role-only) = a void wrapper: _try, and on false one ticket. Every explicit caller (apply_soundoff_to_dtr's Day-Off recompute, lib/dtr-actions.ts) keeps working.
--   4. public.trg_recompute_dtr_flags(): recomputes NEW, then the OLD key when the site OR the date changed (C1), and on DELETE the OLD key (D5; durable repair of a delete). On a deferral it enqueues and writes the writer's OWN cell's per-row flag
--      (day_off_conflict / missing_end / missing_start / mismatch / extension / undertime, no count) so the cell it just wrote is never left with a stale per-row flag, also at a NULL site (moved there or edited later: its per-row flag is judged on every write while it has no site); an existing duplicate_soundoff is kept
--      only on a still-present row at the SAME non-NULL site and date (the queue decides it). The trigger gains work_date (a date-only move) and DELETE: CREATE OR REPLACE TRIGGER (no DROP, no extra ACCESS EXCLUSIVE window).
--   5. public.drain_dtr_flags_dirty(p_limit int default 50) returns int: ONE drain at a time (try-lock, else 0); claims <= p_limit RAW ticket ids due (next_attempt_at <= now()) ordered (next_attempt_at, id) FOR UPDATE SKIP LOCKED, deletes exactly
--      those, groups them by key, and per key (own subtransaction, own 200 ms budget) calls _try: a deferral or ANY error re-enqueues ONE replacement ticket (first_queued_at kept, attempts + 1, next_attempt_at backed off to 10 min), so a key
--      that keeps failing neither wedges the batch nor starves a healthy key behind it. The drain waits at most ONE 200 ms: after the first deferral the keys not tried yet go back unchanged (age, attempts and due time kept, no backoff),
--      because this transaction still holds the row locks of the keys it repaired and a longer wait could keep a foreground save of that day past its 8 s statement_timeout (an error costs no wait and does not stop the drain). The same stop applies once
--      1 s has passed since the drain started (checked before each key, same unchanged put-back). Inside one key the drain never waits row by row (lock_timeout restarts at every row lock, so forty rows each held 150 ms would add up to 6 s while the earlier row locks are kept):
--      it first takes the table's ROW SHARE lock and the key's rows with NOWAIT (a refused try gives back what it got and is repeated every 10 ms), under ONE 200 ms deadline for the whole key; past it the key is a deferral. Only then does _try run, over rows this transaction already holds,
--      with the transaction-local flag ew.dtr_flags_rows_held on: a row committed after the pre-lock's snapshot is refused by _try's own scan at once (NOWAIT, a deferral), never waited for. pg_cron 'dtr-flags-drain' every minute (the cron job role, no JWT).
--
-- GUARANTEE (D4; the drain's bound). One drain is at most about 1 s (the clock budget) plus the key in hand (a 200 ms deadline for ALL its rows, at most one more 200 ms lock wait for the site-date key, and its work: about 1.4 s plus work) inside one transaction, so a foreground save is
--   held up by it for that long at most, far under the 8 s statement_timeout; a backlog beyond that is simply taken by the next drain. A recompute that is not contended is exact at commit, as before (a benign overlap shorter than 200 ms is still exact and the queue stays empty). A deferred site-date is repaired by the first drain after every transaction
--   holding it has finished and after its next_attempt_at (a review held open for minutes delays it for minutes; an export taken meanwhile can carry the stale flag). Flags are display-only (DMC/DTR counts, raw export, single-post recon): no pay path reads them.
--   Health: select count(*), min(first_queued_at) from public.dtr_flags_dirty  (empty or recent = healthy; an old minimum = the job is stopped or a key keeps failing).
-- RESIDUAL. A non-recompute waiter already blocked ~0.8 s can still be chosen as the deadlock victim during our 200 ms wait (rare; the app retry of PR A covers the app paths). The date-only move without the writer's own cell is covered; a holder that
--   locks cells and never recomputes (review FOR SHARE, bulk confirm) now only delays the repair.
--
-- LOCK ORDER (20270118130000's table): the recompute stays at L6+, but it no longer waits on L6+ while it holds anything beyond 200 ms, so it cannot close a cycle by itself.
--
-- PROOF. scripts/sql-arms/20270123090000-dtr-flags-wait-then-queue.mjs: the three reports on two overlapping sessions (the pre-fix body: exactly one 40P01; this file: both commit, ticket(s) before the drain, exact flags after), the date-only move, DELETE,
--   the contended 100-line request under the 8 s statement_timeout, benign vs long overlap, the empty-site race in both commit orders, KEY SHARE, DateStyle / TimeZone, isolation, repeated deferral = one replacement ticket, 50 failing keys then a
--   healthy one, a raising key, a drain over ten keys with nine held (one wait, the untried keys back unchanged), a drain over twelve keys that each take 150 ms without any timeout (the 1 s clock budget stops it, the rest back unchanged), a drain over one key whose forty rows are let go one by one 120 ms apart (one 200 ms deadline for the whole key), a later edit of a NULL-site cell, two drains, the privileges, and the two-transaction rollback (backlog, held cell, a date move between the two, a timeout then a retry). supabase/tests/guard_soundoff_locked_writes.test.sql: the drain repairs a
--   queued key under real triggers with no JWT, direct access is denied to anon / authenticated.
--
-- APPLY. Atomic: send the file verbatim as one transaction. The md5 pre-check refuses (nothing changed) over any recompute / trigger body other than 20270121090000's or this file's own.
--   PRE-CHECK ON PRODUCTION (read-only: supabase db query --read-only --remote=<ref>):
--     select p.proname, md5(prosrc), prosecdef, proconfig, proacl from pg_proc p where p.oid in ('public.trg_recompute_dtr_flags()'::regprocedure, 'public.recompute_dtr_flags(uuid,date)'::regprocedure);
--     -- trg_recompute_dtr_flags: d2072144d98899460f5244d194a4a7c2 · t · {search_path=public} · {postgres=X/postgres,service_role=X/postgres}
--     -- recompute_dtr_flags:     d21079ceacff3c86a6e47345e19391ac · t · {search_path=public} · {postgres=X/postgres,service_role=X/postgres}
--   AFTER: the two bodies' md5 = bfde5bfc4f07c1b896595de5708d22ec / b5b5c9925cb5bc80633df1e7aeec4cf4; has_function_privilege false for anon / authenticated / public and true for service_role on all four functions; one cron.job 'dtr-flags-drain'; pg_get_triggerdef(trg_dtr_recompute_flags)
--   lists DELETE and work_date.
--
-- ROLLBACK = TWO transactions, in this order (each restores or finishes a step and can be re-run; the "--   " prefix stripped it is plain SQL). Tx1: producers stop enqueuing (the blocking recompute is back) and the trigger stays move-aware
--   (work_date, old key, DELETE) but synchronous; the drain job is unscheduled; COMMIT. Tx2: fence the writers (LOCK dtr_entries, then the queue, under a 5 s lock_timeout: a timeout aborts the whole Tx2 and leaves the queue intact: run it again), repair
--   every pending key with the blocking recompute, delete the repaired tickets, assert the queue is empty, only THEN restore the historical trigger definition and drop the drain, _try and the queue.
--   Tx1:
--   begin;
--   set local lock_timeout = '5s';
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
--     -- #3014 R3-B2: the count below must be a fresh snapshot taken after the lock wait; a REPEATABLE READ / SERIALIZABLE transaction keeps its old one, so it is refused (constant message, fixed SQLSTATE).
--     IF current_setting('transaction_isolation') <> 'read committed' THEN
--       RAISE EXCEPTION 'dtr_flags_isolation: the DTR flags recompute must run under READ COMMITTED' USING ERRCODE = 'P0001';
--     END IF;
--
--     -- #3014 R2-B1: one recompute of a site-date at a time (also when it holds no committed cell yet, where no row lock can serialize two writers); held to the end of the transaction.
--     -- R3-B1/R4-B1: the date is spelled with to_char over a timestamp, not ::text (follows the session's DateStyle) and not over the bare date (resolves to the timestamptz overload, which follows the session's TimeZone): one site-date, one key.
--     PERFORM pg_advisory_xact_lock(hashtextextended('dtr_flags:' || p_detachment_id::text || ':' || to_char(p_work_date::timestamp, 'YYYY-MM-DD'), 0));
--
--     -- #3014: lock this site-date's cells (the rows the UPDATE below locks anyway, in the strength it takes: FOR NO KEY UPDATE, so a foreign-key insert's KEY SHARE on a cell does not conflict, R2-B2)
--     -- BEFORE counting: the count is a later statement, so after a wait it sees the committed state (a cell another transaction moved away is gone, not counted).
--     PERFORM 1 FROM public.dtr_entries WHERE detachment_id = p_detachment_id AND work_date = p_work_date FOR NO KEY UPDATE;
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
--   CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
--   RETURNS trigger
--   LANGUAGE plpgsql
--   SECURITY DEFINER
--   SET search_path = public
--   AS $function$
--   BEGIN
--     IF TG_OP = 'DELETE' THEN
--       PERFORM public.recompute_dtr_flags(OLD.detachment_id, OLD.work_date);
--       RETURN OLD;
--     END IF;
--     PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
--     IF TG_OP = 'UPDATE' AND OLD.detachment_id IS NOT NULL AND (OLD.detachment_id, OLD.work_date) IS DISTINCT FROM (NEW.detachment_id, NEW.work_date) THEN
--       PERFORM public.recompute_dtr_flags(OLD.detachment_id, OLD.work_date);
--     END IF;
--     RETURN NEW;
--   END;
--   $function$;
--   select cron.unschedule('dtr-flags-drain') where exists (select 1 from cron.job where jobname = 'dtr-flags-drain');
--   commit;
--   Tx2:
--   begin;
--   set local lock_timeout = '5s';
--   lock table public.dtr_entries in share row exclusive mode;
--   lock table public.dtr_flags_dirty in share row exclusive mode;
--   do $rb$
--   declare v_key record;
--   begin
--     for v_key in select distinct detachment_id, work_date from public.dtr_flags_dirty loop
--       perform public.recompute_dtr_flags(v_key.detachment_id, v_key.work_date);
--     end loop;
--     delete from public.dtr_flags_dirty;
--     if exists (select 1 from public.dtr_flags_dirty) then
--       raise exception 'dtr_flags_wait_then_queue rollback: the queue is not empty';
--     end if;
--   end
--   $rb$;
--   CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
--   RETURNS trigger
--   LANGUAGE plpgsql
--   SECURITY DEFINER
--   SET search_path = public
--   AS $function$
--   BEGIN
--     PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date);
--     -- #3014: a cell that moved to another site leaves the old site's flags (duplicate_soundoff ...) stale unless that site-date is recomputed too.
--     IF TG_OP = 'UPDATE' AND OLD.detachment_id IS NOT NULL AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id THEN
--       PERFORM public.recompute_dtr_flags(OLD.detachment_id, OLD.work_date);
--     END IF;
--     RETURN NEW;
--   END;
--   $function$;
--   revoke execute on function public.trg_recompute_dtr_flags() from public, anon, authenticated;
--   grant  execute on function public.trg_recompute_dtr_flags() to service_role;
--   create or replace trigger trg_dtr_recompute_flags
--     after insert or update of time_in, time_out, hours_worked, hours_rendered, status, is_extension, is_undertime, detachment_id
--     on public.dtr_entries for each row execute function public.trg_recompute_dtr_flags();
--   drop function public.drain_dtr_flags_dirty(integer);
--   drop function public.recompute_dtr_flags_try(uuid, date);
--   drop table public.dtr_flags_dirty;
--   commit;

set local lock_timeout = '5s';

-- 0. Guard: restate the two functions only over the bodies they were written against (20270121090000's), or this file's own exact bodies (a re-apply, also after the ROLLBACK above).
do $pre$
declare
  v_fn   record;
  v_md5  text;
  v_n    int;
begin
  for v_fn in
    select * from (values
      ('trg_recompute_dtr_flags', 'd2072144d98899460f5244d194a4a7c2', 'bfde5bfc4f07c1b896595de5708d22ec'),
      ('recompute_dtr_flags',     'd21079ceacff3c86a6e47345e19391ac', 'b5b5c9925cb5bc80633df1e7aeec4cf4')) as t(name, want, want_again)
  loop
    select count(*), max(md5(p.prosrc)) into v_n, v_md5 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_fn.name;
    if v_n <> 1 or (v_md5 is distinct from v_fn.want and v_md5 is distinct from v_fn.want_again) then
      raise exception 'dtr_flags_wait_then_queue: % is missing, overloaded or not the body this migration was written against (md5 %, expected % or %): nothing changed', v_fn.name, v_md5, v_fn.want, v_fn.want_again;
    end if;
  end loop;
end
$pre$;

-- 1. The queue.
CREATE TABLE IF NOT EXISTS public.dtr_flags_dirty (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detachment_id   uuid        NOT NULL,
  work_date       date        NOT NULL,
  first_queued_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts        integer     NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS dtr_flags_dirty_due_idx ON public.dtr_flags_dirty (next_attempt_at, id);
CREATE INDEX IF NOT EXISTS dtr_flags_dirty_key_idx ON public.dtr_flags_dirty (detachment_id, work_date);
ALTER TABLE public.dtr_flags_dirty ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dtr_flags_dirty FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dtr_flags_dirty TO service_role;
COMMENT ON TABLE public.dtr_flags_dirty IS 'DTR site-dates whose flag recompute was deferred (contended); drained by drain_dtr_flags_dirty every minute. No policies: only the SECURITY DEFINER recompute / drain functions write it. Health: count(*), min(first_queued_at).';

-- BEGIN DTR FLAGS RESTATED
-- 2. The wait-briefly recompute: 20270121090000's body inside a subtransaction with a 200 ms lock_timeout. Returns true = recomputed, false = deferred. Never enqueues (the caller owns the ticket).
CREATE OR REPLACE FUNCTION public.recompute_dtr_flags_try(p_detachment_id uuid, p_work_date date)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET lock_timeout TO '200ms'
AS $function$
DECLARE
  v_authorized int;
  v_present_count int;
  v_is_duplicate boolean;
BEGIN
  IF p_detachment_id IS NULL OR p_work_date IS NULL THEN
    RETURN true;
  END IF;

  -- #3014 R3-B2: the count below must be a fresh snapshot taken after the lock wait; a REPEATABLE READ / SERIALIZABLE transaction keeps its old one, so it is refused (constant message, fixed SQLSTATE).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'dtr_flags_isolation: the DTR flags recompute must run under READ COMMITTED' USING ERRCODE = 'P0001';
  END IF;

  -- D3: one 200 ms budget per transaction. After the first timeout every later recompute of this transaction defers at once.
  IF current_setting('ew.dtr_flags_defer', true) = 'on' THEN
    RETURN false;
  END IF;

  BEGIN
    -- #3014 R2-B1: one recompute of a site-date at a time; held to the end of the transaction. The date is spelled with to_char over a timestamp, not ::text (DateStyle) and not over the bare date (TimeZone): one site-date, one key.
    PERFORM pg_advisory_xact_lock(hashtextextended('dtr_flags:' || p_detachment_id::text || ':' || to_char(p_work_date::timestamp, 'YYYY-MM-DD'), 0));

    -- #3014: lock the site-date's cells (FOR NO KEY UPDATE, the strength the UPDATE below takes: a foreign-key KEY SHARE does not conflict) BEFORE counting.
    -- R4-B1: when the drain has already taken this key's rows (ew.dtr_flags_rows_held), a row it did not see (committed after its scan) must not be waited for row by row (lock_timeout restarts at every row while the drain keeps the ones it holds): refuse it at once, a deferral.
    IF current_setting('ew.dtr_flags_rows_held', true) = 'on' THEN
      PERFORM 1 FROM public.dtr_entries WHERE detachment_id = p_detachment_id AND work_date = p_work_date FOR NO KEY UPDATE NOWAIT;
    ELSE
      PERFORM 1 FROM public.dtr_entries WHERE detachment_id = p_detachment_id AND work_date = p_work_date FOR NO KEY UPDATE;
    END IF;

    -- NULL = nothing authorized that day (don't judge); 0 = a real requirement of zero (a temporary reduction took it there) - see 20260924150000.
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
  EXCEPTION WHEN lock_not_available THEN
    -- the subtransaction is rolled back: the advisory key and the sibling row locks it got are released. Only 55P03 is caught.
    PERFORM set_config('ew.dtr_flags_defer', 'on', true);
    RETURN false;
  END;
  RETURN true;
END;
$function$;

-- 3. The public recompute: the same signature as ever, now a wrapper. A deferral leaves exactly one ticket.
CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT public.recompute_dtr_flags_try(p_detachment_id, p_work_date) THEN
    INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES (p_detachment_id, p_work_date);
  END IF;
END;
$function$;

-- 4. The trigger function: NEW, then the OLD key when the site or the date changed, and the OLD key of a DELETE. A deferral enqueues and keeps the writer's own cell's per-row flag exact.
CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_keep_dup boolean;
  v_moved_off boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.detachment_id IS NOT NULL AND OLD.work_date IS NOT NULL
       AND NOT public.recompute_dtr_flags_try(OLD.detachment_id, OLD.work_date) THEN
      INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES (OLD.detachment_id, OLD.work_date);
    END IF;
    RETURN OLD;
  END IF;

  -- a cell at a NULL site (it left a site for none, a no-post Day-Off, or a later edit of such a cell): nothing to count, but its own per-row flag must be judged now (never a duplicate at no site)
  v_moved_off := NEW.detachment_id IS NULL;
  -- C1 refinement: an existing duplicate_soundoff survives a deferral only on a still-present row at the SAME non-NULL site and date; the queue decides it
  v_keep_dup := TG_OP = 'UPDATE' AND NEW.detachment_id IS NOT NULL AND (OLD.detachment_id, OLD.work_date) IS NOT DISTINCT FROM (NEW.detachment_id, NEW.work_date);

  IF v_moved_off OR (NEW.detachment_id IS NOT NULL AND NEW.work_date IS NOT NULL AND NOT public.recompute_dtr_flags_try(NEW.detachment_id, NEW.work_date)) THEN
    IF NOT v_moved_off THEN
      INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES (NEW.detachment_id, NEW.work_date);
    END IF;
    UPDATE public.dtr_entries d
    SET flag_type = CASE
      WHEN v_keep_dup AND d.status = 'present' AND d.flag_type = 'duplicate_soundoff' THEN 'duplicate_soundoff'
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
    WHERE d.id = NEW.id;
  END IF;

  -- #3014 + C1: the site-date the cell LEFT (another site or another date) is recomputed too
  IF TG_OP = 'UPDATE' AND OLD.detachment_id IS NOT NULL AND OLD.work_date IS NOT NULL
     AND (OLD.detachment_id, OLD.work_date) IS DISTINCT FROM (NEW.detachment_id, NEW.work_date)
     AND NOT public.recompute_dtr_flags_try(OLD.detachment_id, OLD.work_date) THEN
    INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES (OLD.detachment_id, OLD.work_date);
  END IF;
  RETURN NEW;
END;
$function$;

-- 5. The drain.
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
  v_i    int;
  v_ok   boolean;
  v_err  boolean;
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

  -- delete exactly the claimed ids, grouped per key (the ticket of a key that is claimed twice collapses into one)
  WITH d AS (DELETE FROM public.dtr_flags_dirty WHERE id = ANY (v_ids) RETURNING id, detachment_id, work_date, first_queued_at, next_attempt_at, attempts),
       g AS (SELECT detachment_id, work_date, min(first_queued_at) AS fq, max(attempts) AS att, min(next_attempt_at) AS na, min(id) AS mid FROM d GROUP BY detachment_id, work_date)
  SELECT array_agg(detachment_id ORDER BY na, mid), array_agg(work_date ORDER BY na, mid), array_agg(fq ORDER BY na, mid), array_agg(na ORDER BY na, mid), array_agg(att ORDER BY na, mid)
    INTO v_d, v_w, v_fq, v_na, v_att FROM g;

  FOR v_i IN 1 .. cardinality(v_d) LOOP
    -- one deferral (a held site-date, 200 ms spent) ends the drain's waiting: this transaction still holds the row locks of the keys it repaired, so a second wait could keep a foreground save of that
    -- day past its statement_timeout. The keys not tried yet go back UNCHANGED (age, attempts and due time kept; no backoff penalty): the next drain, a minute later, takes them.
    -- The same applies once 1 s has passed since the drain started (many waits that each end just under 200 ms, or errors after a wait, never set v_stop but still add up while those locks are held).
    IF v_stop OR clock_timestamp() - v_t0 > interval '1 second' THEN
      INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at, attempts)
      VALUES (v_d[v_i], v_w[v_i], v_fq[v_i], v_na[v_i], v_att[v_i]);
      CONTINUE;
    END IF;
    v_err := false;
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
      PERFORM set_config('ew.dtr_flags_rows_held', 'off', true);
      v_ok := false;
      v_err := true;
      RAISE WARNING 'drain_dtr_flags_dirty: a site-date recompute failed (SQLSTATE %)', SQLSTATE;
    END;
    IF v_ok THEN
      v_done := v_done + 1;
    ELSE
      -- a deferral (not an error, which costs no wait) spent the budget: stop trying further keys
      v_stop := NOT v_err;
      -- ONE replacement ticket, the first-dirty age kept, retry pushed back so a failing key cannot starve the healthy ones
      INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at, attempts)
      VALUES (v_d[v_i], v_w[v_i], v_fq[v_i], now() + make_interval(secs => least(600, 30 * power(2, least(v_att[v_i] + 1, 5)))), v_att[v_i] + 1);
    END IF;
  END LOOP;
  PERFORM set_config('ew.dtr_flags_defer', 'off', true);
  PERFORM set_config('ew.dtr_flags_rows_held', 'off', true);
  RETURN v_done;
END;
$function$;
-- END DTR FLAGS RESTATED

REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags_try(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags_try(uuid, date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() TO service_role;
REVOKE EXECUTE ON FUNCTION public.drain_dtr_flags_dirty(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.drain_dtr_flags_dirty(integer) TO service_role;

-- 6. The trigger also fires when only the date changes and after a delete (CREATE OR REPLACE: no drop, no gap).
CREATE OR REPLACE TRIGGER trg_dtr_recompute_flags
  AFTER INSERT OR DELETE OR UPDATE OF time_in, time_out, hours_worked, hours_rendered, status, is_extension, is_undertime, detachment_id, work_date
  ON public.dtr_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_recompute_dtr_flags();

-- 7. The drain job (every minute; cron.schedule upserts by job name, so a re-apply is idempotent). It runs as the job's role with no JWT: the drain only writes flag_type.
select cron.schedule('dtr-flags-drain', '* * * * *', $cron$ SELECT public.drain_dtr_flags_dirty() $cron$);

-- 8. Postconditions (catalog proof).
do $post$
declare
  v_src  text;
  v_def  boolean;
  v_cfg  text[];
  v_problems text[] := '{}';
  v_fn   text;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.recompute_dtr_flags_try(uuid, date)'::regprocedure;
  if strpos(v_src, 'transaction_isolation') = 0 or strpos(v_src, 'dtr_flags_isolation') = 0
     or strpos(v_src, 'ew.dtr_flags_defer') = 0
     or strpos(v_src, 'transaction_isolation') > strpos(v_src, 'pg_advisory_xact_lock')
     or strpos(v_src, 'ew.dtr_flags_defer') > strpos(v_src, 'pg_advisory_xact_lock')
     or strpos(v_src, 'pg_advisory_xact_lock(hashtextextended(''dtr_flags:''') = 0
     or strpos(v_src, 'to_char(p_work_date::timestamp, ''YYYY-MM-DD''), 0)') = 0
     or strpos(v_src, 'p_work_date::text') > 0
     or strpos(v_src, 'FOR NO KEY UPDATE;') <= strpos(v_src, 'pg_advisory_xact_lock')
     or strpos(v_src, 'FOR NO KEY UPDATE;') > strpos(v_src, 'SELECT COUNT(*) INTO v_present_count')
     or strpos(v_src, 'EXCEPTION WHEN lock_not_available THEN') = 0
     or strpos(v_src, 'ew.dtr_flags_rows_held') = 0 or strpos(v_src, 'FOR NO KEY UPDATE NOWAIT;') = 0
     or strpos(v_src, 'WHEN OTHERS') > 0
     or strpos(v_src, 'dtr_flags_dirty') > 0 then
    v_problems := array_append(v_problems, 'recompute_dtr_flags_try must refuse non-READ COMMITTED, honour the transaction budget, then take the site-date key and the cells'' FOR NO KEY UPDATE before it counts, catch only lock_not_available and never enqueue');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=public', 'lock_timeout=200ms'] then
    v_problems := array_append(v_problems, format('recompute_dtr_flags_try lost its definer / search_path / lock_timeout pins (proconfig %s)', v_cfg));
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.recompute_dtr_flags(uuid, date)'::regprocedure;
  if strpos(v_src, 'recompute_dtr_flags_try(p_detachment_id, p_work_date)') = 0 or strpos(v_src, 'INSERT INTO public.dtr_flags_dirty') = 0 or strpos(v_src, 'pg_advisory_xact_lock') > 0 then
    v_problems := array_append(v_problems, 'recompute_dtr_flags is not the _try wrapper that leaves one ticket on a deferral');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('recompute_dtr_flags lost its definer / search_path pins (proconfig %s)', v_cfg));
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.trg_recompute_dtr_flags()'::regprocedure;
  if strpos(v_src, 'TG_OP = ''DELETE''') = 0 or strpos(v_src, 'recompute_dtr_flags_try(OLD.detachment_id, OLD.work_date)') = 0
     or strpos(v_src, '(OLD.detachment_id, OLD.work_date) IS DISTINCT FROM (NEW.detachment_id, NEW.work_date)') = 0
     or strpos(v_src, 'WHERE d.id = NEW.id') = 0 then
    v_problems := array_append(v_problems, 'the trigger function does not handle DELETE, a site-or-date move and the writer''s own cell on a deferral');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('the trigger function lost its definer / search_path pins (proconfig %s)', v_cfg));
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.drain_dtr_flags_dirty(integer)'::regprocedure;
  if strpos(v_src, 'pg_try_advisory_xact_lock') = 0 or strpos(v_src, 'FOR UPDATE SKIP LOCKED') = 0 or strpos(v_src, 'next_attempt_at <= now()') = 0
     or strpos(v_src, 'DELETE FROM public.dtr_flags_dirty WHERE id = ANY') = 0 or strpos(v_src, 'EXCEPTION WHEN OTHERS') = 0
     or strpos(v_src, 'LOCK TABLE public.dtr_entries IN ROW SHARE MODE NOWAIT') = 0 or strpos(v_src, 'ew.dtr_flags_rows_held') = 0 then
    v_problems := array_append(v_problems, 'drain_dtr_flags_dirty does not claim due ticket ids with SKIP LOCKED under a try-lock, delete exactly them and re-queue a failing key');
  end if;
  if v_def is not true or v_cfg is distinct from array['search_path=public'] then
    v_problems := array_append(v_problems, format('drain_dtr_flags_dirty lost its definer / search_path pins (proconfig %s)', v_cfg));
  end if;

  foreach v_fn in array array['public.trg_recompute_dtr_flags()', 'public.recompute_dtr_flags(uuid, date)', 'public.recompute_dtr_flags_try(uuid, date)', 'public.drain_dtr_flags_dirty(integer)'] loop
    if has_function_privilege('authenticated', v_fn, 'EXECUTE') or has_function_privilege('anon', v_fn, 'EXECUTE') or has_function_privilege('public', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, v_fn || ' is executable by a session role or PUBLIC');
    end if;
    if not has_function_privilege('service_role', v_fn, 'EXECUTE') then
      v_problems := array_append(v_problems, v_fn || ' lost its service_role grant');
    end if;
  end loop;

  if not (select c.relrowsecurity from pg_class c where c.oid = 'public.dtr_flags_dirty'::regclass)
     or exists (select 1 from pg_policy p where p.polrelid = 'public.dtr_flags_dirty'::regclass)
     or has_table_privilege('authenticated', 'public.dtr_flags_dirty', 'SELECT, INSERT, UPDATE, DELETE')
     or has_table_privilege('anon', 'public.dtr_flags_dirty', 'SELECT, INSERT, UPDATE, DELETE')
     or has_table_privilege('authenticated', 'public.dtr_flags_dirty', 'SELECT') or has_table_privilege('authenticated', 'public.dtr_flags_dirty', 'INSERT')
     or has_table_privilege('anon', 'public.dtr_flags_dirty', 'SELECT') or has_table_privilege('anon', 'public.dtr_flags_dirty', 'INSERT')
     or not has_table_privilege('service_role', 'public.dtr_flags_dirty', 'SELECT') then
    v_problems := array_append(v_problems, 'dtr_flags_dirty must have RLS on, no policies, no anon / authenticated privilege, and service_role access');
  end if;

  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.dtr_entries'::regclass and t.tgname = 'trg_dtr_recompute_flags' and t.tgenabled = 'O' and not t.tgisinternal
                   and t.tgfoid = 'public.trg_recompute_dtr_flags()'::regprocedure
                   and pg_get_triggerdef(t.oid) like '%DELETE%' and pg_get_triggerdef(t.oid) like '%UPDATE OF %detachment_id%work_date%') then
    v_problems := array_append(v_problems, 'trigger trg_dtr_recompute_flags is missing, disabled or does not fire on DELETE and on work_date');
  end if;
  if (select count(*) from cron.job where jobname = 'dtr-flags-drain' and schedule = '* * * * *' and command like '%public.drain_dtr_flags_dirty()%' and active) <> 1 then
    v_problems := array_append(v_problems, 'there is not exactly one active cron job dtr-flags-drain running the drain every minute');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dtr_flags_wait_then_queue postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
