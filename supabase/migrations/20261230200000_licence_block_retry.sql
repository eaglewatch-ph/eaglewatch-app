-- Expired security licence duty block: a refused request is retried until it posts, and its notice is not lost (issue #2526).
--
-- Only matters once the duty-block mode is switched from `report` to `enforce`: in `report` mode nothing raises EWL01, so none of the new paths run.
-- That makes this migration safe in either order versus the app while mode = report (the new table and RPC are unused by the old route, and the
-- new route only calls the RPC with ids of licence events, which the old function never returns).
--
-- WHAT WAS WRONG (enforce mode). In cron_materialize_due_requests:
--   1. a transfer the licence block refused (EWL01) left no deferral row, so once start_date left the 3-day catch-up window it was never selected
--      again: a licence renewed on day 4 or later never posted the guard. Same for an auto-return of a swap / consecutive day-off after its window.
--   2. the one notice was only returned when the one-time audit row was inserted; if the route's fan-out failed it was lost for good.
--   3. the licence audit row and the store-closed audit row shared one 'materialization blocked:%' dedupe: a request with one never got the other.
--
-- WHAT THIS DOES.
--   (a) an EWL01 refusal in the materialize loop writes NO deferral row (guard_request_stuck_sweep counts deferral nights and would report a
--       licence refusal as a busy record). Its 'materialize' hold is eligible instead, under the same per-type bounds the deferral rows use
--       (transfers forever; vacation: end_date; swap day-off: -4; consecutive: -5), in the materialize loop and in the two blocked passes. A
--       materialize hold whose period is over is dropped at the top of the run; a successful materialize drops it too.
--   (b) new server-only table guard_request_licence_holds (one row per request, kind 'materialize' | 'return'). The licence event is returned on
--       every run while the hold's notified_at is NULL, and an auto-return outside its 4 / 5-day window is still selected while a 'return' hold
--       exists, the request is approved and the guard is still on that day-off status. Stale holds are cleaned at the top of each run.
--   (c) each blocked pass keeps its own audit dedupe: 'guard record%' (permanently out), 'target store closed%', 'licence%'. Existing rows keep
--       their meaning (their text is unchanged).
--   (d) guard_request_licence_hold_mark_notified(uuid[]): service_role only; the cron route calls it for the licence events whose fan-out succeeded.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless cron_materialize_due_requests is
-- exactly the body this migration was written against (or the body this file writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the body of a function this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_licence_retry$
DECLARE
  v_md5 text;
  v_n int;
BEGIN
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'cron_materialize_due_requests';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'licence_block_retry: cron_materialize_due_requests is missing or overloaded (nothing changed)';
  END IF;
  IF v_md5 NOT IN ('cc72674cc043501efa7d50fa2e53d6c0', '8a8f5a3529f2a95cbaecb2c99c2452d7') THEN
    RAISE EXCEPTION 'licence_block_retry: cron_materialize_due_requests is not the body this migration was written against (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
END
$guard_licence_retry$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the holds table (written and read ONLY by the DEFINER functions below)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_request_licence_holds (
  request_id       uuid        PRIMARY KEY REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  kind             text        NOT NULL CHECK (kind IN ('materialize', 'return')),
  first_blocked_at timestamptz NOT NULL DEFAULT now(),
  last_blocked_at  timestamptz NOT NULL DEFAULT now(),
  notified_at      timestamptz
);

ALTER TABLE public.guard_request_licence_holds ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: guard_request_licence_holds: no role holds any privilege and there is no policy; only the SECURITY DEFINER functions (owner) read and write it, because it decides which refused requests are retried and which notices are still owed, and a client-writable table must never decide that (guard_request_audit is writable by every active user).
REVOKE ALL ON public.guard_request_licence_holds FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.guard_request_licence_holds IS
  'Approved guard requests the expired-licence duty block refused (enforce mode): one row per request. kind materialize = an approved transfer / leave not posted; '
  'return = a swap / consecutive day-off guard not returned. Read by cron_materialize_due_requests to keep a return selectable after its window and to re-send the notice '
  'until notified_at is stamped by guard_request_licence_hold_mark_notified; deleted when the request is no longer approved, is materialized, or the guard is back. '
  'Server-only: RLS on, no policy, no grant.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. mark-notified RPC (service_role only): the route calls it for the licence events whose notice was delivered
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_request_licence_hold_mark_notified(p_request_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_rows integer;
BEGIN
  UPDATE public.guard_request_licence_holds h
  SET    notified_at = now()
  WHERE  h.request_id = ANY (COALESCE(p_request_ids, ARRAY[]::uuid[]))
  AND    h.notified_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_request_licence_hold_mark_notified(uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_request_licence_hold_mark_notified(uuid[]) TO service_role;
COMMENT ON FUNCTION public.guard_request_licence_hold_mark_notified(uuid[]) IS $cmt$Stamps notified_at on the licence holds of the given requests (only where still NULL) and returns how many were stamped. Called by the guard-requests-materialize cron route for the blocked_licence / blocked_licence_return events whose notification fan-out succeeded; until then cron_materialize_due_requests returns the event again every run. Service role only.$cmt$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. cron_materialize_due_requests: the previous body (20261227100100) with the changes above
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)
 RETURNS TABLE(out_event text, out_request_id uuid, out_guard_status text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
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
  r RECORD;
  tg RECORD;
BEGIN
  -- Deferral rows of requests that are no longer approved or already materialized (cancelled, un-approved, filed by another caller) are
  -- stale: drop them, so a request approved again later starts clean. Its own sub-block: a lock wait here must not abort the run.
  BEGIN
    DELETE FROM public.guard_request_materialize_deferrals df
    USING  public.guard_requests gr
    WHERE  gr.id = df.request_id
    AND    (gr.status <> 'approved' OR gr.materialized_movement_id IS NOT NULL);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale deferral cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Licence holds (guard_request_licence_holds) of requests that no longer need them: the request is no longer approved; a materialize hold whose
  -- request is materialized; a return hold whose guard is no longer on that day-off status (back on duty through HR or an earlier run). Own sub-block, same reason.
  BEGIN
    DELETE FROM public.guard_request_licence_holds h
    USING  public.guard_requests gr
    WHERE  gr.id = h.request_id
    AND    (gr.status <> 'approved'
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
                  AND    e.status = gr.request_type)));
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale licence hold cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Expired deferrals (R2-B1): a deferred request older than the window whose period is over (see the migration header for the bounds) is
  -- NOT applied. ONE audit row (NOT EXISTS), the deferral row deleted, one constant RAISE LOG line, no out_event. Nothing was written to the
  -- guard, so no status is left that nothing returns.
  BEGIN
    WITH expired AS (
      DELETE FROM public.guard_request_materialize_deferrals df
      USING  public.guard_requests gr
      WHERE  gr.id = df.request_id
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
      RETURNING df.request_id AS rid
    ), crumbs AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization expired: period over while deferred'
      FROM   expired x
      JOIN   public.guard_requests gr ON gr.id = x.rid
      WHERE  NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization expired:%'
      )
      RETURNING request_id
    )
    SELECT count(*) INTO v_rows FROM expired;
    IF v_rows > 0 THEN
      RAISE LOG 'cron_materialize_due_requests: deferred request(s) expired, period over (not applied)';
    END IF;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: expired-deferral pass skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Blocked materializations (guard permanently out): audit breadcrumb once per request (the
  -- NOT EXISTS guard, on its own 'guard record' prefix), and each NEWLY-breadcrumbed request comes back as a
  -- 'blocked' event exactly once — the caller notifies the filing supervisor.
  RETURN QUERY
  WITH blocked AS (
    INSERT INTO public.guard_request_audit
      (request_id, from_status, to_status, actor_id, actor_role, reason)
    SELECT gr.id, gr.status, gr.status, NULL, 'cron',
           format('materialization blocked: guard record is %s (permanently out)', e.status)
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0
                     UNION ALL
                     SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize') df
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
    RETURNING guard_request_audit.request_id AS rid
  )
  SELECT 'blocked'::text, b.rid, e.status
  FROM   blocked b
  JOIN   public.guard_requests gr ON gr.id = b.rid
  JOIN   public.employees e ON e.id = gr.subject_guard_id;

  -- Closed-target transfers (3b-1), only for the new route (p_emit_store_closed): one breadcrumb per request under its own NOT EXISTS guard (the
  -- 'target store closed' prefix; a licence or permanently-out breadcrumb does not count), each newly-breadcrumbed request returned once as 'blocked_store_closed'. With the flag off nothing is written or returned (the
  -- loop below skips them), so an old route never sees an event it cannot name and a later run with the flag on still notifies.
  IF v_emit THEN
    RETURN QUERY
    WITH blocked AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron',
             format('materialization blocked: target store closed (%s, %s)',
                    c.conf->>'detachment_name', COALESCE(c.conf->>'end_date', 'no end date'))
      FROM   public.guard_requests gr
      JOIN   public.employees e ON e.id = gr.subject_guard_id
      CROSS JOIN LATERAL (
        SELECT public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) AS conf
      ) c
      WHERE  gr.status = 'approved'
      AND    gr.request_type = 'transfer'
      AND    gr.start_date <= v_today
      AND    (gr.start_date >= v_catchup_start OR EXISTS (
        SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0
                       UNION ALL
                       SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize') df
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
      AND    c.conf IS NOT NULL
      AND    NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization blocked: target store closed%'
      )
      RETURNING guard_request_audit.request_id AS rid
    )
    SELECT 'blocked_store_closed'::text, b.rid, NULL::text
    FROM   blocked b;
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
  FOR r IN
    SELECT gr.id AS rid
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM (SELECT d0.request_id FROM public.guard_request_materialize_deferrals d0
                     UNION ALL
                     SELECT h0.request_id FROM public.guard_request_licence_holds h0 WHERE h0.kind = 'materialize') df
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
    BEGIN
      PERFORM public.materialize_one_request(r.rid);
      out_event := 'materialized'; out_request_id := r.rid; out_guard_status := NULL;
      RETURN NEXT;
    EXCEPTION
      WHEN SQLSTATE 'EWT01' THEN
        NULL;
      WHEN SQLSTATE 'EWT02' THEN
        -- the sub-block's writes are already rolled back; the request stays approved
        IF v_emit THEN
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
        END IF;
      WHEN SQLSTATE 'EWL01' THEN
        -- the expired-licence duty block refused the posting (enforce only); the sub-block's writes are rolled back and the request stays approved.
        -- It is retried every night: a HOLD row (guard_request_licence_holds, kind 'materialize') keeps it selectable after start_date has left the
        -- 3-day window, under the deferral bounds (transfers never expire; vacation: end_date; swap day-off: -4; consecutive: -5), and remembers that
        -- the notice is still owed: the event is returned on every run until the route confirms delivery
        -- (no deferral row on purpose: guard_request_stuck_sweep counts deferral nights and would call a licence refusal a busy record). Delivery is confirmed by guard_request_licence_hold_mark_notified, so a failed fan-out is retried, not lost. ONE audit row per request for history, deduped
        -- on its own prefix (a store-closed breadcrumb neither blocks nor is blocked by it). The batch never aborts.
        BEGIN
          INSERT INTO public.guard_request_licence_holds (request_id, kind)
          SELECT gr.id, 'materialize'
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          ON CONFLICT (request_id) DO UPDATE
            SET last_blocked_at = now(),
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
            RAISE LOG 'cron_materialize_due_requests: request % licence hold not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
      WHEN SQLSTATE 'EWT03' OR SQLSTATE 'EWT04' OR lock_not_available OR deadlock_detected THEN
        -- the sub-block's writes are already rolled back; the request stays approved and unmaterialized, the next run retries it.
        -- One constant line: the request id and the SQLSTATE only. No out_event: the deployed route maps an unknown event to a fan-out failure.
        RAISE LOG 'cron_materialize_due_requests: request % left approved for the next run (SQLSTATE %)', r.rid, SQLSTATE;
        v_code := SQLSTATE;
        -- The DEFERRAL ROW (R1-B2 / R2 trust fix): it keeps a request deferred on its LAST window day eligible for the selections above
        -- after start_date has left the 3-day window. It lives in a table only this DEFINER function writes (guard_request_audit is
        -- writable by every active user and is never read for eligibility). One row per request, upserted; only while the request is still
        -- approved and unmaterialized. Its own sub-block so a lock wait here cannot abort the run either.
        BEGIN
          INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate)
          SELECT gr.id, v_code
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          ON CONFLICT (request_id) DO UPDATE
            SET last_deferred_at = now(),
                last_sqlstate    = EXCLUDED.last_sqlstate,
                defer_count      = public.guard_request_materialize_deferrals.defer_count + 1;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % deferral row not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
        -- ONE human-readable audit row per request for its history (informational only: nothing selects on it). Constant text plus the
        -- SQLSTATE; written once (the NOT EXISTS). Own sub-block, same reason.
        BEGIN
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
            RAISE LOG 'cron_materialize_due_requests: request % deferral breadcrumb not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
    END;
  END LOOP;

  -- Auto-return Swap-DO / Consec-DO whose return date has passed (widened
  -- catch-up windows; employees.status guard keeps this idempotent).
  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text
  ) ON COMMIT DROP;

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'swap_day_off'
  AND    gr.status = 'approved'
  AND    (gr.start_date BETWEEN (v_today - 4) AND v_yesterday
          OR (gr.start_date <= v_yesterday AND EXISTS (
                SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = gr.id AND h.kind = 'return')
              AND NOT EXISTS (
                SELECT 1 FROM public.guard_requests n
                WHERE  n.subject_guard_id = gr.subject_guard_id AND n.request_type = gr.request_type AND n.id <> gr.id
                AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
                AND    n.start_date > gr.start_date AND n.start_date > v_yesterday)))
  AND    e.status = 'swap_day_off';

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'consecutive_day_off'
  AND    gr.status = 'approved'
  AND    (gr.start_date BETWEEN (v_today - 5) AND v_two_days_ago
          OR (gr.start_date <= v_two_days_ago AND EXISTS (
                SELECT 1 FROM public.guard_request_licence_holds h WHERE h.request_id = gr.id AND h.kind = 'return')
              AND NOT EXISTS (
                SELECT 1 FROM public.guard_requests n
                WHERE  n.subject_guard_id = gr.subject_guard_id AND n.request_type = gr.request_type AND n.id <> gr.id
                AND    n.status = 'approved' AND n.materialized_movement_id IS NOT NULL
                AND    n.start_date > gr.start_date AND n.start_date > v_two_days_ago)))
  AND    e.status = 'consecutive_day_off';

  -- One guard at a time, each in its own sub-block (the run is ONE transaction: an uncaught refusal, lock wait or deadlock would roll the whole run
  -- back). The return is a reversal checked against the provenance ledger (the core issues nothing when the write is not a posting). A guard the licence
  -- block refuses stays on leave this run, gets no auto_returned row, and is retried every night (a 'return' hold keeps it selectable after the window
  -- closes); the notice event is returned until the route confirms delivery, so the person is not left unseen.
  FOR tg IN SELECT x.subject_guard_id, x.request_id FROM tmp_returned_guards x ORDER BY x.request_id LOOP
    BEGIN
      PERFORM public.licence_grant_reversal_core(NULL, tg.request_id, tg.subject_guard_id, 'on_duty',
                (SELECT e0.detachment_id FROM public.employees e0 WHERE e0.id = tg.subject_guard_id), 'cron_auto_return', NULL);
      UPDATE public.employees SET status = 'on_duty' WHERE id = tg.subject_guard_id;
    EXCEPTION
      WHEN SQLSTATE 'EWL01' THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        -- A HOLD row (kind 'return') keeps the return selectable after its 4 / 5-day window has passed (while the request is approved and the guard
        -- is still on that day-off status) and remembers that the notice is still owed (returned every run until the route confirms delivery).
        -- ONE audit row for history under its own prefix. Own sub-block: a lock wait here must not abort the run.
        BEGIN
          INSERT INTO public.guard_request_licence_holds (request_id, kind)
          SELECT gr.id, 'return'
          FROM   public.guard_requests gr
          WHERE  gr.id = tg.request_id
          AND    gr.status = 'approved'
          ON CONFLICT (request_id) DO UPDATE
            SET last_blocked_at = now(),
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
            RAISE LOG 'cron_materialize_due_requests: request % licence return hold not written (SQLSTATE %)', tg.request_id, SQLSTATE;
        END;
      WHEN lock_not_available OR deadlock_detected THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        RAISE LOG 'cron_materialize_due_requests: auto-return of request % left for the next run (SQLSTATE %)', tg.request_id, SQLSTATE;
    END;
  END LOOP;

  -- (A held return is skipped while a newer approved, materialized leave of the same type of that guard has not reached its own return date: the guard is
  -- then on THAT leave, and the old request's return must not end it early.)
  -- Returned guards: their 'return' hold (if any) is done. Own sub-block; the next run's cleanup would also drop it (the guard is back on duty).
  BEGIN
    DELETE FROM public.guard_request_licence_holds h
    WHERE  h.kind = 'return'
    AND    h.request_id IN (SELECT t.request_id FROM tmp_returned_guards t);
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

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cron_materialize_due_requests(boolean) TO service_role;
COMMENT ON FUNCTION public.cron_materialize_due_requests(boolean) IS $cmt$Called by the guard-requests-materialize Vercel cron route (NOT pg_cron since 2026-08). Materializes approved guard_requests due in the 3-day catch-up window, auto-returns Swap/Consec day-offs, stamps blocked-materialization breadcrumbs — and returns one row per event for the route to fan notifications out from (no notification INSERTs here). p_emit_store_closed (default false = skip-only, the old route): when true a transfer whose target store has closed is breadcrumbed once and returned as blocked_store_closed, including one that closes between discovery and the loop (EWT02, same run). A request whose materialize raises EWT03 (changed while waiting), EWT04 / 55P03 (a store or guard row stayed locked) or 40P01 (deadlock) is left approved for the next run (one RAISE LOG line: request id and SQLSTATE; no event) and never aborts the other requests, the breadcrumbs or the auto-returns. It also gets a row in guard_request_materialize_deferrals (server-only; never the user-writable audit table), which keeps it selectable after start_date has left the 3-day window until it materializes, is cancelled / un-approved, is blocked or its period is over (vacation_leave: end_date < today; swap day-off: start_date < today - 4; consecutive day-off: start_date < today - 5; transfers never expire), plus ONE informational audit row 'materialization deferred: record busy or request changed (SQLSTATE <code>)' (actor cron). A deferred request whose period is over is not applied: ONE audit row 'materialization expired: period over while deferred', its deferral row deleted, no event. Expired-licence duty block (enforce mode): a posting refused with EWL01 is retried every night, not just for 3 days: a materialize refusal gets a licence hold in guard_request_licence_holds (server-only; NO deferral row, which the stuck sweep would count as a busy record) that keeps it eligible under the deferral bounds and remembers that its notice is owed. blocked_licence / blocked_licence_return are returned on every run while the hold's notified_at is NULL (the route stamps it through guard_request_licence_hold_mark_notified after a successful fan-out), so a failed fan-out is retried; ONE history audit row 'materialization blocked: licence expired%' per request, deduped separately from the store-closed ('target store closed') and permanently-out ('guard record') breadcrumbs. A swap / consecutive day-off return the block refused stays selectable after its 4 / 5-day window while a 'return' hold exists, the request is approved, the guard is still on that day-off status and no newer materialized leave of the same type has yet reached its own return date. Holds are cleaned at the start of each run and after a successful return.$cmt$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_licence_retry$
DECLARE
  v_bad text := '';
  r record;
  v_src text;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('cron_materialize_due_requests', 'guard_request_licence_hold_mark_notified') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proacl IS NULL
       OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or authenticated; ';
    END IF;
    IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' is not executable by service_role; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('cron_materialize_due_requests', 'guard_request_licence_hold_mark_notified')) <> 2 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'cron_materialize_due_requests';
  IF v_src NOT LIKE '%guard_request_licence_holds%' OR v_src NOT LIKE '%materialization blocked: licence%' OR v_src ~ 'LIKE ''materialization blocked:%''' THEN
    v_bad := v_bad || 'cron_materialize_due_requests is not the new body; ';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.guard_request_licence_holds'::regclass) THEN v_bad := v_bad || 'holds table has no RLS; '; END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_request_licence_holds') THEN v_bad := v_bad || 'holds table has a policy; '; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'guard_request_licence_holds'
             AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')) THEN
    v_bad := v_bad || 'holds table has a session-role grant; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'licence_block_retry postcondition failed: %', v_bad;
  END IF;
END
$post_licence_retry$;
