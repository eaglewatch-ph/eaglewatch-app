-- The nightly day-off auto-return, part A of the follow-ups to #2658 (issues #2571 and #2663; the dispatcher and the wrapper fix prepare #2648).
--
-- #2571, ONE LOCKED ROW ROLLED BACK THE WHOLE NIGHT. cron_materialize_due_requests is one transaction. Its lock waits (a guard, a request, the target store at the
-- closed-store helper's own 5 s, the submitter's auth.users row through the movement FK, the audit / holds / deferral inserts, the start-of-run cleanups) were bound
-- only by the connection default, which ties with the 8 s statement_timeout: 57014 query_canceled fires first, is not caught, and the whole run (every
-- materialization and every return) rolls back. Now: a run lock (an overlapping call is a no-op), lock_timeout 1 s, a 6 s run cap after which the rest waits for the
-- next night, per-item pre-locks in the order materialize_one_request takes them (guard, request, store, submitter) with a busy-row memo so one contended row is
-- waited for once, NOWAIT / SKIP LOCKED forms for every other statement, per-item blocked passes re-validated under their locks, and guard_request_cron_retries:
-- an owner-only breadcrumb (bound to the facts of one leave) that keeps an item that lost its lock selectable past its window, silently.
-- #2663: an older request's return ended a LATER, still-running standalone day-off of the same type (a movement onto an unchanged status writes no ledger row, so
-- the older row stayed live and the #2658 lender join still matched). The locked recheck of the return loop now skips (silently, with a retry row) while a canonical
-- started same-type movement newer than the request is still inside its type window.
-- #2648 (prepared here, nothing else changes): licence_dayoff_return_grant is the one dispatcher for the return's proof. Its two arms of #2658 (the request's own live ledger
-- row, the lender's) are moved into it verbatim; it takes a fixed mode ('nightly' | 'undo') chosen by the owner-code caller, never by a label. licence_dayoff_chain_proof
-- (K2) and licence_dayoff_record_proof (K3) are stubs here (NULL / false) so a later migration replaces one small function. licence_note_applied_op no longer lets a
-- caller name a REQUEST on a ledger row: after this only owner code (materialize_one_request through the core) can, which keeps "the row names request R" meaning
-- "materialize_one_request posted R" for rows written from now on.
-- STILL HELD on purpose (fail closed, unchanged): a mixed-type chain (swap then consecutive), a day-off posted by a movement / HR then B, and a real undo or cancel of such
-- a B in enforce with an expired licence (licence_unprovable) (issue #2648, later migrations).
--
-- Deviations from the plan note, by design: two extra owner-only predicate / writer functions (guard_request_cron_retry_ok, guard_request_cron_retry_write) so the bound-retry
-- predicate and the one-statement retry upsert are written once instead of a dozen times inside the cron; a nullable approved_at on guard_request_materialize_deferrals,
-- so a deferral row (like a retry row) belongs to the approval the item was selected with (no backfill: the migration refuses to apply while an unstamped deferral of an approved request exists), and a nullable status_seen on guard_request_licence_holds, so a return hold
-- belongs to the leave it was written for (the guard's status-audit position, like a retry row).
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): CREATE OR REPLACE the #2658 cron body (md5 db033c46a9775d83394e4dc262e4dfad, SET search_path only)
-- and F's wrapper (4bf0d907c3b286ee9ab977827a892e65), DROP the six new functions, DROP TABLE guard_request_cron_retries, ALTER TABLE guard_request_materialize_deferrals DROP COLUMN approved_at, ALTER TABLE guard_request_licence_holds DROP COLUMN status_seen.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the two replaced functions are exactly the bodies this
-- migration was written against (or the bodies this file writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_bounded_locks$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('cron_materialize_due_requests', 'db033c46a9775d83394e4dc262e4dfad', 'e9b03b7ca4367eeb7fab8986ea564515'),
    ('licence_note_applied_op',       '4bf0d907c3b286ee9ab977827a892e65', '010efbeacfc5c81e8c2b5434d627b27b')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_return_bounded_locks: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_return_bounded_locks: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_dayoff_bounded_locks$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. guard_request_cron_retries (owner-only) and its two helpers
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_request_cron_retries (
  request_id   uuid        NOT NULL,   -- no foreign key on purpose: the write must never wait on the request row it just failed to lock
  kind         text        NOT NULL CHECK (kind IN ('materialize', 'return')),
  reason       text        NOT NULL CHECK (reason IN ('busy', 'later_movement', 'same_txn')),
  guard_id     uuid        NOT NULL,   -- binding: the facts of the leave the row was written for
  request_type text        NOT NULL,
  start_date   date        NOT NULL,
  movement_id  uuid,                   -- 'return': guard_requests.materialized_movement_id at write; 'materialize': NULL
  approved_at  timestamptz,            -- 'materialize': guard_requests.approved_at at write
  status_seen  bigint      NOT NULL,   -- max(employees_status_audit.id) of the guard at write (0 when none)
  first_at     timestamptz NOT NULL DEFAULT now(),
  last_at      timestamptz NOT NULL DEFAULT now(),
  retry_count  integer     NOT NULL DEFAULT 1,
  PRIMARY KEY (request_id, kind)
);
ALTER TABLE public.guard_request_cron_retries ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: guard_request_cron_retries: no role holds any privilege and there is no policy; a row keeps a request selectable for the nightly materialize / return after it lost a lock, so it is written and read only by the SECURITY DEFINER cron_materialize_due_requests (owner) and its two helpers, one run at a time (run lock).
REVOKE ALL ON public.guard_request_cron_retries FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.guard_request_cron_retries IS 'Owner-only silent retry rows of the nightly materialize / day-off return (#2571, #2663): an item that lost a lock, or whose return was skipped for a later running movement, stays selectable past its window while the row still describes the same leave (guard, type, start date, movement or approval stamp, and no status change of the guard since). Written and read only by cron_materialize_due_requests (run lock: one writer). No event, hold or notice.';

-- (R1-B4 / R1-B5) a deferral row is bound to the approval stamp the item was SELECTED with, like a 'materialize' retry row: only a row whose stamp equals the request's
-- current approved_at (null-safe) keeps it selectable past its window, so a request undone and re-approved never inherits the old approval's row. Nullable: the rows
-- the new code writes always carry the stamp of their request (a request with a NULL approved_at gets a NULL stamp, which matches it). There is NO backfill: transaction-start
-- timestamps cannot tell which approval a row written before this migration belongs to, so the guard below refuses to apply while such a row of a still-approved, unmaterialized request exists. A row clears only when its request materializes, is cancelled or un-approved (a transfer's row does not clear by itself).
ALTER TABLE public.guard_request_materialize_deferrals ADD COLUMN IF NOT EXISTS approved_at timestamptz;
-- replay-ok: reads the owner-only deferral table of this repo's own migrations; a from-zero replay has no rows and passes. The ALTER above holds ACCESS EXCLUSIVE on the table until
-- the end of this transaction, so the count is of a settled table. False again on a re-run after deploy: the new code stamps every row it writes.
DO $guard_dayoff_deferral_stamps$
DECLARE
  v_n bigint;
BEGIN
  SELECT count(*) INTO v_n
  FROM   public.guard_request_materialize_deferrals d
  JOIN   public.guard_requests gr ON gr.id = d.request_id
  WHERE  d.approved_at IS NULL AND gr.approved_at IS NOT NULL
  AND    gr.status = 'approved' AND gr.materialized_movement_id IS NULL;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'guard_request_materialize_deferrals holds % unstamped deferral row(s) of approved, unmaterialized requests; each clears only when its request materializes or is cancelled or un-approved (a transfer''s row does not clear by itself)', v_n;
  END IF;
END
$guard_dayoff_deferral_stamps$;
-- (R2-B3) a 'return' hold remembers max(employees_status_audit.id) of the guard when it was written: a later status change is then told by id, not by a transaction-start
-- timestamp (an HR transaction opened before the cron can stamp later changes earlier than the hold). Nullable: a hold without it keeps the timestamp rule.
ALTER TABLE public.guard_request_licence_holds ADD COLUMN IF NOT EXISTS status_seen bigint;

-- RETRY_OK: the row admits its request only while it still describes the same leave.
CREATE OR REPLACE FUNCTION public.guard_request_cron_retry_ok(p_request_id uuid, p_kind text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM   public.guard_request_cron_retries rt
    JOIN   public.guard_requests gr ON gr.id = rt.request_id
    WHERE  rt.request_id = p_request_id AND rt.kind = p_kind
    AND    gr.status = 'approved'
    AND    rt.guard_id = gr.subject_guard_id AND rt.request_type = gr.request_type AND rt.start_date = gr.start_date
    AND    CASE rt.kind
             WHEN 'return' THEN rt.movement_id IS NOT NULL AND rt.movement_id = gr.materialized_movement_id
                                -- ANY status change of the guard since the row was written (away and back included) ends it
                                AND NOT EXISTS (SELECT 1 FROM public.employees_status_audit a WHERE a.employee_id = rt.guard_id AND a.id > rt.status_seen)
             ELSE rt.approved_at IS NOT DISTINCT FROM gr.approved_at AND gr.materialized_movement_id IS NULL
           END);
$function$;

-- One statement that cannot fail on a vanished or changed request: nothing is written unless the request still has the facts the item was read with (a 'materialize' row:
-- the very approval stamp the item was selected with, p_approved_at, never the request's current one). Never waits
-- (no lock, no foreign key), never aborts the run (a LOG line instead).
CREATE OR REPLACE FUNCTION public.guard_request_cron_retry_write(
  p_request_id uuid, p_kind text, p_reason text, p_guard_id uuid, p_type text, p_start date, p_movement_id uuid, p_status_seen bigint, p_approved_at timestamptz DEFAULT NULL)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO public.guard_request_cron_retries (request_id, kind, reason, guard_id, request_type, start_date, movement_id, approved_at, status_seen)
  SELECT gr.id, p_kind, p_reason, gr.subject_guard_id, gr.request_type, gr.start_date,
         CASE WHEN p_kind = 'return' THEN gr.materialized_movement_id END,
         CASE WHEN p_kind = 'materialize' THEN gr.approved_at END,
         COALESCE(p_status_seen, 0)
  FROM   public.guard_requests gr
  WHERE  gr.id = p_request_id AND gr.status = 'approved'
  AND    gr.subject_guard_id = p_guard_id AND gr.request_type = p_type AND gr.start_date = p_start
  AND    (   (p_kind = 'return'      AND gr.materialized_movement_id IS NOT NULL AND gr.materialized_movement_id = p_movement_id)
          OR (p_kind = 'materialize' AND gr.materialized_movement_id IS NULL AND gr.approved_at IS NOT DISTINCT FROM p_approved_at))
  ON CONFLICT (request_id, kind) DO UPDATE
    SET reason = EXCLUDED.reason, guard_id = EXCLUDED.guard_id, request_type = EXCLUDED.request_type, start_date = EXCLUDED.start_date,
        movement_id = EXCLUDED.movement_id, approved_at = EXCLUDED.approved_at, status_seen = EXCLUDED.status_seen,
        last_at = now(), retry_count = public.guard_request_cron_retries.retry_count + 1
  RETURNING retry_count INTO v_count;
  IF v_count IS NULL THEN
    RAISE LOG 'cron_materialize_due_requests: retry row of request % not written (the request changed)', p_request_id;
    RETURN false;
  END IF;
  RAISE LOG 'cron_materialize_due_requests: retry row of request % written (kind %, reason %, retry_count %)', p_request_id, p_kind, p_reason, v_count;
  RETURN true;
EXCEPTION
  WHEN query_canceled THEN
    RAISE;
  WHEN OTHERS THEN
    RAISE LOG 'cron_materialize_due_requests: retry row of request % not written (SQLSTATE %)', p_request_id, SQLSTATE;
    RETURN false;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. licence_note_applied_op: a caller can no longer name a REQUEST on a ledger row (only owner code can, through the core)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_note_applied_op(p_movement_id uuid, p_request_id uuid, p_employee_id uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_user() OR NOT (SELECT public.is_admin_tier()) THEN
    RETURN;
  END IF;
  -- #2648 K0: a request id on a ledger row means materialize_one_request posted that request (through the owner core); every caller of this wrapper passes NULL
  IF p_request_id IS NOT NULL THEN
    RETURN;
  END IF;
  PERFORM public.licence_note_applied_op_core(p_movement_id, p_request_id, p_employee_id);
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. OWN, the two proof stubs and the dispatcher (all owner-only)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- OWN(R): true when no newer approved, materialized day-off request of that guard (and, with p_with_movements, no later applied same-type movement) owns the status.
CREATE OR REPLACE FUNCTION public.licence_dayoff_owns_status(p_request_id uuid, p_employee_id uuid, p_with_movements boolean)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT NOT EXISTS (
           SELECT 1 FROM public.guard_requests r
           JOIN   public.guard_requests n ON n.subject_guard_id = p_employee_id AND n.id <> r.id
                                         AND n.request_type IN ('swap_day_off', 'consecutive_day_off')
                                         AND n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
                                         AND (n.start_date, n.id) > (r.start_date, r.id)
           WHERE  r.id = p_request_id)
     AND (NOT COALESCE(p_with_movements, false) OR NOT EXISTS (
           SELECT 1 FROM public.guard_requests r
           JOIN   public.guard_movement_reports mv ON mv.guard_id = p_employee_id AND mv.movement_type = r.request_type
                                                  AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn') AND mv.duplicate_of IS NULL
                                                  AND mv.effective_date > r.start_date
           WHERE  r.id = p_request_id));
$function$;

-- K2 (mixed-type chain): 'ok' | 'defer' | NULL. Stub until the chain migration replaces it.
CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT NULL::text;
$function$;

-- K3 (owner-stamped status-change record): stub until the record migration replaces it.
CREATE OR REPLACE FUNCTION public.licence_dayoff_record_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT false;
$function$;

-- The dispatcher: 'ok' (the write is not a posting, or a reversal grant was issued) | 'unproven' (none; report mode wrote ONE label) | 'defer' (K2 asks to wait a night).
-- p_mode is chosen by the owner-code caller ('nightly' | 'undo'); p_label is only the text written to the grant's path column.
CREATE OR REPLACE FUNCTION public.licence_dayoff_return_grant(
  p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_mode text, p_label text, p_actor uuid)
 RETURNS text
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_undo boolean;
  v_cs   text;
  v_cd   uuid;
  c      record;
  v_res  text;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('nightly', 'undo') THEN
    RAISE EXCEPTION 'licence_dayoff_return_grant: mode must be nightly or undo' USING ERRCODE = '22023';
  END IF;
  v_undo := p_mode = 'undo';
  -- 1. the guard, then the request (both FOR NO KEY UPDATE: already held on both paths; guard -> request, as materialize_one_request)
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_employee_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN 'unproven';
  END IF;
  PERFORM 1 FROM public.guard_requests g WHERE g.id = p_request_id FOR NO KEY UPDATE;
  -- 2. not a posting: nothing to authorise (the core's own first check)
  IF NOT public.licence_is_posting(v_cs, v_cd, 'on_duty', p_new_det, false) THEN
    RETURN 'ok';
  END IF;
  -- 3. K0 (the request's own live row) and 4. K1 (the lender: #2658's join, moved verbatim). Each candidate must pass the core's exact inverse predicate (F:371-376);
  -- the core is then called once, for that request, and issues the grant. K1 on the undo path also needs OWN(R, true).
  FOR c IN
    SELECT 0 AS ord, l.request_id, l.applied_status, l.applied_detachment_id, l.prior_status, l.prior_detachment_id
    FROM   public.licence_applied_ops l
    WHERE  l.employee_id = p_employee_id AND l.superseded_at IS NULL AND l.request_id = p_request_id
    UNION ALL
    SELECT 1, l.request_id, l.applied_status, l.applied_detachment_id, l.prior_status, l.prior_detachment_id
    FROM   public.guard_request_postings p
    JOIN   public.guard_requests m          ON m.id = p.request_id
    JOIN   public.guard_movement_reports mv ON mv.id = p.movement_id
    JOIN   public.licence_applied_ops l     ON l.id = p.ledger_op_id
    JOIN   public.guard_request_postings q  ON q.request_id = l.request_id AND q.movement_id = l.movement_id
                                           AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
    JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id
    WHERE  p.request_id = p_request_id
    AND    l.employee_id = p_employee_id AND l.superseded_at IS NULL
    AND    p.employee_id = p_employee_id AND m.subject_guard_id = p_employee_id
    AND    m.materialized_movement_id = p.movement_id
    AND    m.request_type = p.request_type AND m.start_date = p.start_date
    AND    mv.guard_id = p_employee_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
    -- (R1-B2) the CURRENT state of both movements, not only the posting rows
    AND    lmv.guard_id = p_employee_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
    ORDER BY 1
  LOOP
    IF c.applied_status IS NOT DISTINCT FROM v_cs AND c.applied_detachment_id IS NOT DISTINCT FROM v_cd
       AND 'on_duty' IS NOT DISTINCT FROM c.prior_status
       AND (   p_new_det IS NOT DISTINCT FROM c.prior_detachment_id
            OR (p_new_det IS NULL AND public.gm_closed_store_conflict(v_cs, v_cd, c.prior_status, c.prior_detachment_id, false) IS NOT NULL)
            OR (p_new_det IS NULL AND public.is_permanent_out_status(c.applied_status)))
       AND (c.ord = 0 OR NOT v_undo OR public.licence_dayoff_owns_status(p_request_id, p_employee_id, true))
    THEN
      -- the core re-checks the same predicate and issues the grant (the volatile call is its own statement, never inside the condition above)
      IF public.licence_grant_reversal_core(NULL, c.request_id, p_employee_id, 'on_duty', p_new_det, p_label, p_actor) THEN
        RETURN 'ok';
      END IF;
    END IF;
  END LOOP;
  -- 5. K2 (a chain proof; PR-B)
  v_res := public.licence_dayoff_chain_proof(p_request_id, p_employee_id, p_new_det, v_undo);
  IF v_res = 'ok' THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path, actor_id)
    VALUES ('reversal', p_employee_id, 'on_duty', p_new_det, p_label, p_actor);
    RETURN 'ok';
  ELSIF v_res = 'defer' THEN
    RETURN 'defer';
  END IF;
  -- 6. K3 (the status-change record; PR-C)
  IF public.licence_dayoff_record_proof(p_request_id, p_employee_id, p_new_det, v_undo) THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path, actor_id)
    VALUES ('reversal', p_employee_id, 'on_duty', p_new_det, p_label, p_actor);
    RETURN 'ok';
  END IF;
  -- 7. unproven: in report mode ONE label names the path (enforce: the caller's UPDATE is refused EWL01)
  IF public.licence_posting_mode() = 'report' THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path)
    VALUES ('label', p_employee_id, 'on_duty', p_new_det, p_label);
  END IF;
  RETURN 'unproven';
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. cron_materialize_due_requests: the #2658 body + the bounded waits (#2571) + the later-movement skip (#2663) + the dispatcher
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)
 RETURNS TABLE(out_event text, out_request_id uuid, out_guard_status text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
 SET lock_timeout TO '1s'
AS $function$
DECLARE
  v_today          date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday      date := v_today - 1;
  v_two_days_ago   date := v_today - 2;
  v_catchup_start  date := v_today - 3;
  -- the oldest start_date a DEFERRED swap / consecutive day-off may still be applied for: the first day of its auto-return window below
  v_swap_floor     date := v_today - 4;
  v_consec_floor   date := v_today - 5;
  v_emit           boolean := COALESCE(p_emit_store_closed, false);
  v_rows           integer;
  v_code           text;
  v_cap            timestamptz;
  v_stage          text;
  v_busy_guards    uuid[] := '{}';
  v_busy_stores    uuid[] := '{}';   -- stores whose FOR KEY SHARE (the weakest lock: nothing can pass it) timed out
  v_busy_stores_sh uuid[] := '{}';   -- stores whose FOR SHARE (a transfer's closed-store check) timed out: a day-off's compatible FOR KEY SHARE is still tried
  v_busy_users     uuid[] := '{}';
  v_no_user_lock   boolean := false;
  v_est            text;
  v_gst            text;
  v_res            text;
  v_rstart         date;
  v_rtype          text;
  v_rmv            uuid;
  v_seen           bigint;
  r RECORD;
  c RECORD;
  tg RECORD;
BEGIN
  -- #2571 run lock: an overlapping call returns no rows and touches nothing, so this cron is the only writer of retry rows and of its own breadcrumbs (the lock is
  -- re-entrant: a second call in the same transaction still runs). A held lock is a silent no-op to the route: the morning cron-health read searches the log for this line.
  IF NOT pg_try_advisory_xact_lock(hashtext('cron_materialize_due_requests')) THEN
    RAISE LOG 'cron_materialize_due_requests: run lock held, run skipped';
    RETURN;
  END IF;
  -- run cap: every pre-lock of the materialize and return loops waits at most the time left to the cap (lock_timeout := min(1 s, remaining), 1 ms once it is spent), so the
  -- waits end by the cap (6 s) whatever the number of acquisitions of an item, and the tail keeps ~2 s of the caller's 8 s
  v_cap := clock_timestamp() + interval '6 s';

  -- Retry rows that no longer describe the same leave (or whose request is gone / not approved).
  BEGIN
    DELETE FROM public.guard_request_cron_retries rt WHERE NOT public.guard_request_cron_retry_ok(rt.request_id, rt.kind);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale retry cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Deferral rows of requests that are no longer approved or already materialized (cancelled, un-approved, filed by another caller) are
  -- stale: drop them, so a request approved again later starts clean. A row another session holds is skipped (never waited for) and goes the next run.
  BEGIN
    DELETE FROM public.guard_request_materialize_deferrals
    WHERE  ctid = ANY (ARRAY(
             SELECT df.ctid
             FROM   public.guard_request_materialize_deferrals df
             JOIN   public.guard_requests gr ON gr.id = df.request_id
             WHERE  (gr.status <> 'approved' OR gr.materialized_movement_id IS NOT NULL OR df.approved_at IS DISTINCT FROM gr.approved_at)
             FOR UPDATE OF df SKIP LOCKED));
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale deferral cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Licence holds (guard_request_licence_holds) of requests that no longer need them: the request is no longer approved; a materialize hold whose
  -- request is materialized; a return hold whose guard is no longer on that day-off status (back on duty through HR or an earlier run). Same skip rule.
  BEGIN
    DELETE FROM public.guard_request_licence_holds
    WHERE  ctid = ANY (ARRAY(
             SELECT h.ctid
             FROM   public.guard_request_licence_holds h
             JOIN   public.guard_requests gr ON gr.id = h.request_id
             WHERE  (gr.status <> 'approved'
                    OR (h.kind = 'materialize' AND gr.materialized_movement_id IS NOT NULL)
                    OR (h.kind = 'materialize' AND gr.start_date < v_catchup_start AND NOT (CASE gr.request_type
                            WHEN 'transfer'            THEN true
                            WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                            WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                            WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                            ELSE false
                          END))
                    OR (h.kind = 'return' AND NOT EXISTS (
                          SELECT 1 FROM public.employees e
                          WHERE  e.id = gr.subject_guard_id
                          AND    e.status = gr.request_type))
                    -- (R1-B3) a status change of the guard since the hold was last written ended that leave (an away-and-back to the same day-off is a new one)
                    OR (h.kind = 'return' AND EXISTS (
                          SELECT 1 FROM public.employees_status_audit a
                          WHERE  a.employee_id = gr.subject_guard_id AND (CASE WHEN h.status_seen IS NOT NULL THEN a.id > h.status_seen ELSE a.changed_at > h.last_blocked_at END))))
             FOR UPDATE OF h SKIP LOCKED));
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale licence hold cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Expired deferrals / retry rows (R2-B1): a deferred request older than the window whose period is over (see the #2579 migration header for the bounds) is
  -- NOT applied. ONE audit row (NOT EXISTS), the row deleted, one constant RAISE LOG line, no out_event. Candidates are locked FOR UPDATE / FOR KEY SHARE SKIP LOCKED:
  -- a row (or request) another session holds waits for the next run, and the audit insert's foreign key finds the request already locked by us.
  BEGIN
    WITH cand_d AS (
      SELECT df.ctid AS cid, gr.id AS rid
      FROM   public.guard_request_materialize_deferrals df
      JOIN   public.guard_requests gr ON gr.id = df.request_id
      WHERE  gr.status = 'approved'
      AND    gr.materialized_movement_id IS NULL
      AND    gr.start_date < v_catchup_start
      AND    NOT (CASE gr.request_type
                    WHEN 'transfer'            THEN true
                    WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                    WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                    WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                    ELSE false
                  END)
      FOR UPDATE OF df SKIP LOCKED FOR KEY SHARE OF gr SKIP LOCKED
    ), cand_r AS (
      SELECT rt.ctid AS cid, gr.id AS rid
      FROM   public.guard_request_cron_retries rt
      JOIN   public.guard_requests gr ON gr.id = rt.request_id
      WHERE  rt.kind = 'materialize'
      AND    gr.status = 'approved'
      AND    gr.materialized_movement_id IS NULL
      AND    gr.start_date < v_catchup_start
      AND    NOT (CASE gr.request_type
                    WHEN 'transfer'            THEN true
                    WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                    WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                    WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                    ELSE false
                  END)
      FOR UPDATE OF rt SKIP LOCKED FOR KEY SHARE OF gr SKIP LOCKED
    ), expired_d AS (
      DELETE FROM public.guard_request_materialize_deferrals df USING cand_d WHERE df.ctid = cand_d.cid RETURNING cand_d.rid AS rid
    ), expired_r AS (
      DELETE FROM public.guard_request_cron_retries rt USING cand_r WHERE rt.ctid = cand_r.cid RETURNING cand_r.rid AS rid
    ), crumbs AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization expired: period over while deferred'
      FROM   (SELECT x.rid FROM expired_d x UNION SELECT y.rid FROM expired_r y) z
      JOIN   public.guard_requests gr ON gr.id = z.rid
      WHERE  NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization expired:%'
      )
      RETURNING request_id
    )
    SELECT (SELECT count(*) FROM expired_d) + (SELECT count(*) FROM expired_r) INTO v_rows;
    IF v_rows > 0 THEN
      RAISE LOG 'cron_materialize_due_requests: deferred request(s) expired, period over (not applied)';
    END IF;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: expired-deferral pass skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Blocked materializations (guard permanently out): audit breadcrumb once per request (the NOT EXISTS guard, on its own 'guard record' prefix), and each
  -- NEWLY-breadcrumbed request comes back as a 'blocked' event exactly once: the caller notifies the filing supervisor. (#2571) One request at a time, each in its
  -- own sub-block, re-validated under its locks (guard FOR SHARE NOWAIT, then request FOR NO KEY UPDATE NOWAIT: never a wait, never a deadlock): a request
  -- another session holds gets a retry row and is judged again next run; one that changed since the discovery emits nothing.
  FOR c IN
    SELECT gr.id AS rid, gr.subject_guard_id AS gid, gr.request_type AS rtype, gr.start_date AS rstart,
           gr.approved_at AS appr,
           COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = gr.subject_guard_id), 0) AS seen
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0 WHERE d0.approved_at IS NOT DISTINCT FROM gr.approved_at
                     UNION ALL
                     SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize'
                     UNION ALL
                     SELECT t0.request_id FROM public.guard_request_cron_retries t0 WHERE t0.kind = 'materialize' AND public.guard_request_cron_retry_ok(t0.request_id, 'materialize')) df
      WHERE  df.request_id = gr.id
      AND    CASE gr.request_type
               WHEN 'transfer'            THEN true
               WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
               WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
               WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
               ELSE false
             END))
    AND    gr.materialized_movement_id IS NULL
    AND    public.is_permanent_out_status(e.status)
    AND    NOT EXISTS (
      SELECT 1 FROM public.guard_request_audit a
      WHERE  a.request_id = gr.id
      AND    a.reason LIKE 'materialization blocked: guard record%'
    )
    ORDER BY gr.id
  LOOP
    BEGIN
      IF clock_timestamp() >= v_cap THEN
        RAISE LOG 'cron_materialize_due_requests: run budget spent (#2571), blocked pass left for the next run';
        RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'cron budget spent';
      END IF;
      PERFORM 1 FROM public.employees e1 WHERE e1.id = c.gid FOR SHARE NOWAIT;
      PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = c.rid FOR NO KEY UPDATE NOWAIT;
      -- the full eligibility, re-read under the locks
      SELECT e.status, gr.status INTO v_est, v_gst
      FROM   public.guard_requests gr
      JOIN   public.employees e ON e.id = gr.subject_guard_id
      WHERE  gr.id = c.rid
      AND    gr.status = 'approved'
      AND    gr.start_date <= v_today
      AND    (gr.start_date >= v_catchup_start OR EXISTS (
        SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0 WHERE d0.approved_at IS NOT DISTINCT FROM gr.approved_at
                       UNION ALL
                       SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize'
                       UNION ALL
                       SELECT t0.request_id FROM public.guard_request_cron_retries t0 WHERE t0.kind = 'materialize' AND public.guard_request_cron_retry_ok(t0.request_id, 'materialize')) df
        WHERE  df.request_id = gr.id
        AND    CASE gr.request_type
                 WHEN 'transfer'            THEN true
                 WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                 WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                 WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                 ELSE false
               END))
      AND    gr.materialized_movement_id IS NULL
      AND    public.is_permanent_out_status(e.status)
      AND    NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization blocked: guard record%'
      );
      IF NOT FOUND THEN
        CONTINUE;   -- changed since the discovery: nothing emitted
      END IF;
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (c.rid, v_gst, v_gst, NULL, 'cron', format('materialization blocked: guard record is %s (permanently out)', v_est));
      DELETE FROM public.guard_request_cron_retries WHERE request_id = c.rid AND kind = 'materialize';
      out_event := 'blocked'; out_request_id := c.rid; out_guard_status := v_est;
      RETURN NEXT;
    EXCEPTION
      WHEN lock_not_available OR deadlock_detected THEN
        RAISE LOG 'cron_materialize_due_requests: blocked breadcrumb of request % left for the next run (SQLSTATE %)', c.rid, SQLSTATE;
        PERFORM public.guard_request_cron_retry_write(c.rid, 'materialize', 'busy', c.gid, c.rtype, c.rstart, NULL, c.seen, c.appr);
    END;
  END LOOP;

  -- Closed-target transfers (3b-1), only for the new route (p_emit_store_closed): one breadcrumb per request under its own NOT EXISTS guard (the
  -- 'target store closed' prefix; a licence or permanently-out breadcrumb does not count), each newly-breadcrumbed request returned once as 'blocked_store_closed'. With the flag off nothing is written or returned (the
  -- loop below skips them), so an old route never sees an event it cannot name and a later run with the flag on still notifies. Per item, like the pass above.
  IF v_emit THEN
    FOR c IN
      SELECT gr.id AS rid, gr.subject_guard_id AS gid, gr.request_type AS rtype, gr.start_date AS rstart,
             gr.approved_at AS appr,
             COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = gr.subject_guard_id), 0) AS seen
      FROM   public.guard_requests gr
      JOIN   public.employees e ON e.id = gr.subject_guard_id
      WHERE  gr.status = 'approved'
      AND    gr.request_type = 'transfer'
      AND    gr.start_date <= v_today
      AND    (gr.start_date >= v_catchup_start OR EXISTS (
        SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0 WHERE d0.approved_at IS NOT DISTINCT FROM gr.approved_at
                       UNION ALL
                       SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize'
                       UNION ALL
                       SELECT t0.request_id FROM public.guard_request_cron_retries t0 WHERE t0.kind = 'materialize' AND public.guard_request_cron_retry_ok(t0.request_id, 'materialize')) df
        WHERE  df.request_id = gr.id))
      AND    gr.materialized_movement_id IS NULL
      AND    NOT public.is_permanent_out_status(e.status)
      AND    public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) IS NOT NULL
      AND    NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization blocked: target store closed%'
      )
      ORDER BY gr.id
    LOOP
      BEGIN
        IF clock_timestamp() >= v_cap THEN
          RAISE LOG 'cron_materialize_due_requests: run budget spent (#2571), closed-store pass left for the next run';
          RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'cron budget spent';
        END IF;
        PERFORM 1 FROM public.employees e1 WHERE e1.id = c.gid FOR SHARE NOWAIT;
        PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = c.rid FOR NO KEY UPDATE NOWAIT;
        -- re-read under the locks (the transfer's closed target is judged without a lock: gm_closed_store_conflict(..., false))
        SELECT gr.status, d.name || ', ' || COALESCE(d.end_date::text, 'no end date') INTO v_gst, v_code
        FROM   public.guard_requests gr
        JOIN   public.employees e ON e.id = gr.subject_guard_id
        JOIN   public.detachments d ON d.id = gr.admin_assigned_detachment_id
        WHERE  gr.id = c.rid
        AND    gr.status = 'approved'
        AND    gr.request_type = 'transfer'
        AND    gr.start_date <= v_today
        AND    gr.materialized_movement_id IS NULL
        AND    NOT public.is_permanent_out_status(e.status)
        AND    public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) IS NOT NULL
        AND    NOT EXISTS (
          SELECT 1 FROM public.guard_request_audit a
          WHERE  a.request_id = gr.id
          AND    a.reason LIKE 'materialization blocked: target store closed%'
        );
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
        INSERT INTO public.guard_request_audit
          (request_id, from_status, to_status, actor_id, actor_role, reason)
        VALUES (c.rid, v_gst, v_gst, NULL, 'cron', format('materialization blocked: target store closed (%s)', v_code));
        DELETE FROM public.guard_request_cron_retries WHERE request_id = c.rid AND kind = 'materialize';
        out_event := 'blocked_store_closed'; out_request_id := c.rid; out_guard_status := NULL;
        RETURN NEXT;
      EXCEPTION
        WHEN lock_not_available OR deadlock_detected THEN
          RAISE LOG 'cron_materialize_due_requests: closed-store breadcrumb of request % left for the next run (SQLSTATE %)', c.rid, SQLSTATE;
          PERFORM public.guard_request_cron_retry_write(c.rid, 'materialize', 'busy', c.gid, c.rtype, c.rstart, NULL, c.seen, c.appr);
      END;
    END LOOP;
  END IF;

  -- Materialize approved requests due in the catch-up window (oldest first).
  -- EWT01 (terminal guard) is swallowed — the normal case is already filtered
  -- out above. A transfer onto a closed store is skipped when the flag is off or
  -- it already carries a breadcrumb; otherwise (flag on) it goes through
  -- materialize_one_request, and EWT02 — a store that closed after discovery — is
  -- breadcrumbed and reported HERE, in the same run. EWT03 (the request changed while the call waited), EWT04 / lock_not_available (a store
  -- or guard row still locked after its bound) and deadlock_detected are kept per request too (#2132): the sub-block's writes are rolled
  -- back, the request stays approved and is retried by the next run, the loop carries on. Any other error aborts the run.
  -- A deferred request has a row in guard_request_materialize_deferrals (never the audit table, which any active user can write), which
  -- keeps it eligible here (and in the two blocked passes above) after start_date has left the 3-day window while its period is not over
  -- (vacation_leave: end_date >= today; swap day-off: start_date >= today - 4; consecutive day-off: start_date >= today - 5; transfer:
  -- always), until it materializes, is cancelled / un-approved, expires or is blocked (R1-B2, R2-B1). A licence-refused request is kept eligible
  -- the same way by its 'materialize' hold (guard_request_licence_holds), NOT by a deferral row: the stuck sweep counts deferral nights.
  -- (#2571) A request that lost a lock to a holder the deferral write cannot get past is kept the same way by a 'materialize' retry row.
  -- Per item the cron pre-locks, under the 1 s bound and in the order materialize_one_request itself takes them (guard, request, the store the movement
  -- references, the submitter the movement's foreign key references), so nothing inside it waits; a row that failed once this run is remembered, and later items
  -- on it fail at once instead of waiting again.
  FOR r IN
    SELECT gr.id AS rid, gr.subject_guard_id AS gid, gr.request_type AS rtype, gr.start_date AS rstart,
           COALESCE(gr.approved_by, gr.filing_supervisor_id) AS uid,
           CASE WHEN gr.request_type = 'transfer' THEN gr.admin_assigned_detachment_id ELSE gr.detachment_id END AS sid,
           gr.approved_at AS appr,
           COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = gr.subject_guard_id), 0) AS seen
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0 WHERE d0.approved_at IS NOT DISTINCT FROM gr.approved_at
                     UNION ALL
                     SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize'
                     UNION ALL
                     SELECT t0.request_id FROM public.guard_request_cron_retries t0 WHERE t0.kind = 'materialize' AND public.guard_request_cron_retry_ok(t0.request_id, 'materialize')) df
      WHERE  df.request_id = gr.id
      AND    CASE gr.request_type
               WHEN 'transfer'            THEN true
               WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
               WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
               WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
               ELSE false
             END))
    AND    gr.materialized_movement_id IS NULL
    AND    NOT public.is_permanent_out_status(e.status)
    AND    NOT (
      gr.request_type = 'transfer'
      AND public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) IS NOT NULL
      AND (
        NOT v_emit
        OR EXISTS (
          SELECT 1 FROM public.guard_request_audit a
          WHERE  a.request_id = gr.id
          AND    a.reason LIKE 'materialization blocked: target store closed%'
        )
      )
    )
    ORDER BY gr.start_date
  LOOP
    -- run cap: past it no lock attempt WAITS any more (1 ms): an uncontended item still goes through, a contended one is deferred at once
    IF clock_timestamp() >= v_cap THEN
      PERFORM set_config('lock_timeout', '1ms', true);
    END IF;
    BEGIN
      v_stage := NULL;
      IF r.gid = ANY (v_busy_guards) OR (r.sid IS NOT NULL AND (r.sid = ANY (v_busy_stores) OR (r.rtype = 'transfer' AND r.sid = ANY (v_busy_stores_sh))))
         OR (r.uid IS NOT NULL AND r.uid = ANY (v_busy_users)) THEN
        RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'cron row already busy this run';
      END IF;
      -- (R1-B2) each acquisition below waits at most what is left of the run cap, so an item that starts just before it cannot add four full seconds
      v_stage := 'guard';
      PERFORM set_config('lock_timeout', greatest(1, least(1000, floor(extract(epoch FROM (v_cap - clock_timestamp())) * 1000)))::int::text || 'ms', true);
      PERFORM 1 FROM public.employees e1 WHERE e1.id = r.gid FOR UPDATE;
      v_stage := 'request';
      PERFORM set_config('lock_timeout', greatest(1, least(1000, floor(extract(epoch FROM (v_cap - clock_timestamp())) * 1000)))::int::text || 'ms', true);
      PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = r.rid FOR NO KEY UPDATE;
      IF r.sid IS NOT NULL THEN
        v_stage := 'store';
        PERFORM set_config('lock_timeout', greatest(1, least(1000, floor(extract(epoch FROM (v_cap - clock_timestamp())) * 1000)))::int::text || 'ms', true);
        IF r.rtype = 'transfer' THEN
          PERFORM 1 FROM public.detachments d1 WHERE d1.id = r.sid FOR SHARE;       -- the closed-store helper's own lock
        ELSE
          PERFORM 1 FROM public.detachments d1 WHERE d1.id = r.sid FOR KEY SHARE;   -- the movement's foreign key
        END IF;
      END IF;
      IF r.uid IS NOT NULL AND NOT v_no_user_lock THEN
        v_stage := 'user';
        -- a row-lock clause needs UPDATE privilege on auth.users, which the owner may lack: then the movement INSERT's foreign key takes the lock itself, under the bound
        BEGIN
          PERFORM set_config('lock_timeout', greatest(1, least(1000, floor(extract(epoch FROM (v_cap - clock_timestamp())) * 1000)))::int::text || 'ms', true);
          PERFORM 1 FROM auth.users u1 WHERE u1.id = r.uid FOR KEY SHARE;
        EXCEPTION
          WHEN insufficient_privilege THEN
            v_no_user_lock := true;
            RAISE LOG 'cron_materialize_due_requests: submitter pre-lock unavailable (insufficient privilege), falling back to the movement foreign key';
        END;
      END IF;
      v_stage := NULL;
      -- (R1-B1) the request, read again under the locks (a new snapshot): a cancel, un-approval, re-approval or admin materialization that committed while a pre-lock waited
      -- is skipped silently (materialize_one_request would raise an uncoded P0001 for a cancelled request, or return the existing movement and give a second 'materialized')
      PERFORM 1
      FROM   public.guard_requests gr
      JOIN   public.employees e ON e.id = gr.subject_guard_id
      WHERE  gr.id = r.rid AND gr.subject_guard_id = r.gid AND gr.request_type = r.rtype AND gr.approved_at IS NOT DISTINCT FROM r.appr
      AND    gr.status = 'approved'
      AND    gr.start_date <= v_today
      AND    (gr.start_date >= v_catchup_start OR EXISTS (
        SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0 WHERE d0.approved_at IS NOT DISTINCT FROM gr.approved_at
                       UNION ALL
                       SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize'
                       UNION ALL
                       SELECT t0.request_id FROM public.guard_request_cron_retries t0 WHERE t0.kind = 'materialize' AND public.guard_request_cron_retry_ok(t0.request_id, 'materialize')) df
        WHERE  df.request_id = gr.id
        AND    CASE gr.request_type
                 WHEN 'transfer'            THEN true
                 WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                 WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                 WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                 ELSE false
               END))
      AND    gr.materialized_movement_id IS NULL
      AND    NOT public.is_permanent_out_status(e.status);
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      PERFORM public.materialize_one_request(r.rid);
      DELETE FROM public.guard_request_cron_retries WHERE request_id = r.rid AND kind = 'materialize';
      out_event := 'materialized'; out_request_id := r.rid; out_guard_status := NULL;
      RETURN NEXT;
    EXCEPTION
      WHEN SQLSTATE 'EWT01' THEN
        NULL;
      WHEN SQLSTATE 'EWT02' THEN
        -- the sub-block's writes are already rolled back; the request stays approved
        IF v_emit THEN
          BEGIN
            PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = r.rid FOR KEY SHARE NOWAIT;
            INSERT INTO public.guard_request_audit
              (request_id, from_status, to_status, actor_id, actor_role, reason)
            SELECT gr.id, gr.status, gr.status, NULL, 'cron',
                   format('materialization blocked: target store closed (%s, %s)', d.name, COALESCE(d.end_date::text, 'no end date'))
            FROM   public.guard_requests gr
            JOIN   public.detachments d ON d.id = gr.admin_assigned_detachment_id
            WHERE  gr.id = r.rid
            AND    NOT EXISTS (
              SELECT 1 FROM public.guard_request_audit a
              WHERE  a.request_id = gr.id
              AND    a.reason LIKE 'materialization blocked: target store closed%'
            );
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            IF v_rows > 0 THEN
              out_event := 'blocked_store_closed'; out_request_id := r.rid; out_guard_status := NULL;
              RETURN NEXT;
            END IF;
          EXCEPTION
            WHEN lock_not_available OR deadlock_detected THEN
              RAISE LOG 'cron_materialize_due_requests: request % store-closed breadcrumb left for the next run (SQLSTATE %)', r.rid, SQLSTATE;
              PERFORM public.guard_request_cron_retry_write(r.rid, 'materialize', 'busy', r.gid, r.rtype, r.rstart, NULL, r.seen, r.appr);
          END;
        END IF;
      WHEN SQLSTATE 'EWL01' THEN
        -- the expired-licence duty block refused the posting (enforce only); the sub-block's writes are rolled back and the request stays approved.
        -- It is retried every night: a HOLD row (guard_request_licence_holds, kind 'materialize') keeps it selectable after start_date has left the
        -- 3-day window, under the deferral bounds (transfers never expire; vacation: end_date; swap day-off: -4; consecutive: -5), and remembers that
        -- the notice is still owed: the event is returned on every run until the route confirms delivery
        -- (no deferral row on purpose: guard_request_stuck_sweep counts deferral nights and would call a licence refusal a busy record). Delivery is confirmed by guard_request_licence_hold_mark_notified, so a failed fan-out is retried, not lost. ONE audit row per request for history, deduped
        -- on its own prefix (a store-closed breadcrumb neither blocks nor is blocked by it). The batch never aborts.
        BEGIN
          -- (R1-B6) the request's key is share-locked first, WITHOUT waiting: the hold insert's foreign key then cannot spend a second; failing that, a retry row below keeps the request
          PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = r.rid FOR KEY SHARE NOWAIT;
          INSERT INTO public.guard_request_licence_holds (request_id, kind, status_seen)
          SELECT gr.id, 'materialize', NULL
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          ON CONFLICT (request_id) DO UPDATE
            SET last_blocked_at = now(),
                status_seen     = EXCLUDED.status_seen,
                notified_at     = CASE WHEN public.guard_request_licence_holds.kind = EXCLUDED.kind THEN public.guard_request_licence_holds.notified_at END,
                kind            = EXCLUDED.kind;
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization blocked: licence expired'
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization blocked: licence%'
          );
          IF EXISTS (SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = r.rid AND h.kind = 'materialize' AND h.notified_at IS NULL) THEN
            out_event := 'blocked_licence'; out_request_id := r.rid; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % licence hold not written, retry row instead (SQLSTATE %)', r.rid, SQLSTATE;
            PERFORM public.guard_request_cron_retry_write(r.rid, 'materialize', 'busy', r.gid, r.rtype, r.rstart, NULL, r.seen, r.appr);
        END;
      WHEN SQLSTATE 'EWT03' OR SQLSTATE 'EWT04' OR lock_not_available OR deadlock_detected THEN
        -- the sub-block's writes are already rolled back; the request stays approved and unmaterialized, the next run retries it.
        -- One constant line: the request id and the SQLSTATE only. No out_event: the deployed route maps an unknown event to a fan-out failure.
        RAISE LOG 'cron_materialize_due_requests: request % left approved for the next run (SQLSTATE %)', r.rid, SQLSTATE;
        v_code := SQLSTATE;
        -- (#2571) a pre-lock that timed out marks its row busy for the rest of the run: later items on it fail at once instead of waiting again
        IF v_stage = 'guard' THEN v_busy_guards := array_append(v_busy_guards, r.gid);
        ELSIF v_stage = 'store' AND r.rtype = 'transfer' THEN v_busy_stores_sh := array_append(v_busy_stores_sh, r.sid);
        ELSIF v_stage = 'store' THEN v_busy_stores := array_append(v_busy_stores, r.sid);
        ELSIF v_stage = 'user' THEN v_busy_users := array_append(v_busy_users, r.uid);
        END IF;
        -- The DEFERRAL ROW (R1-B2 / R2 trust fix): it keeps a request deferred on its LAST window day eligible for the selections above
        -- after start_date has left the 3-day window. It lives in a table only this DEFINER function writes (guard_request_audit is
        -- writable by every active user and is never read for eligibility). One row per request, upserted; only while the request is still
        -- approved and unmaterialized. (#2571) ONE nested block for both writes: the request's key is share-locked first, WITHOUT waiting (a plain app UPDATE
        -- admits it; a FOR UPDATE / DELETE holder does not), and then neither foreign-key check can wait; failing that, a silent retry row (no foreign key) keeps the request.
        BEGIN
          PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = r.rid FOR KEY SHARE NOWAIT;
          -- (R1-B4) bound to the approval stamp the item was SELECTED with (written only while the request still carries it), never to a later approval
          INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate, approved_at)
          SELECT gr.id, v_code, gr.approved_at
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          AND    gr.approved_at IS NOT DISTINCT FROM r.appr
          ON CONFLICT (request_id) DO UPDATE
            SET last_deferred_at = now(),
                last_sqlstate    = EXCLUDED.last_sqlstate,
                approved_at      = EXCLUDED.approved_at,
                defer_count      = CASE WHEN public.guard_request_materialize_deferrals.approved_at IS NOT DISTINCT FROM EXCLUDED.approved_at
                                        THEN public.guard_request_materialize_deferrals.defer_count + 1 ELSE 1 END;
          -- ONE human-readable audit row per request for its history (informational only: nothing selects on it). Constant text plus the
          -- SQLSTATE; written once (the NOT EXISTS).
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron',
                 format('materialization deferred: record busy or request changed (SQLSTATE %s)', v_code)
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization deferred:%'
          );
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % deferral not written, retry row instead (SQLSTATE %)', r.rid, SQLSTATE;
            PERFORM public.guard_request_cron_retry_write(r.rid, 'materialize', 'busy', r.gid, r.rtype, r.rstart, NULL, r.seen, r.appr);
        END;
    END;
  END LOOP;

  -- Auto-return Swap-DO / Consec-DO whose return date has passed (widened
  -- catch-up windows; employees.status guard keeps this idempotent).
  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text,
    start_date       date,
    movement_id      uuid,
    status_seen      bigint
  ) ON COMMIT DROP;

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type, start_date, movement_id, status_seen)
  SELECT gr.subject_guard_id, gr.id, gr.request_type, gr.start_date, gr.materialized_movement_id,
         COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = gr.subject_guard_id), 0)
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'swap_day_off'
  AND    gr.status = 'approved'
  -- #2535: a newer approved, materialized leave of the same type of that guard owns the status: this request is never the one that returns him
  -- (if the newer leave's own return is due, THAT request is selected here: one request per guard, one auto_returned event). Applies to the window
  -- arm too: an older day-off still inside its window must not end the newer one on its first day. Only a newer request this selection can still pick
  -- excludes (inside its window, not yet due, or holding a return hold): one past its window with no hold would never return him, and must not strand
  -- the older one. "Newer" is (start_date, id), so two requests with the same start_date still leave exactly one winner.
  AND    NOT EXISTS (
    SELECT 1 FROM public.guard_requests n
    WHERE  n.subject_guard_id = gr.subject_guard_id AND n.request_type = gr.request_type AND n.id <> gr.id
    AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
    AND    (n.start_date, n.id) > (gr.start_date, gr.id)
    AND    (n.start_date >= v_swap_floor
            OR EXISTS (SELECT 1 FROM public.guard_request_licence_holds hn WHERE hn.request_id = n.id AND hn.kind = 'return')
            OR (n.start_date <= v_yesterday AND public.guard_request_cron_retry_ok(n.id, 'return'))))
  AND    (gr.start_date BETWEEN (v_today - 4) AND v_yesterday
          OR (gr.start_date <= v_yesterday AND EXISTS (
                SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = gr.id AND h.kind = 'return'
                AND NOT EXISTS (SELECT 1 FROM public.employees_status_audit ha WHERE ha.employee_id = gr.subject_guard_id AND (CASE WHEN h.status_seen IS NOT NULL THEN ha.id > h.status_seen ELSE ha.changed_at > h.last_blocked_at END))))
          OR (gr.start_date <= v_yesterday AND public.guard_request_cron_retry_ok(gr.id, 'return')))
  AND    e.status = 'swap_day_off';

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type, start_date, movement_id, status_seen)
  SELECT gr.subject_guard_id, gr.id, gr.request_type, gr.start_date, gr.materialized_movement_id,
         COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = gr.subject_guard_id), 0)
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'consecutive_day_off'
  AND    gr.status = 'approved'
  -- #2535: see the swap arm above (same rule, the consecutive window).
  AND    NOT EXISTS (
    SELECT 1 FROM public.guard_requests n
    WHERE  n.subject_guard_id = gr.subject_guard_id AND n.request_type = gr.request_type AND n.id <> gr.id
    AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
    AND    (n.start_date, n.id) > (gr.start_date, gr.id)
    AND    (n.start_date >= v_consec_floor
            OR EXISTS (SELECT 1 FROM public.guard_request_licence_holds hn WHERE hn.request_id = n.id AND hn.kind = 'return')
            OR (n.start_date <= v_two_days_ago AND public.guard_request_cron_retry_ok(n.id, 'return'))))
  AND    (gr.start_date BETWEEN (v_today - 5) AND v_two_days_ago
          OR (gr.start_date <= v_two_days_ago AND EXISTS (
                SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = gr.id AND h.kind = 'return'
                AND NOT EXISTS (SELECT 1 FROM public.employees_status_audit ha WHERE ha.employee_id = gr.subject_guard_id AND (CASE WHEN h.status_seen IS NOT NULL THEN ha.id > h.status_seen ELSE ha.changed_at > h.last_blocked_at END))))
          OR (gr.start_date <= v_two_days_ago AND public.guard_request_cron_retry_ok(gr.id, 'return')))
  AND    e.status = 'consecutive_day_off';

  -- One guard at a time, each in its own sub-block (the run is ONE transaction: an uncaught refusal, lock wait or deadlock would roll the whole run
  -- back). The return is a reversal checked against the provenance ledger (the core issues nothing when the write is not a posting). A guard the licence
  -- block refuses stays on leave this run, gets no auto_returned row, and is retried every night (a 'return' hold keeps it selectable after the window
  -- closes); the notice event is returned until the route confirms delivery, so the person is not left unseen.
  FOR tg IN SELECT x.subject_guard_id, x.request_id, x.request_type, x.start_date, x.movement_id, x.status_seen FROM tmp_returned_guards x ORDER BY x.request_id LOOP
    -- run cap: past it no lock attempt WAITS any more (1 ms): an uncontended item still goes through, a contended one is deferred at once
    IF clock_timestamp() >= v_cap THEN
      PERFORM set_config('lock_timeout', '1ms', true);
    END IF;
    BEGIN
      -- (#2535) Lock the guard first, then re-check in a SEPARATE statement (a new snapshot): the selection above ran before any lock, so an admin may
      -- have materialized a newer leave of this type meanwhile (the status is the same, so only the request tells). If so the request is no longer his return.
      PERFORM set_config('lock_timeout', greatest(1, least(1000, floor(extract(epoch FROM (v_cap - clock_timestamp())) * 1000)))::int::text || 'ms', true);
      PERFORM 1 FROM public.employees e1 WHERE e1.id = tg.subject_guard_id FOR NO KEY UPDATE;
      PERFORM set_config('lock_timeout', greatest(1, least(1000, floor(extract(epoch FROM (v_cap - clock_timestamp())) * 1000)))::int::text || 'ms', true);
      PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = tg.request_id FOR NO KEY UPDATE;
      SELECT g2.start_date, g2.request_type, g2.materialized_movement_id INTO v_rstart, v_rtype, v_rmv
      FROM   public.guard_requests g2 JOIN public.employees e2 ON e2.id = g2.subject_guard_id
      WHERE  g2.id = tg.request_id AND g2.subject_guard_id = tg.subject_guard_id AND g2.status = 'approved' AND e2.status = g2.request_type
      -- (#2579) the selection's own window-or-hold predicate again, under the locks: a date corrected out of the window between the selection and the
      -- locks (the filer guard freezes dates only for authenticated callers) must not return him, and with the borrow below it could release an expired guard
      AND    (   (g2.request_type = 'swap_day_off'        AND g2.start_date BETWEEN (v_today - 4) AND v_yesterday)
              OR (g2.request_type = 'consecutive_day_off' AND g2.start_date BETWEEN (v_today - 5) AND v_two_days_ago)
              OR (g2.start_date <= CASE g2.request_type WHEN 'swap_day_off' THEN v_yesterday ELSE v_two_days_ago END
                  -- (R1-B3) a hold written before a status change of the guard belongs to a leave that has ended (away and back to the same day-off is a new one)
                  AND (EXISTS (SELECT 1 FROM public.guard_request_licence_holds hg WHERE hg.request_id = g2.id AND hg.kind = 'return'
                               AND NOT EXISTS (SELECT 1 FROM public.employees_status_audit ha WHERE ha.employee_id = g2.subject_guard_id AND (CASE WHEN hg.status_seen IS NOT NULL THEN ha.id > hg.status_seen ELSE ha.changed_at > hg.last_blocked_at END)))
                       OR public.guard_request_cron_retry_ok(g2.id, 'return'))))
      AND    NOT EXISTS (
        SELECT 1 FROM public.guard_requests n
        WHERE  n.subject_guard_id = g2.subject_guard_id AND n.request_type = g2.request_type AND n.id <> g2.id
        AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
        AND    (n.start_date, n.id) > (g2.start_date, g2.id)
        AND    (n.start_date >= CASE g2.request_type WHEN 'swap_day_off' THEN v_swap_floor ELSE v_consec_floor END
                OR EXISTS (SELECT 1 FROM public.guard_request_licence_holds hn WHERE hn.request_id = n.id AND hn.kind = 'return')
                OR (n.start_date <= CASE g2.request_type WHEN 'swap_day_off' THEN v_yesterday ELSE v_two_days_ago END
                    AND public.guard_request_cron_retry_ok(n.id, 'return'))));
      IF NOT FOUND THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        CONTINUE;
      END IF;
      -- (#2663) a started, still-running standalone day-off of the same type that is newer than this request owns the status: this request must not end it. Read under
      -- the guard lock (gm_file_movement locks the guard before it inserts, so a filing in flight is waited for, not missed). Silent: no hold, event or audit row; a bound
      -- retry row keeps the request selectable until the movement's running window is over, then it returns him by the same proof as before.
      IF EXISTS (
        SELECT 1 FROM public.guard_movement_reports mv
        WHERE  mv.guard_id = tg.subject_guard_id AND mv.movement_type = v_rtype
        AND    mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn') AND mv.duplicate_of IS NULL
        AND    mv.effective_date > v_rstart
        AND    mv.effective_date <= v_today
        AND    mv.effective_date > CASE v_rtype WHEN 'swap_day_off' THEN v_yesterday ELSE v_two_days_ago END
      ) THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        v_seen := COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = tg.subject_guard_id), 0);
        PERFORM public.guard_request_cron_retry_write(tg.request_id, 'return', 'later_movement', tg.subject_guard_id, v_rtype, v_rstart, v_rmv, v_seen);
        RAISE LOG 'cron_materialize_due_requests: auto-return of request % skipped: a later day-off movement is running', tg.request_id;
        CONTINUE;
      END IF;
      -- (#2579 / #2648) The reversal proof is the dispatcher's: the request's own live ledger row, or, for a newer day-off posted onto the UNCHANGED status (it wrote
      -- no ledger row), the lender's row proved by guard_request_postings; the strict-inverse proof stays in licence_grant_reversal_core. 'defer' (a later chain proof
      -- wants one more night) keeps him on leave with a retry row. Anything unproven: the UPDATE below is refused EWL01 in enforce (hold + notice, as before).
      v_res := public.licence_dayoff_return_grant(tg.request_id, tg.subject_guard_id,
                (SELECT e0.detachment_id FROM public.employees e0 WHERE e0.id = tg.subject_guard_id), 'nightly', 'cron_auto_return', NULL);
      IF v_res = 'defer' THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        v_seen := COALESCE((SELECT max(a0.id) FROM public.employees_status_audit a0 WHERE a0.employee_id = tg.subject_guard_id), 0);
        PERFORM public.guard_request_cron_retry_write(tg.request_id, 'return', 'same_txn', tg.subject_guard_id, v_rtype, v_rstart, v_rmv, v_seen);
        RAISE LOG 'cron_materialize_due_requests: auto-return of request % deferred one night', tg.request_id;
        CONTINUE;
      END IF;
      UPDATE public.employees SET status = 'on_duty' WHERE id = tg.subject_guard_id;
    EXCEPTION
      WHEN SQLSTATE 'EWL01' THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        -- A HOLD row (kind 'return') keeps the return selectable after its 4 / 5-day window has passed (while the request is approved and the guard
        -- is still on that day-off status) and remembers that the notice is still owed (returned every run until the route confirms delivery).
        -- ONE audit row for history under its own prefix. Own sub-block: a lock wait here must not abort the run.
        BEGIN
          -- (R1-B6) as the materialize handler above: key share without waiting, then a retry row when the hold cannot be written
          PERFORM 1 FROM public.guard_requests g1 WHERE g1.id = tg.request_id FOR KEY SHARE NOWAIT;
          INSERT INTO public.guard_request_licence_holds (request_id, kind, status_seen)
          SELECT gr.id, 'return', tg.status_seen
          FROM   public.guard_requests gr
          WHERE  gr.id = tg.request_id
          AND    gr.status = 'approved'
          ON CONFLICT (request_id) DO UPDATE
            SET last_blocked_at = now(),
                status_seen     = EXCLUDED.status_seen,
                notified_at     = CASE WHEN public.guard_request_licence_holds.kind = EXCLUDED.kind THEN public.guard_request_licence_holds.notified_at END,
                kind            = EXCLUDED.kind;
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization blocked: licence expired (return from day off)'
          FROM   public.guard_requests gr
          WHERE  gr.id = tg.request_id
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization blocked: licence%'
          );
          IF EXISTS (SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = tg.request_id AND h.kind = 'return' AND h.notified_at IS NULL) THEN
            out_event := 'blocked_licence_return'; out_request_id := tg.request_id; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % licence return hold not written, retry row instead (SQLSTATE %)', tg.request_id, SQLSTATE;
            PERFORM public.guard_request_cron_retry_write(tg.request_id, 'return', 'busy', tg.subject_guard_id, tg.request_type, tg.start_date, tg.movement_id, tg.status_seen);
        END;
      WHEN lock_not_available OR deadlock_detected THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        RAISE LOG 'cron_materialize_due_requests: auto-return of request % left for the next run (SQLSTATE %)', tg.request_id, SQLSTATE;
        -- (#2571) the item stays selectable past its window while it still describes the same leave (facts carried from the selection: the locks were never got)
        PERFORM public.guard_request_cron_retry_write(tg.request_id, 'return', 'busy', tg.subject_guard_id, tg.request_type, tg.start_date, tg.movement_id, tg.status_seen);
    END;
  END LOOP;

  -- (A return, held or inside its window, is skipped while a newer approved, materialized leave of the same type of that guard exists that can itself still be selected: the guard is
  -- then on THAT leave, and the old request's return must not end it early; the newer request returns him by its own dates.)
  -- Returned guards: their 'return' hold (if any) and retry row are done. Own sub-block; the next run's cleanup would also drop them (the guard is back on duty).
  BEGIN
    DELETE FROM public.guard_request_licence_holds
    WHERE  ctid = ANY (ARRAY(
             SELECT h.ctid FROM public.guard_request_licence_holds h
             WHERE  h.kind = 'return'
             AND    h.request_id IN (SELECT t.request_id FROM tmp_returned_guards t)
             FOR UPDATE SKIP LOCKED));
    DELETE FROM public.guard_request_cron_retries
    WHERE  kind = 'return' AND request_id IN (SELECT t.request_id FROM tmp_returned_guards t);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: licence return hold cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  RETURN QUERY
  SELECT 'auto_returned'::text, t.request_id, NULL::text
  FROM   tmp_returned_guards t;

  DROP TABLE IF EXISTS tmp_returned_guards;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. grants and comments
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.guard_request_cron_retry_ok(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_request_cron_retry_write(uuid, text, text, uuid, text, date, uuid, bigint, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_owns_status(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_record_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_return_grant(uuid, uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
-- the replaced wrapper keeps exactly the grants of the licence foundation (an INVOKER caller path needs authenticated; the body gates on an active admin tier)
REVOKE ALL ON FUNCTION public.licence_note_applied_op(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.licence_note_applied_op(uuid, uuid, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.cron_materialize_due_requests(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cron_materialize_due_requests(boolean) TO service_role;
COMMENT ON FUNCTION public.guard_request_cron_retry_ok(uuid, text) IS 'Owner-only (#2571 / #2663): true while the request''s guard_request_cron_retries row of that kind still describes the same leave (guard, type, start date, movement or approval stamp, and for a return no status change of the guard since).';
COMMENT ON FUNCTION public.guard_request_cron_retry_write(uuid, text, text, uuid, text, date, uuid, bigint, timestamptz) IS 'Owner-only (#2571 / #2663): the one-statement upsert of a retry row. Writes nothing unless the request still has the facts the item was read with; never waits, never aborts the run (a LOG line instead).';
COMMENT ON FUNCTION public.licence_dayoff_owns_status(uuid, uuid, boolean) IS 'Owner-only (#2648, OWN): true when no newer approved, materialized day-off request of the guard (and, with p_with_movements, no later applied same-type movement) owns the status.';
COMMENT ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K2): ok | defer | NULL. A stub (NULL) until the mixed-type chain migration replaces it.';
COMMENT ON FUNCTION public.licence_dayoff_record_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K3): a stub (false) until the status-change record migration replaces it.';
COMMENT ON FUNCTION public.licence_dayoff_return_grant(uuid, uuid, uuid, text, text, uuid) IS 'Owner-only dispatcher of the day-off return proof (#2648): ok (not a posting, or a reversal grant issued) | unproven (none; report mode wrote one label) | defer. p_mode is nightly or undo and is chosen by the owner-code caller; p_label is only the text of the grant''s path column. Tries the request''s own live ledger row, the lender''s (#2579), then the chain and record proofs.';
COMMENT ON FUNCTION public.cron_materialize_due_requests(boolean) IS $cmt$Called by the guard-requests-materialize Vercel cron route (NOT pg_cron since 2026-08). Materializes approved guard_requests due in the 3-day catch-up window, auto-returns Swap/Consec day-offs, stamps blocked-materialization breadcrumbs, and returns one row per event for the route to fan notifications out from (no notification INSERTs here). p_emit_store_closed (default false = skip-only, the old route): when true a transfer whose target store has closed is breadcrumbed once and returned as blocked_store_closed. #2571: every lock wait is bounded (lock_timeout 1 s, a 6 s run cap, per-item pre-locks in materialize_one_request's order with a busy-row memo, NOWAIT / SKIP LOCKED for the rest) and an overlapping call is a no-op (run lock: LOG line 'run lock held, run skipped'); an item that lost a lock to a holder the deferral write cannot get past, or whose return was skipped, keeps a silent row in guard_request_cron_retries (owner-only; bound to the facts of its leave) that keeps it selectable past its window. A request whose materialize raises EWT03 / EWT04 / 55P03 / 40P01 is left approved for the next run (one RAISE LOG line; no event) with a deferral row and ONE informational audit row. Expired-licence duty block (enforce mode): a posting refused with EWL01 is retried every night through a licence hold (guard_request_licence_holds) that remembers the notice is owed; blocked_licence / blocked_licence_return are returned until the route confirms delivery. A swap / consecutive day-off is returned by its dates, never while a newer approved, materialized request of the same type can itself still be selected (#2535), and (#2663) never while a started, still-running standalone same-type day-off movement newer than the request exists (silent skip, retry row). The licence reversal proof is licence_dayoff_return_grant (mode nightly): the request's own live ledger row, or the lender's row proved by guard_request_postings (#2579); anything else keeps him on leave with a return hold and a notice. Holds are cleaned at the start of each run and after a successful return.$cmt$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_bounded_locks$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  v_role text;
  r record;
  v_src text;
BEGIN
  IF to_regclass('public.guard_request_cron_retries') IS NULL THEN
    v_bad := v_bad || 'guard_request_cron_retries is missing; ';
  ELSE
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.guard_request_cron_retries'::regclass) THEN v_bad := v_bad || 'guard_request_cron_retries has no RLS; '; END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.guard_request_cron_retries'::regclass) <> 0 THEN v_bad := v_bad || 'guard_request_cron_retries has a policy; '; END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_table_privilege(v_role, 'public.guard_request_cron_retries', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN v_bad := v_bad || v_role || ' holds a privilege on guard_request_cron_retries; '; END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.guard_request_cron_retries'::regclass AND a.grantee = 0) THEN v_bad := v_bad || 'PUBLIC holds a privilege on guard_request_cron_retries; '; END IF;
    IF (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.guard_request_cron_retries'::regclass) <> v_me THEN v_bad := v_bad || 'guard_request_cron_retries is not owned by the migration role; '; END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = 'public.guard_request_cron_retries'::regclass AND k.contype = 'f') THEN v_bad := v_bad || 'guard_request_cron_retries must have no foreign key; '; END IF;
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('cron_materialize_due_requests', 'guard_request_cron_retry_ok', 'guard_request_cron_retry_write', 'licence_dayoff_owns_status',
                                'licence_dayoff_chain_proof', 'licence_dayoff_record_proof', 'licence_dayoff_return_grant') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or authenticated; ';
    END IF;
    IF r.proname = 'cron_materialize_due_requests' THEN
      IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' is not executable by service_role; '; END IF;
      IF NOT (r.proconfig @> ARRAY['lock_timeout=1s']) THEN v_bad := v_bad || r.sig || ' lost its lock_timeout bound; '; END IF;
    ELSIF has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      v_bad := v_bad || r.sig || ' is executable by service_role; ';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('cron_materialize_due_requests', 'guard_request_cron_retry_ok', 'guard_request_cron_retry_write',
        'licence_dayoff_owns_status', 'licence_dayoff_chain_proof', 'licence_dayoff_record_proof', 'licence_dayoff_return_grant')) <> 7 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'cron_materialize_due_requests';
  IF v_src NOT LIKE '%#2571%' OR v_src NOT LIKE '%#2663%' OR v_src NOT LIKE '%guard_request_cron_retries%' OR v_src NOT LIKE '%licence_dayoff_return_grant%' OR v_src NOT LIKE '%''nightly''%'
     OR v_src NOT LIKE '%pg_try_advisory_xact_lock%' OR v_src NOT LIKE '%SKIP LOCKED%' OR v_src NOT LIKE '%KEY SHARE NOWAIT%' OR v_src NOT LIKE '%#2535%' THEN
    v_bad := v_bad || 'cron_materialize_due_requests is not the new body; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_note_applied_op';
  IF v_src NOT LIKE '%p_request_id IS NOT NULL%' THEN v_bad := v_bad || 'licence_note_applied_op is not the new body; '; END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_return_bounded_locks postcondition failed: %', v_bad;
  END IF;
END
$post_dayoff_bounded_locks$;
