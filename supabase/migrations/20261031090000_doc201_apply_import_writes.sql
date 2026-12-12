-- 201 import: make every history event durable relative to its record write.
--
-- THE GAP. The import commit used to write records and licences through PostgREST (each call its own
-- transaction) and the history events in a LATER step. An attempt that wrote record X (A -> B) and died before
-- the event step, followed by an admin edit of X to C and a Finish, left no event: the retry sees X holding C
-- (neither the planned old value nor the target), skips it, and nothing proves the import ever changed it. A
-- manual edit on the HR documents page writes no history event, so the event would simply be lost. Writing the
-- event BEFORE the record fails the other way (a false event for a write that never landed), and a retry cannot
-- tell the two cases apart once the record holds a third value.
--
-- THE FIX. One SECURITY DEFINER function writes a chunk of record writes, licence writes and their events in ONE
-- transaction, so "the write landed" <=> "its event exists". It also serializes every call for one batch on the
-- batch row and re-checks the caller's claim under that lock, so a stale attempt past its lease writes nothing
-- once another attempt has taken over (or the batch was discarded or committed). Same shape as
-- doc201_apply_renewal (20260727090001 / 20260911140000), which writes a record and its event atomically.
--
-- ROLLOUT. The owner applies this migration on prod BEFORE the code merges. Old code never calls these
-- functions, so migration-first is safe; code without the migration fails on its first call with nothing written
-- (the claim is released and the admin sees a retry message). After an app rollback to the old code the
-- functions stay unused and the old separate-writes behaviour (and its gap) returns.
-- BACKOUT: DROP FUNCTION public.doc201_apply_import_writes(jsonb); DROP FUNCTION
-- public.doc201_prune_abandoned_previews(uuid, timestamptz). Nothing else depends on them.
-- Prod check after applying: both functions exist, prosecdef, proconfig has search_path + statement_timeout,
-- EXECUTE only for service_role; and SELECT rolconfig FROM pg_roles WHERE rolname = 'service_role' must show NO
-- statement_timeout, or one well above a 1,000-write call (~0.1 s locally). The function's own SET does NOT lift a
-- shorter role timeout: Postgres arms the statement timer once, from the session/role value, when PostgREST's outer
-- SELECT starts, and a SET inside the function does not re-arm it (same as the reseed RPCs' 600s SET).

-- BEGIN doc201-apply-import-writes
CREATE OR REPLACE FUNCTION public.doc201_apply_import_writes(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
  v_batch     uuid        := (p->>'batchId')::uuid;
  v_claimed   timestamptz := (p->>'claimedAt')::timestamptz;
  v_user      uuid        := (p->>'userId')::uuid;
  v_lesc      uuid        := NULLIF(p->>'lescTypeId', '')::uuid;
  v_status    text;
  v_plan_set  boolean;
  v_started   timestamptz;
  v_applied   int := 0;
  v_already   int := 0;
  v_skipped   int := 0;
  v_missing   int := 0;
  v_events    int := 0;
  v_confirmed int := 0;
  n_applied int; n_already int; n_skipped int; n_missing int; n_events int;
BEGIN
  -- 1. Fence + serialize. The row lock makes any two calls for one batch (a stale attempt past its lease and its
  --    takeover) run one after the other, so the NOT EXISTS event dedupe below cannot race. A batch that is no
  --    longer in preview is the "already committed" case; everything else that fails the claim is "claim lost":
  --    no row, no staged plan (Discard clears it together with the claim stamp), or a different claim stamp.
  SELECT b.status, b.commit_plan IS NOT NULL, b.commit_started_at
    INTO v_status, v_plan_set, v_started
    FROM public.doc201_import_batches b
   WHERE b.id = v_batch
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
  END IF;
  IF v_status <> 'preview' THEN
    RAISE EXCEPTION 'doc201_batch_committed' USING ERRCODE = 'P0001';
  END IF;
  IF NOT v_plan_set OR v_started IS DISTINCT FROM v_claimed THEN
    RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Record writes. Lock the target rows first (consistent id order; NO KEY UPDATE is what an UPDATE of a
  --    non-key column takes, and it does not block FK inserts that reference the row) so that what is classified
  --    below is still true when it is written, even against a concurrent admin edit.
  PERFORM 1
     FROM public.employee_document_records r
    WHERE (r.employee_id, r.document_type_id) IN (
            SELECT (w->>'employeeId')::uuid, (w->>'documentTypeId')::uuid
              FROM jsonb_array_elements(COALESCE(p->'recordWrites', '[]'::jsonb)) w)
    ORDER BY r.id
      FOR NO KEY UPDATE;

  --    Outcomes:
  --      insert, no row            -> applied (row created)
  --      insert, row holds target  -> already (nothing written; it is our own earlier write)
  --      insert, row holds other   -> skipped (created or changed by someone else since staging; left as is)
  --      update, prevExpiry KEY ABSENT (plan staged by an older deploy): unconditional UPDATE -> applied, or
  --                                   missing when no row matched (not counted as skipped, like the old path)
  --      update, row holds target  -> already (re-applies the patch, see the function comment)
  --      update, row holds prev    -> applied
  --      update, anything else / no row -> skipped
  --    The bound event is written for applied and already (and for a legacy update even when no row matched,
  --    exactly as the old commit did), at most once per (batch, employee, type).
  WITH w AS (
    SELECT (e->>'employeeId')::uuid        AS emp,
           (e->>'documentTypeId')::uuid    AS typ,
           (e->>'expiry')::date            AS expiry,
           e->>'op'                        AS op,
           CASE WHEN jsonb_typeof(e->'remindedThresholds') = 'array'
                THEN ARRAY(SELECT jsonb_array_elements_text(e->'remindedThresholds'))::int[]
                ELSE '{}'::int[] END       AS rt,
           (e ? 'prevExpiry')              AS has_prev,
           (e->>'prevExpiry')::date        AS prev,
           CASE WHEN jsonb_typeof(e->'event') = 'object' THEN e->'event' END AS ev
      FROM jsonb_array_elements(COALESCE(p->'recordWrites', '[]'::jsonb)) e
  ),
  ins AS (
    INSERT INTO public.employee_document_records
      (employee_id, document_type_id, expiry_date, reminded_thresholds, created_by, updated_by)
    SELECT w.emp, w.typ, w.expiry, w.rt, v_user, v_user FROM w WHERE w.op = 'insert'
    ON CONFLICT (employee_id, document_type_id) DO NOTHING
    RETURNING employee_id, document_type_id
  ),
  cur AS (
    SELECT w.*, (r.id IS NOT NULL) AS has_row, r.expiry_date AS cur_exp
      FROM w
      LEFT JOIN public.employee_document_records r ON r.employee_id = w.emp AND r.document_type_id = w.typ
  ),
  cls AS (
    SELECT cur.*,
           CASE
             WHEN cur.op = 'insert' THEN
               CASE WHEN EXISTS (SELECT 1 FROM ins WHERE ins.employee_id = cur.emp AND ins.document_type_id = cur.typ) THEN 'applied'
                    WHEN cur.has_row AND cur.cur_exp IS NOT DISTINCT FROM cur.expiry THEN 'already'
                    ELSE 'skipped' END
             WHEN NOT cur.has_row THEN CASE WHEN cur.has_prev THEN 'skipped' ELSE 'missing' END
             WHEN NOT cur.has_prev THEN 'applied'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.expiry THEN 'already'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.prev THEN 'applied'
             ELSE 'skipped'
           END AS outcome
      FROM cur
  ),
  upd AS (
    UPDATE public.employee_document_records r
       SET expiry_date = cls.expiry, reminded_thresholds = cls.rt, updated_by = v_user, updated_at = now()
      FROM cls
     WHERE cls.op = 'update' AND cls.outcome IN ('applied', 'already')
       AND r.employee_id = cls.emp AND r.document_type_id = cls.typ
    RETURNING r.id
  ),
  evs AS (
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
    SELECT DISTINCT ON (cls.emp, cls.typ)
           v_batch, cls.emp, cls.typ, cls.ev->>'kind', (cls.ev->>'oldExpiry')::date, (cls.ev->>'newExpiry')::date
      FROM cls
     WHERE cls.ev IS NOT NULL AND cls.outcome <> 'skipped'
       AND NOT EXISTS (SELECT 1 FROM public.employee_document_events x
                        WHERE x.batch_id = v_batch AND x.employee_id = cls.emp AND x.document_type_id = cls.typ)
    RETURNING id
  )
  SELECT count(*) FILTER (WHERE outcome = 'applied'),
         count(*) FILTER (WHERE outcome = 'already'),
         count(*) FILTER (WHERE outcome = 'skipped'),
         count(*) FILTER (WHERE outcome = 'missing'),
         (SELECT count(*) FROM evs)
    INTO n_applied, n_already, n_skipped, n_missing, n_events
    FROM cls;
  v_applied := v_applied + n_applied; v_already := v_already + n_already; v_skipped := v_skipped + n_skipped; v_missing := v_missing + n_missing;
  v_events := v_events + n_events;

  -- 3. Licence writes (employees.license_expiry_date; the licence is not an employee_document_records row).
  --    Same outcomes, keyed by employee id. The bound event's type is its own documentTypeId, else the
  --    batch's LESC type (lescTypeId); an event with neither cannot be stored and is dropped.
  PERFORM 1
     FROM public.employees em
    WHERE em.id IN (SELECT (w->>'employeeId')::uuid FROM jsonb_array_elements(COALESCE(p->'licenseWrites', '[]'::jsonb)) w)
    ORDER BY em.id
      FOR NO KEY UPDATE;

  WITH w AS (
    SELECT (e->>'employeeId')::uuid        AS emp,
           (e->>'expiry')::date            AS expiry,
           (e ? 'prevExpiry')              AS has_prev,
           (e->>'prevExpiry')::date        AS prev,
           CASE WHEN jsonb_typeof(e->'event') = 'object' THEN e->'event' END AS ev
      FROM jsonb_array_elements(COALESCE(p->'licenseWrites', '[]'::jsonb)) e
  ),
  cur AS (
    SELECT w.*, (em.id IS NOT NULL) AS has_row, em.license_expiry_date AS cur_exp
      FROM w LEFT JOIN public.employees em ON em.id = w.emp
  ),
  cls AS (
    SELECT cur.*,
           CASE
             WHEN NOT cur.has_row THEN CASE WHEN cur.has_prev THEN 'skipped' ELSE 'missing' END
             WHEN NOT cur.has_prev THEN 'applied'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.expiry THEN 'already'
             WHEN cur.cur_exp IS NOT DISTINCT FROM cur.prev THEN 'applied'
             ELSE 'skipped'
           END AS outcome
      FROM cur
  ),
  upd AS (
    UPDATE public.employees em
       SET license_expiry_date = cls.expiry
      FROM cls
     WHERE cls.outcome IN ('applied', 'already') AND em.id = cls.emp
    RETURNING em.id
  ),
  evs AS (
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
    SELECT DISTINCT ON (cls.emp, COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc))
           v_batch, cls.emp, COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc),
           cls.ev->>'kind', (cls.ev->>'oldExpiry')::date, (cls.ev->>'newExpiry')::date
      FROM cls
     WHERE cls.ev IS NOT NULL AND cls.outcome <> 'skipped'
       AND COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc) IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.employee_document_events x
                        WHERE x.batch_id = v_batch AND x.employee_id = cls.emp
                          AND x.document_type_id = COALESCE((cls.ev->>'documentTypeId')::uuid, v_lesc))
    RETURNING id
  )
  SELECT count(*) FILTER (WHERE outcome = 'applied'),
         count(*) FILTER (WHERE outcome = 'already'),
         count(*) FILTER (WHERE outcome = 'skipped'),
         count(*) FILTER (WHERE outcome = 'missing'),
         (SELECT count(*) FROM evs)
    INTO n_applied, n_already, n_skipped, n_missing, n_events
    FROM cls;
  v_applied := v_applied + n_applied; v_already := v_already + n_already; v_skipped := v_skipped + n_skipped; v_missing := v_missing + n_missing;
  v_events := v_events + n_events;

  -- 4. Unbound events: plan events with no write for their key (a newly_expired on an unchanged date).
  --    Idempotent per (batch, employee, type).
  WITH ev AS (
    SELECT (e->>'employeeId')::uuid AS emp, (e->>'documentTypeId')::uuid AS typ, e->>'kind' AS kind,
           (e->>'oldExpiry')::date AS old_expiry, (e->>'newExpiry')::date AS new_expiry
      FROM jsonb_array_elements(COALESCE(p->'events', '[]'::jsonb)) e
  ),
  ins AS (
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
    SELECT DISTINCT ON (ev.emp, ev.typ) v_batch, ev.emp, ev.typ, ev.kind, ev.old_expiry, ev.new_expiry
      FROM ev
     WHERE NOT EXISTS (SELECT 1 FROM public.employee_document_events x
                        WHERE x.batch_id = v_batch AND x.employee_id = ev.emp AND x.document_type_id = ev.typ)
    RETURNING id
  )
  SELECT count(*) INTO n_events FROM ins;
  v_events := v_events + n_events;

  -- 5. Renewal confirmations, under the same fence: HR's file confirmed these pending submissions - close them
  --    and clear their markers on the records. The same two statements the old commit ran.
  IF jsonb_typeof(p->'confirmSubmissionIds') = 'array' AND jsonb_array_length(p->'confirmSubmissionIds') > 0 THEN
    WITH conf AS (
      UPDATE public.doc201_renewal_submissions s
         SET status = 'confirmed_by_import', decided_at = now(), updated_at = now()
       WHERE s.id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x)
         AND s.status = 'pending'
      RETURNING s.id
    )
    SELECT count(*) INTO v_confirmed FROM conf;
    UPDATE public.employee_document_records r
       SET pending_renewal_id = NULL
     WHERE r.pending_renewal_id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x);
  END IF;

  RETURN jsonb_build_object(
    'applied', v_applied, 'already', v_already, 'skipped', v_skipped, 'missing', v_missing,
    'eventsInserted', v_events, 'confirmed', v_confirmed);
END;
$$;

COMMENT ON FUNCTION public.doc201_apply_import_writes(jsonb) IS
  'Atomic writer for one chunk of a 201 import commit (see 20261031090000): record writes, licence writes and their '
  'history events in ONE transaction, fenced on the batch claim. p = {batchId, claimedAt, userId, lescTypeId, '
  'recordWrites[], licenseWrites[], events[], confirmSubmissionIds[]}; each write carries {employeeId, documentTypeId, '
  'expiry, op, remindedThresholds, prevExpiry (key ABSENT = legacy unconditional update), event{kind,oldExpiry,newExpiry}}. '
  'Raises doc201_claim_lost (no staged plan, wrong claim stamp, missing batch) or doc201_batch_committed (status <> preview). '
  'Returns {applied, already, skipped, missing, eventsInserted, confirmed}. '
  'THE ALREADY RULE - do not "fix" it: a row that holds the planned target counts as OUR earlier write (applied by an '
  'attempt that died or was replayed), so it keeps or gets its event and an update is re-stamped with the same patch, '
  'exactly as the old commit''s expiryStillMatches filter did. Only a row holding NEITHER the old nor the target value '
  'is skipped, and a skipped row never gets an event from this call. Events are never deleted by the commit: a stored '
  'event proves its write landed, and the write and its event are one transaction, so an admin edit after a crash can '
  'no longer separate them. Legacy plans (no prevExpiry key) stay unconditional and write their event even when no row '
  'matched. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_apply_import_writes(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_apply_import_writes(jsonb) TO service_role;

-- Abandoned-preview cleanup, moved into SQL so the eligibility check cannot be truncated. The old client-side
-- version read the events of up to 50 candidate batches in ONE select (1,000-row cap, errors ignored): a batch
-- hidden by the truncation was deleted and its events cascaded away. Here nothing is read client-side: candidates
-- are locked (a batch a writer holds is skipped), and only those with NO event are deleted. A preview whose claim
-- is live (stamped within the 10-minute lease, DOC201_COMMIT_LEASE_MINUTES in unfinished.ts) but whose plan is not
-- staged yet is left alone too.
CREATE OR REPLACE FUNCTION public.doc201_prune_abandoned_previews(p_keep uuid, p_cutoff timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '120s'
AS $$
DECLARE
  v_deleted int;
BEGIN
  WITH cand AS (
    SELECT b.id
      FROM public.doc201_import_batches b
     WHERE b.status = 'preview'
       AND b.commit_plan IS NULL
       AND b.created_at < p_cutoff
       AND b.id IS DISTINCT FROM p_keep
       AND (b.commit_started_at IS NULL OR b.commit_started_at < now() - interval '10 minutes')
       AND NOT EXISTS (SELECT 1 FROM public.employee_document_events e WHERE e.batch_id = b.id)
     ORDER BY b.created_at, b.id
     LIMIT 50
       FOR UPDATE SKIP LOCKED
  ),
  del AS (
    DELETE FROM public.doc201_import_batches b
     USING cand
     WHERE b.id = cand.id
       AND b.status = 'preview' AND b.commit_plan IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.employee_document_events e WHERE e.batch_id = b.id)
    RETURNING b.id
  )
  SELECT count(*) INTO v_deleted FROM del;
  RETURN v_deleted;
END;
$$;

COMMENT ON FUNCTION public.doc201_prune_abandoned_previews(uuid, timestamptz) IS
  'Deletes up to 50 abandoned 201-import previews (status preview, no staged plan, older than p_cutoff, not p_keep, '
  'no live claim) that have NO history event; returns how many. Locks candidates with SKIP LOCKED so a batch an import '
  'writer holds is skipped. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_prune_abandoned_previews(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_prune_abandoned_previews(uuid, timestamptz) TO service_role;
-- END doc201-apply-import-writes
