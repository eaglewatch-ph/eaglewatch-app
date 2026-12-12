-- Import helpers of the renewal marker protocol: doc201_import_marker_locks + doc201_import_confirm_step (#2619 PR-1 of 3, also #2629).
--
-- WHAT. Two NEW internal functions (no EXECUTE for anyone: only doc201_apply_import_writes, restated by 20270107100300, calls them).
--   (A) doc201_import_marker_locks takes K(emp, type) for every listed submission, sorted, before the import takes any record / employee / submission lock.
--   (B) doc201_import_confirm_step is step 5 of the import moved out of its body (the restate would not fit one file otherwise): the 20270105100000
--       text plus (1) the STAGING FENCE (a submission whose updated_at moved since staging is not confirmed), (2) a marker clear that never touches the
--       marker of a pending or approved submission, (3) skippedMarkerIds + fenceSkipped in the result, (4) a clear-only mode (confirmSubmissionIds = [],
--       clearMarkerSubmissionIds = [ids]) that confirms nothing.
-- WHY. #2629: a skipped marker (a row another transaction held at the clear) was retried by replaying the confirm list cut to confirmedIds, which holds only
-- the ids that stand confirmed_by_import, so the marker of a REJECTED submission was dropped for good and the guard's next renewal was refused. And the
-- unconditional clear removed the marker of an approved submission mid-copy, and a replay confirmed a submission HR had reopened after staging.
-- SET lists: SECURITY DEFINER, SET search_path = public ONLY (no lock_timeout, no statement_timeout): both inherit the import's 120s, so a wait on K is
-- bounded by it exactly as step 2's record waits are.
--
-- PRE-CHECK / EFFECT (owner go for this migration; dry run first inside begin; ... rollback;): both functions are new; afterwards proconfig =
-- {search_path=public} and EXECUTE for NOBODY (service_role included) on both. Needs no other migration of this PR; the import restate 20270107100300 needs this file first.
-- BACKOUT: the functions are inert unless the import body calls them; a DB restore of the import body (newest-first, plan 5.5) leaves them unused.

-- (A) The marker locks of one import call: K(emp, type) for every submission the call confirms or only clears, ascending by lock hash.
CREATE OR REPLACE FUNCTION public.doc201_import_marker_locks(p jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_k bigint;
BEGIN
  -- An explicit loop over the SORTED distinct keys (never a SELECT-list side effect), so two imports with overlapping lists in opposite order take the
  -- same order. The key is the one of doc201_marker_lock (same expression). The employee and type of a submission never change: a plain read is enough.
  FOR v_k IN
    SELECT DISTINCT pg_catalog.hashtextextended('doc201_marker|' || s.employee_id::text || '|' || s.document_type_id::text, 0)
      FROM public.doc201_renewal_submissions s
     WHERE s.id IN (SELECT x::uuid FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(p->'confirmSubmissionIds') = 'array' THEN p->'confirmSubmissionIds' ELSE '[]'::jsonb END) x
                    UNION
                    SELECT x::uuid FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(p->'clearMarkerSubmissionIds') = 'array' THEN p->'clearMarkerSubmissionIds' ELSE '[]'::jsonb END) x)
     ORDER BY 1
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(v_k);
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.doc201_import_marker_locks(jsonb) IS
  'INTERNAL (no EXECUTE for anyone): takes the marker lock K(employee, type) (doc201_marker_lock''s key) for every submission in p.confirmSubmissionIds and p.clearMarkerSubmissionIds, in ascending key order. Called by doc201_apply_import_writes right after its batch fence, before any record / employee / submission lock. SET search_path = public only: it inherits the import''s 120s statement timeout.';
REVOKE ALL ON FUNCTION public.doc201_import_marker_locks(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- (B) Step 5 of the import (renewal confirmations), moved out of doc201_apply_import_writes so that body stays near its size: the 20270105100000 step 5
-- text byte for byte, plus the marked "doc201-marker" blocks (a block that replaces lines keeps them as "-- doc201-marker: was <line>").
-- Returns {confirmed, markersSkipped, confirmedIds, skippedMarkerIds, fenceSkipped}. confirmedIds and markersSkipped keep their 20270105100000 meaning
-- (the deployed caller reads them); skippedMarkerIds are the submissions whose clear-eligible marker is still in place; fenceSkipped = submissions the
-- staging fence left pending.
CREATE OR REPLACE FUNCTION public.doc201_import_confirm_step(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_confirmed int := 0;
  v_markers_skipped int := 0;
  v_conf_ids  uuid[];
  v_conf_id   uuid;
  v_import_confirmed uuid[] := '{}'::uuid[];   -- the ids of p.confirmSubmissionIds that stand confirmed_by_import after step 5 (this call's or an earlier one's)
  v_confirm_all uuid[];   -- every id of p.confirmSubmissionIds (the ones this call is asked to close, pending or not)
  -- doc201-marker: begin
  v_clear_all uuid[];     -- the confirm ids plus p.clearMarkerSubmissionIds (a clear-only replay confirms nothing)
  v_skipped_ids uuid[] := '{}'::uuid[];
  v_fence_skipped int := 0;
  v_fences jsonb := CASE WHEN jsonb_typeof(p->'confirmSubmissionFences') = 'object' THEN p->'confirmSubmissionFences' ELSE '{}'::jsonb END;
  v_stored jsonb;         -- the fences of the locked batch's commit_plan (what an older worker's request cannot carry)
  v_rel    record;
  -- doc201-marker: end
BEGIN
  v_confirm_all := ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(
                           CASE WHEN jsonb_typeof(p->'confirmSubmissionIds') = 'array' THEN p->'confirmSubmissionIds' ELSE '[]'::jsonb END) x);
  -- doc201-marker: begin
  v_clear_all := v_confirm_all || ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(
                           CASE WHEN jsonb_typeof(p->'clearMarkerSubmissionIds') = 'array' THEN p->'clearMarkerSubmissionIds' ELSE '[]'::jsonb END) x);
  -- A request WITHOUT a confirmSubmissionFences key (a Finish served by an older app build, a replay) must not drop a fence the staged plan already
  -- holds: the batch row is locked by the caller, its commit_plan carries confirmedSubmissionFences. Only a plan with no stored fences either (staged
  -- by an older deploy) confirms unfenced.
  IF NOT (p ? 'confirmSubmissionFences') THEN
    SELECT b.commit_plan->'confirmedSubmissionFences' INTO v_stored FROM public.doc201_import_batches b WHERE b.id = (p->>'batchId')::uuid;
    IF jsonb_typeof(v_stored) = 'object' THEN v_fences := v_stored; END IF;
  END IF;
  -- doc201-marker: end

  -- 5. Renewal confirmations, under the same fence: HR's file confirmed these pending submissions - close them
  --    and clear their markers on the records. The same two statements the old commit ran.
  -- doc201-marker: begin
  IF cardinality(v_clear_all) > 0 THEN
  -- doc201-marker: was   IF jsonb_typeof(p->'confirmSubmissionIds') = 'array' AND jsonb_array_length(p->'confirmSubmissionIds') > 0 THEN
  -- doc201-marker: end
    WITH conf AS (
      UPDATE public.doc201_renewal_submissions s
         SET status = 'confirmed_by_import', decided_at = now(), updated_at = now()
       WHERE s.id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x)
         AND s.status = 'pending'
         -- doc201-marker: begin
         -- the staging fence: a submission whose updated_at moved since the plan was staged (a reject -> reopen, a promise edit, a failed approve) is
         -- NOT confirmed; an id with no fence (a plan staged by an older deploy, or a replay's list) is confirmed as before. Compared as timestamptz.
         -- The fences are the request's, else the staged plan's (above).
         AND (NOT (v_fences ? s.id::text) OR s.updated_at = (v_fences->>(s.id::text))::timestamptz)
         -- doc201-marker: end
      RETURNING s.id
    )
    -- doc201-carry: begin
    SELECT count(*), array_agg(conf.id ORDER BY conf.id) INTO v_confirmed, v_conf_ids FROM conf;
    -- doc201-carry: was     SELECT count(*) INTO v_confirmed FROM conf;
    -- doc201-carry: end
    -- doc201-marker: begin
    -- still pending after the UPDATE and carrying a fence = the fence did not match: counted, left pending for HR (its marker is kept below)
    SELECT count(*) INTO v_fence_skipped FROM public.doc201_renewal_submissions s
     WHERE s.id = ANY (v_confirm_all) AND s.status = 'pending' AND v_fences ? s.id::text;
    -- doc201-marker: end
    -- doc201-marker: begin
    -- A REJECTED / withdrawn submission's marker is released exactly as the reject cleanup releases it (doc201_marker_release_row: a bare five-column
    -- stub is deleted, any other record just loses its marker), so the final state does not depend on which of the import and the cleanup ran first.
    -- Same no-wait rule as the clear below: only rows this transaction can lock now; a held row is left for the skipped-marker replay.
    -- Only the submission's OWN (employee, type) record: K covers just that key, and the helper never deletes a record found by marker alone. A marker
    -- displaced onto another type's record (a hand type change) is only nulled by the plain clear below.
    FOR v_rel IN
      SELECT m.id AS rec_id, m.pending_renewal_id AS sub_id FROM public.employee_document_records m
       WHERE m.pending_renewal_id = ANY (v_clear_all)
         AND EXISTS (SELECT 1 FROM public.doc201_renewal_submissions x WHERE x.id = m.pending_renewal_id AND x.status IN ('rejected', 'withdrawn')
                        AND x.employee_id = m.employee_id AND x.document_type_id = m.document_type_id)
         FOR NO KEY UPDATE SKIP LOCKED
    LOOP
      PERFORM public.doc201_marker_release_row(v_rel.sub_id, v_rel.rec_id, ARRAY['rejected', 'withdrawn']);
    END LOOP;
    -- doc201-marker: end
    -- doc201-import-lock-order: begin
    -- The marker clear never WAITS for a record lock (a wait here is the submission -> record half of the cycle). Rows locked in step 2
    -- are ours and are never skipped; a row another transaction holds at this instant is skipped and keeps its marker, counted below
    -- as markersSkipped and logged by the caller. Was:
    --   UPDATE public.employee_document_records r SET pending_renewal_id = NULL
    --    WHERE r.pending_renewal_id IN (SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x);
    UPDATE public.employee_document_records r
       SET pending_renewal_id = NULL
     WHERE r.id IN (SELECT m.id FROM public.employee_document_records m
    -- doc201-marker: begin
                     WHERE m.pending_renewal_id = ANY (v_clear_all)
                       -- a pending submission is a reopened one the import did not confirm, an approved one is mid-approval: both keep their marker.
                       -- A rejected / withdrawn marker on the submission's own (employee, type) record is the release loop's alone: a rejection can commit
                       -- between the two statements, and a plain clear of a bare stub's marker would strand the stub (the cleanup finds no marker).
                       AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions x
                                        WHERE x.id = m.pending_renewal_id
                                          AND (x.status IN ('pending', 'approved')
                                               OR (x.status IN ('rejected', 'withdrawn') AND x.employee_id = m.employee_id AND x.document_type_id = m.document_type_id)))
    -- doc201-marker: was                      WHERE m.pending_renewal_id = ANY (v_confirm_all)
    -- doc201-marker: end
                       FOR NO KEY UPDATE SKIP LOCKED);
    -- doc201-marker: begin
    -- the rows STILL eligible for the clear (a row another transaction held): counted, and their submission ids returned so the caller can replay a
    -- clear-only call for exactly those (#2629: the old result held only the ids that stand confirmed_by_import, so a rejected one was dropped)
    SELECT count(*), COALESCE(array_agg(DISTINCT r.pending_renewal_id), '{}'::uuid[]) INTO v_markers_skipped, v_skipped_ids
      FROM public.employee_document_records r
     WHERE r.pending_renewal_id = ANY (v_clear_all)
       AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions x WHERE x.id = r.pending_renewal_id AND x.status IN ('pending', 'approved'));
    -- doc201-marker: was     SELECT count(*) INTO v_markers_skipped FROM public.employee_document_records r WHERE r.pending_renewal_id = ANY (v_confirm_all);
    -- doc201-marker: end
    -- Returned so the caller's replay of a skipped marker can be scoped to what the import confirmed (a rejected submission HR reopens
    -- between the two calls is pending again, and a replay of the whole list would confirm it).
    v_import_confirmed := ARRAY(SELECT s.id FROM public.doc201_renewal_submissions s
                                 WHERE s.id = ANY (v_confirm_all) AND s.status = 'confirmed_by_import' ORDER BY s.id);
    -- doc201-import-lock-order: end
    -- doc201-carry: begin
    -- R6-2 / R9-1 / R8-2: the closed submissions' hard-copy commitments follow the paper to the record's current generation (the one the
    -- writes above, or an earlier call of this commit, minted -- or the unchanged one when the date did not move), flagged
    -- version_check = mismatch when the record's expiry is not the submission's proposed expiry. Only the submissions THIS call closed:
    -- a replay finds none pending, so a re-commit of the same file adds nothing. Id order = a consistent advisory-lock order.
    FOREACH v_conf_id IN ARRAY COALESCE(v_conf_ids, '{}'::uuid[]) LOOP
      PERFORM public.doc201_carry_on_close(v_conf_id);
    END LOOP;
    -- doc201-carry: end
  END IF;

  RETURN jsonb_build_object(
    'confirmed', v_confirmed, 'markersSkipped', v_markers_skipped, 'confirmedIds', to_jsonb(v_import_confirmed),
    'skippedMarkerIds', to_jsonb(v_skipped_ids), 'fenceSkipped', v_fence_skipped);
END;
$$;

COMMENT ON FUNCTION public.doc201_import_confirm_step(jsonb) IS
  'INTERNAL (no EXECUTE for anyone): step 5 of doc201_apply_import_writes. Confirms the pending submissions of p.confirmSubmissionIds (pending -> confirmed_by_import) that the staging fence p.confirmSubmissionFences ({id: updated_at text}, compared as timestamptz; an id without a fence is unfenced; a request WITHOUT the key uses the fences stored in the locked batch''s commit_plan, and is unfenced only when the plan has none either) still matches; clears the record markers of p.confirmSubmissionIds and p.clearMarkerSubmissionIds whose submission is NOT pending or approved (FOR NO KEY UPDATE SKIP LOCKED: a held row is skipped, never waited on; a rejected / withdrawn one on the submission''s own record goes through doc201_marker_release_row only, so a bare stub is deleted as the reject cleanup would; on another type''s record only the marker is nulled); carries each submission it closed. Returns {confirmed, markersSkipped, confirmedIds, skippedMarkerIds, fenceSkipped}. SET search_path = public only: it inherits the import''s 120s statement timeout and K / record locks.';
REVOKE ALL ON FUNCTION public.doc201_import_confirm_step(jsonb) FROM PUBLIC, anon, authenticated, service_role;
