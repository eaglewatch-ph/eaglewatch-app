-- 20270118120000_master_sheet_auto_pair_yields.sql
-- #2808 master_sheet_auto_pair: the daily batch always yields to staff edits. It is redefined here with CREATE OR REPLACE and the same signature, return shape,
-- SECURITY DEFINER / search_path = '' and service_role-only EXECUTE (20270113110000 is live and not edited).
--
-- THE RULE: the batch never waits for anything while it holds a lock. Every lock it takes is taken NOWAIT (or try); the only waiting is a short sleep
-- while it holds NOTHING. So no deadlock cycle can include the batch, and a staff writer only ever waits for the (sub-second) batch, never the reverse.
-- Before this, the batch took LOCK TABLE detachments IN SHARE MODE and then WAITED: for the sheet-row advisory lock, the link rows, the candidate detachment
-- (FOR SHARE), a namesake's link row (FOR KEY SHARE), the unique-index check behind an uncommitted link, and the final LOCK of master_sheet_runs. Any writer that held
-- one of those and then wrote detachments (set_detachment_status, a store-group rename, the IDOF auto-close, a manual link followed by a detachments write, a run
-- publisher) closed a cycle (40P01), and PostgreSQL could abort the STAFF side; the unbounded table lock could also queue every detachments writer behind the batch.
--
--   1. Up front, in ONE retried group, every table the call touches is locked NOWAIT: detachments SHARE (the namesake set stays true until commit), master_sheet_links
--      SHARE ROW EXCLUSIVE (it conflicts with the ROW EXCLUSIVE every link INSERT / UPDATE / DELETE holds until commit, so while the batch holds it no uncommitted link
--      exists, there is no unique-index wait and no link write can start), audit_log ROW EXCLUSIVE (the final audit insert), master_sheet_rows and
--      master_sheet_auto_pair_blocks ACCESS SHARE (the reads in the loop), master_sheet_runs SHARE (a read cannot be published between the last check and the commit),
--      profiles ROW SHARE (the foreign-key check of a link insert opens its parent, master_sheet_links.paired_by / auto_pair_checked_by; auth.users, the parent of
--      audit_log.actor_id, is NOT locked here: the audit insert runs outside the pair handler, so a wait on it is cut once by the item 3 backstop).
--      A failed attempt rolls back its subtransaction, so it keeps NONE of the locks it took; the batch sleeps 0.5 s holding nothing and tries again, at most 10 attempts
--      (~5 s), then re-raises 55P03 (the whole RPC; nothing was written). The only lock held across the sleeps is the ACCESS SHARE of the initial latest-read query on
--      master_sheet_runs, which conflicts with nothing but DDL.
--   2. Per pair, no waits: pg_try_advisory_xact_lock (busy => the pair is skipped), the link rows FOR UPDATE NOWAIT, the candidate FOR SHARE NOWAIT, a linked
--      namesake's link rows FOR KEY SHARE NOWAIT. The whole per-pair body is ONE subtransaction: lock_not_available (and the existing unique_violation: a person
--      paired this detachment first, theirs stands) skips that pair and releases what it took. A lock TIMEOUT (message 'canceling statement due to lock timeout', same
--      SQLSTATE) is re-raised instead and ends the call once. master_sheet_run_stale (P0001) is NOT caught: it still aborts the call.
--      A pair skipped by an eligibility CONTINUE keeps the locks it took until the batch commits: acceptable, the batch is sub-second and only ever waited ON.
--   3. The function SET clause adds lock_timeout = '500ms' (below deadlock_timeout) as a backstop for an implicit wait not listed above (it ends the whole call, see item 2).
--   4. The caller (lib/master-sheet/auto-pair.ts) retries a 55P03 twice, ~3 s apart, and then reports one constant-message error to Sentry; a busy moment only means that
--      day's pairs wait for the next daily run (every pair is offered again).
--
-- Guarantee: for every application write path (DML and row locks) the batch never waits while holding a lock; DDL on these tables is out of scope beyond the NOWAIT
-- reservations above. Function-only: same signature and return shape, safe for the running code. Verify after applying: pg_proc.proconfig has lock_timeout=500ms and
-- search_path, prosrc contains NOWAIT, SHARE ROW EXCLUSIVE and pg_try_advisory_xact_lock, EXECUTE for service_role only.

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.master_sheet_auto_pair(p_run_id uuid, p_pairs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '500ms'
AS $fn$
DECLARE
  v_latest uuid;
  v_pair   record;
  v_sid    text;
  v_det    uuid;
  v_rows   integer;
  v_live   boolean;
  v_slash  boolean;
  v_status text;
  v_name   text;
  v_norm   text;
  v_dupes  text[];
  v_ns     bigint;
  v_locked bigint;
  v_try    integer;
  v_err    text;
  v_audit  jsonb := '[]'::jsonb;
  v_done   jsonb := '[]'::jsonb;
BEGIN
  -- Not a session function: the service role is the only caller (EXECUTE below). Nothing to authorise per user.
  IF p_run_id IS NULL OR p_pairs IS NULL OR jsonb_typeof(p_pairs) <> 'array' THEN
    RETURN '[]'::jsonb;
  END IF;
  -- Fresh snapshot per statement is what makes the checks after a lock wait see what the writer ahead of us committed (as master_sheet_set_link).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'master_sheet_link_isolation' USING ERRCODE = 'P0001';
  END IF;

  -- The run the pairs were decided on must still be the latest successful read (set_link's latest-read rule): a newer read supersedes it.
  SELECT r.id INTO v_latest FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1;
  IF v_latest IS DISTINCT FROM p_run_id THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Every table lock of the call, NOWAIT, in one group retried while holding nothing (see the header, item 1). A failed attempt's subtransaction is rolled back, so
  -- the locks it got are released before the sleep; the last attempt re-raises 55P03 (lock_not_available) and the whole call ends with nothing written.
  FOR v_try IN 1..10 LOOP
    BEGIN
      LOCK TABLE public.detachments IN SHARE MODE NOWAIT;
      LOCK TABLE public.master_sheet_links IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      LOCK TABLE public.audit_log IN ROW EXCLUSIVE MODE NOWAIT;
      LOCK TABLE public.master_sheet_rows IN ACCESS SHARE MODE NOWAIT;
      LOCK TABLE public.master_sheet_auto_pair_blocks IN ACCESS SHARE MODE NOWAIT;
      LOCK TABLE public.master_sheet_runs IN SHARE MODE NOWAIT;
      LOCK TABLE public.profiles IN ROW SHARE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF v_try = 10 THEN
        RAISE;
      END IF;
    END;
    PERFORM pg_sleep(0.5);
  END LOOP;

  -- Normalised names held by more than one non-terminated detachment (any link state), computed ONCE per call: a pair whose name is not in this set has no
  -- namesake at all, so the per-pair namesake scan below (a non-inlinable regex function over every detachment) runs only for the few names that are.
  SELECT coalesce(array_agg(n.nn), '{}'::text[]) INTO v_dupes
    FROM (SELECT public.master_sheet_norm_name(d.name) AS nn FROM public.detachments d WHERE d.status <> 'terminated'
           GROUP BY 1 HAVING count(*) > 1) n;

  FOR v_pair IN
    SELECT e.value AS pair
      FROM jsonb_array_elements(p_pairs) AS e(value)
     WHERE jsonb_typeof(e.value) = 'object'
       AND jsonb_typeof(e.value -> 'sheet_row_id') = 'string'
       AND jsonb_typeof(e.value -> 'detachment_id') = 'string'
       AND jsonb_typeof(e.value -> 'detachment_name') = 'string'
       AND (e.value ->> 'detachment_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND btrim(e.value ->> 'sheet_row_id') <> ''
     ORDER BY e.value ->> 'sheet_row_id', e.value ->> 'detachment_id'
  LOOP
    v_sid := v_pair.pair ->> 'sheet_row_id';
    v_det := (v_pair.pair ->> 'detachment_id')::uuid;

    -- ONE subtransaction per pair: a lock another writer holds (lock_not_available) or a link a person made first (unique_violation) skips THIS pair, and the locks it
    -- took are released. A P0001 (master_sheet_run_stale) is not handled here and aborts the call.
    BEGIN
      -- Same two lock steps as master_sheet_set_link, but never waiting: a busy sheet row is skipped (the next daily run offers it again).
      IF NOT pg_try_advisory_xact_lock(hashtextextended('master_sheet_link|' || v_sid, 0)) THEN
        CONTINUE;
      END IF;
      PERFORM 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = v_sid ORDER BY l.sheet_row_id, l.id FOR UPDATE NOWAIT;

      -- The Row ID is held exactly once in that read, on a live row whose name has no slash (a combined row is never paired automatically).
      SELECT count(*), bool_and(s.is_live), bool_or(position('/' in s.name) > 0)
        INTO v_rows, v_live, v_slash
        FROM public.master_sheet_rows s
       WHERE s.run_id = p_run_id AND s.sheet_row_id = v_sid;
      IF v_rows <> 1 OR NOT coalesce(v_live, false) OR coalesce(v_slash, true) THEN
        CONTINUE;
      END IF;
      -- The row has no link and no skip at all.
      IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = v_sid) THEN
        CONTINUE;
      END IF;
      -- The detachment exists, is not terminated and is not linked to any sheet row.
      -- FOR SHARE NOWAIT: a rename (an UPDATE) waits for this call, so the name read here is the name that is written against; a writer that holds the row skips the pair.
      SELECT d.status, d.name INTO v_status, v_name FROM public.detachments d WHERE d.id = v_det FOR SHARE NOWAIT;
      IF NOT FOUND OR v_status = 'terminated' THEN
        CONTINUE;
      END IF;
      -- The match was made on the app-side NAME the caller offers: it must still be this detachment's exact name, and the target must still be the ONLY
      -- live, unlinked detachment whose name normalises to the offered one (master_sheet_norm_name = normalizeStoreName, the app's own rule: a renamed or new
      -- namesake such as "Harbor (Annex)" next to "Harbor" makes the match ambiguous). An empty normalised name is never exact.
      IF v_name IS DISTINCT FROM (v_pair.pair ->> 'detachment_name') THEN
        CONTINUE;
      END IF;
      v_norm := public.master_sheet_norm_name(v_name);
      IF v_norm = '' THEN
        CONTINUE;
      END IF;
      IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.detachment_id = v_det) THEN
        CONTINUE;
      END IF;
      -- Staff removed this very pair from an automatic link before.
      IF EXISTS (SELECT 1 FROM public.master_sheet_auto_pair_blocks b WHERE b.sheet_row_id = v_sid AND b.detachment_id = v_det) THEN
        CONTINUE;
      END IF;

      -- Namesake check, now that every lock for this pair is held and just before the link is written. The detachments table is share-locked since the top of the
      -- call, so the set cannot have changed (no rename / insert / reactivation can commit before this call does).
      IF v_norm = ANY (v_dupes) THEN
        -- A namesake that is linked is excluded from the ambiguity, so its link must stay until this call commits: an unpair (a DELETE under another sheet row's lock)
        -- would otherwise make this pair ambiguous after the fact. The namesake's link row is locked FOR KEY SHARE NOWAIT (it still blocks an unpair's DELETE, but not the
        -- mark-checked update), in (sheet_row_id, id) order, and the acceptance rests on the rows ACTUALLY locked: the namesake count and the locked-link count come from
        -- ONE statement, so a link that committed (or was deleted) between two statements can never count as locked when it was not. The pair is accepted only when every
        -- namesake has a locked link (a link row is unique per detachment); a namesake whose link was just deleted or is not committed leaves the counts apart and the pair is skipped.
        -- A link row another writer holds FOR UPDATE ends the pair here (lock_not_available, handled by this pair's subtransaction).
        -- Names and statuses are stable under the detachments table lock taken at the top of the call.
        SELECT (SELECT count(*) FROM public.detachments o
                 WHERE o.id <> v_det AND o.status <> 'terminated' AND public.master_sheet_norm_name(o.name) = v_norm),
               (SELECT count(*) FROM (SELECT ol.id FROM public.master_sheet_links ol JOIN public.detachments o ON o.id = ol.detachment_id
                                       WHERE o.id <> v_det AND o.status <> 'terminated' AND public.master_sheet_norm_name(o.name) = v_norm
                                       ORDER BY ol.sheet_row_id, ol.id FOR KEY SHARE OF ol NOWAIT) locked)
          INTO v_ns, v_locked;
        IF v_ns <> v_locked THEN
          CONTINUE;
        END IF;
      END IF;

      -- The checks above read after the lock steps; a read published meanwhile supersedes the one these pairs were decided on.
      IF (SELECT r.id FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1) IS DISTINCT FROM p_run_id THEN
        RAISE EXCEPTION 'master_sheet_run_stale' USING ERRCODE = 'P0001';
      END IF;

      INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, paired_by, auto_paired)
      VALUES (v_sid, v_det, NULL, NULL, true);
      v_done := v_done || jsonb_build_array(jsonb_build_object('sheet_row_id', v_sid, 'detachment_id', v_det));
      v_audit := v_audit || jsonb_build_array(jsonb_build_object('sheetRowId', v_sid, 'detachmentId', v_det));
    EXCEPTION WHEN lock_not_available OR unique_violation THEN
      -- A lock TIMEOUT (the 500 ms backstop: an implicit wait nothing above reserved, e.g. a foreign-key parent) has the same SQLSTATE as a NOWAIT refusal but
      -- must not be swallowed: the next pair would wait again while the batch holds its table locks. It is re-raised and ends the whole call once (nothing written).
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      IF v_err = 'canceling statement due to lock timeout' THEN
        RAISE;
      END IF;
      -- Busy (a staff writer holds a lock this pair needs) or a person paired this detachment to another row first (theirs stands): this pair is skipped.
      NULL;
    END;
  END LOOP;

  -- The audit row commits with the links (the same table and columns master_sheet_set_link writes): one event per call that wrote at least one pair.
  -- audit_log is already locked ROW EXCLUSIVE above, so this insert cannot wait on a table lock.
  IF jsonb_array_length(v_done) > 0 THEN
    INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
    VALUES (NULL, NULL, 'system', 'detachment.master_sheet.auto_pair', 'master_sheet', p_run_id::text,
            jsonb_build_object('runId', p_run_id, 'count', jsonb_array_length(v_done), 'pairs', v_audit));
  END IF;

  -- Last check, after every write: same last check as master_sheet_set_link, under the runs lock taken up front (SHARE conflicts with the ROW EXCLUSIVE of a
  -- publishing UPDATE / new run insert, so a read cannot be published between this check and the commit; one that was publishing already made the lock
  -- attempt fail up front, and a call that got the lock saw it in the checks above).
  IF jsonb_array_length(v_done) > 0
     AND (SELECT r.id FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1) IS DISTINCT FROM p_run_id THEN
    RAISE EXCEPTION 'master_sheet_run_stale' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_done;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_auto_pair(uuid, jsonb) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links and the blocks table admits no session. Service role only (the daily check, which decides the exact pairs in the app). Re-checks every rule of master_sheet_set_link pair plus no-slash and not-blocked; a failing pair is skipped, never raised; returns the pairs it actually wrote as a jsonb array of {sheet_row_id, detachment_id}, so the audit records what was written and not what was offered. NEVER WAITS while it holds a lock: every lock is NOWAIT / try, the table locks are retried (10 x 0.5 s, holding nothing while it sleeps) and then it raises 55P03 with nothing written; a pair whose rows a staff writer holds is skipped (#2808).';
REVOKE ALL ON FUNCTION public.master_sheet_auto_pair(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_auto_pair(uuid, jsonb) TO service_role;
