-- 20270321100000_beyond_12_keep_no_recall_answer.sql
-- A "No guard was recalled" answer is kept on a Beyond 12 report saved as Initial (issue #564). Until now it was stored nowhere: the report
-- then said the recalled guard was to follow, and "Complete as Final" asked the question again.
--
-- One new column, and three functions restated from their latest definitions, changed only for that column:
--   beyond12__clean_report (20261205100100)  the key no_guard_recalled joins the allowed list;
--   beyond12_file          (20261205100100)  stores it;
--   beyond12_update        (20261217100000)  stores it; an absent key counts as false.
-- The stored value is true only for a 'beyond_12_hours' report whose RESULTING row has all four recalled fields blank, so a filled field or an
-- Unmanned Post clears it. A no_guard_recalled that is neither a JSON boolean nor null (after blank strings become null) ends in the functions'
-- existing 22023 path. beyond12__missing_final is unchanged (a Final already follows from the four blanks plus a reason). No backfill: an old
-- Initial that said "No" cannot be told from one still to follow.
--
-- GRANTS. No table grant and no policy change: the SELECT grant covers the column and writes stay with these functions. CREATE OR REPLACE
-- (never DROP + CREATE); the function grants are re-stated as in the source files.
--
-- Re-runnable as a whole (ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION).

-- 1. column -------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.beyond_12_hours ADD COLUMN IF NOT EXISTS no_guard_recalled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.beyond_12_hours.no_guard_recalled IS 'The supervisor answered "No guard was recalled". True only for a beyond_12_hours report with all four recalled fields blank.';

-- 2. beyond12__clean_report ------------------------------------------------------------------------------------------------------
-- The 16 report keys, blank strings -> null, text fields trimmed; anything else in the payload is dropped.
CREATE OR REPLACE FUNCTION public.beyond12__clean_report(p_report jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp
AS $fn$
  SELECT coalesce(jsonb_object_agg(
    e.k,
    CASE
      WHEN jsonb_typeof(e.v) = 'string' AND btrim(e.v #>> '{}') = '' THEN 'null'::jsonb
      WHEN jsonb_typeof(e.v) = 'string' AND e.k IN ('post_assigned', 'reason', 'reported_by_name') THEN to_jsonb(btrim(e.v #>> '{}'))
      ELSE e.v
    END), '{}'::jsonb)
  FROM jsonb_each(p_report) AS e(k, v)
  WHERE e.k = ANY (ARRAY['report_type','guard_id','incident_date','shift','post_assigned','reason','regular_end_at','time_out_at','recalled_guard_id',
                         'recalled_at','recalled_time_in_at','recalled_duty_end_at','unmanned_from_at','hazard_pay','reported_by_name','no_guard_recalled'])
$fn$;

REVOKE ALL ON FUNCTION public.beyond12__clean_report(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- 3. beyond12_file ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.beyond12_file(
  p_detachment_id uuid,
  p_report jsonb,
  p_stage text,
  p_client_submission_id uuid,
  p_allow_duplicate boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor text;
  v_id uuid;
  v_stage text;
  v_clean jsonb;
  r public.beyond_12_hours;
  v_bad text[] := '{}';
  v_guard_det uuid;
  v_store uuid;
  v_dup uuid;
BEGIN
  v_actor := public.beyond12__writer(false);
  IF p_client_submission_id IS NULL THEN
    RAISE EXCEPTION 'beyond12_file: client_submission_id is required' USING ERRCODE = '22023';
  END IF;

  -- Replay (R3-2): only identity precedes it. A retry of a filing that already committed answers with the first id even if the caller's
  -- coverage changed meanwhile, and it never touches the current state.
  SELECT b.id, b.stage INTO v_id, v_stage FROM public.beyond_12_hours b
   WHERE b.client_submission_id = p_client_submission_id AND b.submitted_by = auth.uid();
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'replayed', 'id', v_id, 'stage', v_stage);
  END IF;

  IF p_stage IS NULL OR p_stage NOT IN ('initial', 'final') THEN
    RAISE EXCEPTION 'beyond12_file: stage must be initial or final' USING ERRCODE = '22023';
  END IF;
  IF p_report IS NULL OR jsonb_typeof(p_report) <> 'object' THEN
    RAISE EXCEPTION 'beyond12_file: report must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF p_detachment_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = p_detachment_id) THEN
    RAISE EXCEPTION 'beyond12_file: unknown detachment' USING ERRCODE = '22023';
  END IF;
  IF v_actor <> 'tier' AND NOT public.beyond12__covers(p_detachment_id) THEN
    RAISE EXCEPTION 'beyond12_file: you do not cover this detachment' USING ERRCODE = '42501';
  END IF;

  v_clean := public.beyond12__clean_report(p_report);
  -- jsonb_populate_record would read "yes" or 1 as true. An absent key makes this NULL, which does not raise.
  IF jsonb_typeof(v_clean -> 'no_guard_recalled') NOT IN ('boolean', 'null') THEN
    RAISE EXCEPTION 'beyond12_file: a report value has the wrong format' USING ERRCODE = '22023';
  END IF;
  BEGIN
    r := jsonb_populate_record(NULL::public.beyond_12_hours, v_clean);
  EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'beyond12_file: a report value has the wrong format' USING ERRCODE = '22023';
  END;
  IF r.report_type IS NULL OR r.report_type NOT IN ('beyond_12_hours', 'unmanned_post') THEN
    RAISE EXCEPTION 'beyond12_file: unknown report_type' USING ERRCODE = '22023';
  END IF;
  IF r.guard_id IS NULL THEN v_bad := array_append(v_bad, 'guard_id'); END IF;
  IF r.incident_date IS NULL THEN v_bad := array_append(v_bad, 'incident_date'); END IF;
  IF cardinality(v_bad) > 0 THEN
    RETURN jsonb_build_object('status', 'invalid', 'missing', to_jsonb(v_bad));
  END IF;

  -- Eligibility (R1-8 / R3-1): the extending guard must be an active-workforce guard, on the picked detachment unless the caller is admin tier;
  -- a recalled / covering guard may belong to any detachment but must be an eligible guard.
  IF NOT public.beyond12__guard_eligible(r.guard_id) THEN v_bad := array_append(v_bad, 'guard_id'); END IF;
  IF r.recalled_guard_id IS NOT NULL AND NOT public.beyond12__guard_eligible(r.recalled_guard_id) THEN v_bad := array_append(v_bad, 'recalled_guard_id'); END IF;
  IF cardinality(v_bad) > 0 THEN
    RETURN jsonb_build_object('status', 'invalid', 'missing', to_jsonb(v_bad));
  END IF;
  SELECT e.detachment_id, e.store_id INTO v_guard_det, v_store FROM public.employees e WHERE e.id = r.guard_id;
  IF v_actor <> 'tier' AND v_guard_det IS DISTINCT FROM p_detachment_id THEN
    RETURN jsonb_build_object('status', 'guard_moved', 'missing', to_jsonb(ARRAY['guard_id']));
  END IF;

  r.stage := p_stage;
  r.detachment_id := p_detachment_id;
  v_bad := public.beyond12__inconsistent(r);
  IF p_stage = 'final' THEN v_bad := v_bad || public.beyond12__missing_final(r); END IF;
  IF cardinality(v_bad) > 0 THEN
    RETURN jsonb_build_object('status', 'invalid',
      'missing', to_jsonb(ARRAY(SELECT q.x FROM (SELECT DISTINCT u.x FROM unnest(v_bad) AS u(x)) q ORDER BY q.x COLLATE "C")));
  END IF;

  -- One writer per incident (guard, date, type): the duplicate check and the insert cannot interleave with another filing of the same incident.
  PERFORM pg_advisory_xact_lock(hashtextextended('beyond12:' || r.guard_id::text || ':' || r.incident_date::text || ':' || r.report_type, 0));

  SELECT b.id, b.stage INTO v_id, v_stage FROM public.beyond_12_hours b
   WHERE b.client_submission_id = p_client_submission_id AND b.submitted_by = auth.uid();
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'replayed', 'id', v_id, 'stage', v_stage);
  END IF;

  SELECT b.id INTO v_dup FROM public.beyond_12_hours b
   WHERE b.guard_id = r.guard_id AND b.incident_date = r.incident_date AND b.report_type = r.report_type AND b.review_status <> 'acknowledged'
   ORDER BY b.created_at, b.id LIMIT 1;
  IF v_dup IS NOT NULL AND NOT coalesce(p_allow_duplicate, false) THEN
    RETURN jsonb_build_object('status', 'duplicate', 'duplicate_id', v_dup);
  END IF;

  INSERT INTO public.beyond_12_hours (
    guard_id, submitted_by, store_id, report_type, incident_date, reason, client_submission_id,
    stage, filed_via, detachment_id, shift, post_assigned, regular_end_at, time_out_at,
    recalled_guard_id, recalled_at, recalled_time_in_at, recalled_duty_end_at, unmanned_from_at,
    hazard_pay, reported_by_name, finalized_at, finalized_by, duplicate_override, no_guard_recalled)
  VALUES (
    r.guard_id, auth.uid(), v_store, r.report_type, r.incident_date, r.reason, p_client_submission_id,
    p_stage, 'supervisor', p_detachment_id, r.shift, r.post_assigned, r.regular_end_at, r.time_out_at,
    r.recalled_guard_id, r.recalled_at, r.recalled_time_in_at, r.recalled_duty_end_at, r.unmanned_from_at,
    r.hazard_pay, r.reported_by_name,
    CASE WHEN p_stage = 'final' THEN now() END, CASE WHEN p_stage = 'final' THEN auth.uid() END,
    v_dup IS NOT NULL,
    coalesce(r.no_guard_recalled, false) AND r.report_type = 'beyond_12_hours'
      AND r.recalled_guard_id IS NULL AND r.recalled_at IS NULL AND r.recalled_time_in_at IS NULL AND r.recalled_duty_end_at IS NULL)
  ON CONFLICT (client_submission_id) WHERE client_submission_id IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    -- the same client_submission_id was committed by a concurrent call (possibly with a different incident, which the incident lock does not serialise)
    SELECT b.id, b.stage INTO v_id, v_stage FROM public.beyond_12_hours b
     WHERE b.client_submission_id = p_client_submission_id AND b.submitted_by = auth.uid();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'beyond12_file: client_submission_id is already used' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('status', 'replayed', 'id', v_id, 'stage', v_stage);
  END IF;
  RETURN jsonb_build_object('status', 'created', 'id', v_id, 'stage', p_stage);
END
$fn$;

-- 4. beyond12_update -------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.beyond12_update(
  p_id uuid,
  p_expected_updated_at timestamptz,
  p_op_id uuid,
  p_report jsonb,
  p_finalize boolean,
  p_allow_duplicate boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor text;
  r public.beyond_12_hours;
  n public.beyond_12_hours;
  v_clean jsonb;
  v_bad text[] := '{}';
  v_final boolean;
  v_became_final boolean;
  v_cleared boolean;
  v_guard_changed boolean;
  v_key_changed boolean;
  v_store uuid;
  v_new_guard_det uuid;
  v_dup uuid;
  v_ts timestamptz;
BEGIN
  v_actor := public.beyond12__writer(false);
  IF p_op_id IS NULL OR p_expected_updated_at IS NULL OR p_report IS NULL OR jsonb_typeof(p_report) <> 'object' THEN
    RAISE EXCEPTION 'beyond12_update: op id, expected version and a report object are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO r FROM public.beyond_12_hours b WHERE b.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'beyond12_update: unknown report' USING ERRCODE = 'P0002';
  END IF;

  -- Replay (R2-2): this op already committed; answer before any state check can refuse it, write nothing, clear nothing.
  IF p_op_id = ANY (r.applied_op_ids) THEN
    RETURN jsonb_build_object('status', 'replayed', 'id', r.id, 'stage', r.stage);
  END IF;

  IF v_actor <> 'tier' AND NOT public.beyond12__covers(r.detachment_id) THEN
    RAISE EXCEPTION 'beyond12_update: you do not cover this detachment' USING ERRCODE = '42501';
  END IF;
  IF r.filed_via = 'guard' OR (r.deployment_ack_at IS NOT NULL AND r.manhour_ack_at IS NOT NULL) THEN
    RETURN jsonb_build_object('status', 'locked', 'id', r.id);
  END IF;
  IF r.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status', 'stale', 'id', r.id);
  END IF;

  v_clean := public.beyond12__clean_report(p_report);
  -- jsonb_populate_record would read "yes" or 1 as true. An absent key makes this NULL, which does not raise.
  IF jsonb_typeof(v_clean -> 'no_guard_recalled') NOT IN ('boolean', 'null') THEN
    RAISE EXCEPTION 'beyond12_update: a report value has the wrong format' USING ERRCODE = '22023';
  END IF;
  BEGIN
    n := jsonb_populate_record(r, v_clean);   -- absent keys keep the stored value, an explicit null clears it
  EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'beyond12_update: a report value has the wrong format' USING ERRCODE = '22023';
  END;
  IF n.report_type IS NULL OR n.report_type NOT IN ('beyond_12_hours', 'unmanned_post') THEN
    RAISE EXCEPTION 'beyond12_update: unknown report_type' USING ERRCODE = '22023';
  END IF;
  IF n.guard_id IS NULL THEN v_bad := array_append(v_bad, 'guard_id'); END IF;
  IF n.incident_date IS NULL THEN v_bad := array_append(v_bad, 'incident_date'); END IF;
  IF cardinality(v_bad) > 0 THEN
    RETURN jsonb_build_object('status', 'invalid', 'id', r.id, 'missing', to_jsonb(v_bad));
  END IF;

  -- Eligibility of CHANGED references only (R3-1): a guard who resigned or transferred after the Initial must not strand the report.
  v_guard_changed := n.guard_id IS DISTINCT FROM r.guard_id;
  v_store := r.store_id;
  IF v_guard_changed THEN
    IF NOT public.beyond12__guard_eligible(n.guard_id) THEN v_bad := array_append(v_bad, 'guard_id'); END IF;
  END IF;
  IF n.recalled_guard_id IS NOT NULL AND n.recalled_guard_id IS DISTINCT FROM r.recalled_guard_id
     AND NOT public.beyond12__guard_eligible(n.recalled_guard_id) THEN
    v_bad := array_append(v_bad, 'recalled_guard_id');
  END IF;
  IF cardinality(v_bad) > 0 THEN
    RETURN jsonb_build_object('status', 'invalid', 'id', r.id, 'missing', to_jsonb(v_bad));
  END IF;
  IF v_guard_changed THEN
    SELECT e.detachment_id, e.store_id INTO v_new_guard_det, v_store FROM public.employees e WHERE e.id = n.guard_id;
    IF v_actor <> 'tier' AND v_new_guard_det IS DISTINCT FROM r.detachment_id THEN
      RETURN jsonb_build_object('status', 'guard_moved', 'id', r.id, 'missing', to_jsonb(ARRAY['guard_id']));
    END IF;
  END IF;

  -- Validation on the RESULTING row: a Final edit is validated like a new Final, a type change against the new type.
  v_final := r.stage = 'final' OR coalesce(p_finalize, false);
  v_bad := public.beyond12__inconsistent(n);
  IF v_final THEN v_bad := v_bad || public.beyond12__missing_final(n); END IF;
  IF cardinality(v_bad) > 0 THEN
    RETURN jsonb_build_object('status', 'invalid', 'id', r.id,
      'missing', to_jsonb(ARRAY(SELECT q.x FROM (SELECT DISTINCT u.x FROM unnest(v_bad) AS u(x)) q ORDER BY q.x COLLATE "C")));
  END IF;

  -- Moving the report onto another guard / date / type asks like a new filing would (R3-10c).
  v_key_changed := v_guard_changed OR n.incident_date IS DISTINCT FROM r.incident_date OR n.report_type IS DISTINCT FROM r.report_type;
  IF v_key_changed THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('beyond12:' || n.guard_id::text || ':' || n.incident_date::text || ':' || n.report_type, 0));
    SELECT b.id INTO v_dup FROM public.beyond_12_hours b
     WHERE b.id <> r.id AND b.guard_id = n.guard_id AND b.incident_date = n.incident_date AND b.report_type = n.report_type AND b.review_status <> 'acknowledged'
     ORDER BY b.created_at, b.id LIMIT 1;
    IF v_dup IS NOT NULL AND NOT coalesce(p_allow_duplicate, false) THEN
      RETURN jsonb_build_object('status', 'duplicate', 'id', r.id, 'duplicate_id', v_dup);
    END IF;
  END IF;

  v_cleared := r.deployment_ack_at IS NOT NULL OR r.manhour_ack_at IS NOT NULL;
  v_became_final := r.stage <> 'final' AND coalesce(p_finalize, false);

  UPDATE public.beyond_12_hours b SET
    guard_id = n.guard_id,
    store_id = v_store,
    report_type = n.report_type,
    incident_date = n.incident_date,
    shift = n.shift,
    post_assigned = n.post_assigned,
    reason = n.reason,
    regular_end_at = n.regular_end_at,
    time_out_at = n.time_out_at,
    recalled_guard_id = n.recalled_guard_id,
    recalled_at = n.recalled_at,
    recalled_time_in_at = n.recalled_time_in_at,
    recalled_duty_end_at = n.recalled_duty_end_at,
    unmanned_from_at = n.unmanned_from_at,
    hazard_pay = n.hazard_pay,
    reported_by_name = n.reported_by_name,
    stage = CASE WHEN v_final THEN 'final' ELSE b.stage END,
    finalized_at = CASE WHEN v_became_final THEN now() ELSE b.finalized_at END,
    finalized_by = CASE WHEN v_became_final THEN auth.uid() ELSE b.finalized_by END,
    deployment_ack_at = CASE WHEN v_cleared THEN NULL ELSE b.deployment_ack_at END,
    deployment_ack_by = CASE WHEN v_cleared THEN NULL ELSE b.deployment_ack_by END,
    manhour_ack_at = CASE WHEN v_cleared THEN NULL ELSE b.manhour_ack_at END,
    manhour_ack_by = CASE WHEN v_cleared THEN NULL ELSE b.manhour_ack_by END,
    review_status = CASE WHEN v_cleared THEN 'pending' ELSE b.review_status END,
    reviewer_id = CASE WHEN v_cleared THEN NULL ELSE b.reviewer_id END,
    reviewed_at = CASE WHEN v_cleared THEN NULL ELSE b.reviewed_at END,
    duplicate_override = b.duplicate_override OR v_dup IS NOT NULL,
    applied_op_ids = (array_append(b.applied_op_ids, p_op_id))[greatest(1, cardinality(b.applied_op_ids) - 48) : cardinality(b.applied_op_ids) + 1],
    updated_at = clock_timestamp(),
    updated_by = auth.uid(),
    edited_at = clock_timestamp(),
    -- An absent key is false: n keeps the stored value for it, and a caller that cannot say "No" must not leave one behind.
    no_guard_recalled = coalesce(v_clean ? 'no_guard_recalled' AND n.no_guard_recalled, false) AND n.report_type = 'beyond_12_hours'
      AND n.recalled_guard_id IS NULL AND n.recalled_at IS NULL AND n.recalled_time_in_at IS NULL AND n.recalled_duty_end_at IS NULL
  WHERE b.id = r.id
  RETURNING b.updated_at INTO v_ts;

  RETURN jsonb_build_object('status', 'updated', 'id', r.id, 'stage', CASE WHEN v_final THEN 'final' ELSE r.stage END,
    'finalized', v_became_final, 'acks_cleared', v_cleared, 'updated_at', v_ts);
END
$fn$;

-- 5. grants ---------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.beyond12_file(uuid, jsonb, text, uuid, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_file(uuid, jsonb, text, uuid, boolean) FROM service_role;
REVOKE ALL ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) FROM service_role;
GRANT EXECUTE ON FUNCTION public.beyond12_file(uuid, jsonb, text, uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) TO authenticated;
