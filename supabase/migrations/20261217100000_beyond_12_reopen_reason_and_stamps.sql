-- 20261217100000_beyond_12_reopen_reason_and_stamps.sql
-- Beyond 12 Hours: who edited, who reopened and why, and the 24 h "still Initial" reminder (plan
-- docs/superpowers/plans/2026-11-17-beyond-12-audit-reminder.md, section 1 and section 5; issues #2181 and #2182).
--
-- WHAT
--   1. Six nullable columns on public.beyond_12_hours (no default, so no table rewrite):
--        updated_by / edited_at        the LAST change applied through beyond12_update (who + when). updated_at keeps its job as the
--                                      optimistic-concurrency token (a reopen still bumps it), so the page shows edited_at, never updated_at.
--        reopened_by / reopened_at / reopen_reason   the LAST reopen (earlier ones stay in the audit log, which records reason_length only).
--        initial_reminder_at           when the 24 h Initial reminder was claimed (never reset in bulk; see beyond12_release_initial_reminder).
--   2. beyond12_update and beyond12_reopen are re-created with the bodies of 20261205100100, changed ONLY where the plan names:
--        beyond12_update   its one applied UPDATE also sets updated_by = auth.uid(), edited_at = clock_timestamp();
--        beyond12_reopen   a reason of 5 to 500 trimmed characters (22023 otherwise) and the reopen UPDATE stores reopened_by / reopened_at /
--                          reopen_reason = btrim(p_reason).
--      Same signatures, LANGUAGE, VOLATILE, SECURITY DEFINER, SET search_path; the grants are restated (authenticated only).
--      beyond12_file / beyond12_acknowledge are NOT touched (file has submitted_by + created_at; acknowledge has its own *_ack_by / _at).
--   3. Two service-role-only SECURITY DEFINER functions for the hourly cron:
--        beyond12_claim_overdue_initials(p_limit)       marks up to p_limit supervisor-filed Initial reports older than 24 h and returns them;
--        beyond12_release_initial_reminder(p_ids)       gives the marker back for rows whose notice was not written, so the next hour retries.
--   4. Three notification_registry rows: admin beyond_12_reopened, admin beyond_12_initial_overdue, supervisor beyond_12_initial_overdue_filer.
--
-- GRANTS. No table grant changes: INSERT / UPDATE / DELETE stay revoked from authenticated and anon (the new columns are written only by definer
-- functions); SELECT follows the existing policy. The reason is free text from an admin: it is shown on the report only, never logged.
--
-- Re-runnable as a whole (ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION + explicit REVOKE / GRANT after each, registry ON CONFLICT DO NOTHING).
-- Recovery: fix a bad function body FORWARD with a new CREATE OR REPLACE migration; never drop the columns (stamps and reasons are records).

-- 1. columns ------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.beyond_12_hours
  ADD COLUMN IF NOT EXISTS updated_by          uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS edited_at           timestamptz,
  ADD COLUMN IF NOT EXISTS reopened_by         uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reopened_at         timestamptz,
  ADD COLUMN IF NOT EXISTS reopen_reason       text,
  ADD COLUMN IF NOT EXISTS initial_reminder_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.beyond_12_hours'::regclass AND conname = 'beyond_12_hours_reopen_reason_check') THEN
    ALTER TABLE public.beyond_12_hours ADD CONSTRAINT beyond_12_hours_reopen_reason_check
      CHECK (reopen_reason IS NULL OR char_length(reopen_reason) BETWEEN 5 AND 500);
  END IF;
END
$$;

COMMENT ON COLUMN public.beyond_12_hours.updated_by IS 'Who made the last change applied through beyond12_update (null: never edited since filing).';
COMMENT ON COLUMN public.beyond_12_hours.edited_at IS 'When that change was applied. Show THIS next to updated_by, never updated_at (a reopen also bumps updated_at, the concurrency token).';
COMMENT ON COLUMN public.beyond_12_hours.reopened_by IS 'Who made the LAST reopen (earlier ones are in the audit log).';
COMMENT ON COLUMN public.beyond_12_hours.reopened_at IS 'When the LAST reopen happened.';
COMMENT ON COLUMN public.beyond_12_hours.reopen_reason IS 'The reason given for the LAST reopen (5 to 500 characters). Free text: show on the report only, never log it.';
COMMENT ON COLUMN public.beyond_12_hours.initial_reminder_at IS 'When the 24 h "still Initial" reminder was claimed by beyond12_claim_overdue_initials (once per report; a single-row reset by id only).';

-- Foreign-key lookups (perf-sweep convention, like the other *_by columns).
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_updated_by   ON public.beyond_12_hours (updated_by);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_reopened_by  ON public.beyond_12_hours (reopened_by);

-- 2. beyond12_update (body of 20261205100100; the one applied UPDATE also stamps updated_by + edited_at) --------------------------------------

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
    edited_at = clock_timestamp()
  WHERE b.id = r.id
  RETURNING b.updated_at INTO v_ts;

  RETURN jsonb_build_object('status', 'updated', 'id', r.id, 'stage', CASE WHEN v_final THEN 'final' ELSE r.stage END,
    'finalized', v_became_final, 'acks_cleared', v_cleared, 'updated_at', v_ts);
END
$fn$;

-- 3. beyond12_reopen (a reason of 5 to 500 characters; stores who / when / why) ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.beyond12_reopen(
  p_id uuid,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  r public.beyond_12_hours;
BEGIN
  PERFORM public.beyond12__writer(true);   -- admin tier only, and the section write gate
  IF p_reason IS NULL OR length(btrim(p_reason)) < 5 OR length(btrim(p_reason)) > 500 THEN
    RAISE EXCEPTION 'beyond12_reopen: a reason of 5 to 500 characters is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO r FROM public.beyond_12_hours b WHERE b.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'beyond12_reopen: unknown report' USING ERRCODE = 'P0002';
  END IF;
  IF r.filed_via = 'guard' THEN
    RETURN jsonb_build_object('status', 'locked', 'id', r.id);
  END IF;
  IF r.deployment_ack_at IS NULL OR r.manhour_ack_at IS NULL THEN
    RETURN jsonb_build_object('status', 'not_closed', 'id', r.id);
  END IF;

  UPDATE public.beyond_12_hours b SET
    deployment_ack_at = NULL, deployment_ack_by = NULL, manhour_ack_at = NULL, manhour_ack_by = NULL,
    review_status = 'pending', reviewer_id = NULL, reviewed_at = NULL,
    updated_at = clock_timestamp(),
    reopened_by = auth.uid(), reopened_at = clock_timestamp(), reopen_reason = btrim(p_reason)
  WHERE b.id = r.id;
  RETURN jsonb_build_object('status', 'reopened', 'id', r.id);
END
$fn$;

-- 4. beyond12_claim_overdue_initials ---------------------------------------------------------------------------------------------------------
-- Called hourly by app/api/cron/beyond-12-initial-overdue (service role). One committed claim per report. Output names deliberately differ from
-- the table's columns and every reference is alias-qualified, so the OUT parameters can never shadow a column. It does NOT touch updated_at:
-- an open edit form is never made stale by a claim. Rows locked by a concurrent beyond12_update are skipped (SKIP LOCKED) and picked up next hour.
-- Delivery is retried per leg by the caller (see beyond12_release_initial_reminder): at-least-once, de-duplicated per leg.
CREATE OR REPLACE FUNCTION public.beyond12_claim_overdue_initials(
  p_limit integer DEFAULT 25
) RETURNS TABLE (
  report_id uuid,
  filer_id uuid,
  det_id uuid,
  kind text,
  filed_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  -- Pick the ids ONCE (MATERIALIZED): an id IN (SELECT ... LIMIT FOR UPDATE) semi-join can re-run the sub-select per row and claim more than p_limit.
  RETURN QUERY
  WITH picked AS MATERIALIZED (
    SELECT c.id FROM public.beyond_12_hours c
    WHERE c.filed_via = 'supervisor' AND c.stage = 'initial' AND c.initial_reminder_at IS NULL
      AND c.created_at <= clock_timestamp() - interval '24 hours'
    ORDER BY c.created_at, c.id
    LIMIT greatest(1, least(coalesce(p_limit, 25), 500))
    FOR UPDATE SKIP LOCKED)
  UPDATE public.beyond_12_hours b SET initial_reminder_at = clock_timestamp()
  FROM picked
  WHERE b.id = picked.id AND b.stage = 'initial' AND b.initial_reminder_at IS NULL
  RETURNING b.id, b.submitted_by, b.detachment_id, b.report_type, b.created_at;
END
$fn$;

-- 5. beyond12_release_initial_reminder -------------------------------------------------------------------------------------------------------
-- Gives the marker back for rows whose enabled notice leg did not write, so the next hourly run retries them. Initial rows only: a row finalized
-- since the claim has nothing left to remind about. Returns how many rows were released.
CREATE OR REPLACE FUNCTION public.beyond12_release_initial_reminder(
  p_ids uuid[]
) RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_n integer;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN 0;
  END IF;
  UPDATE public.beyond_12_hours b SET initial_reminder_at = NULL
  WHERE b.id = ANY (p_ids) AND b.stage = 'initial';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$fn$;

-- 6. grants -----------------------------------------------------------------------------------------------------------------------------------
-- beyond12_update / beyond12_reopen: exactly as 20261205100100 (authenticated only; service_role has no business writing a report).
REVOKE ALL ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_reopen(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) FROM service_role;
REVOKE ALL ON FUNCTION public.beyond12_reopen(uuid, text) FROM service_role;
GRANT EXECUTE ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_reopen(uuid, text) TO authenticated;
-- The two cron functions: service_role ONLY (no session role may mark or release another person's reminder).
REVOKE ALL ON FUNCTION public.beyond12_claim_overdue_initials(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.beyond12_release_initial_reminder(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_claim_overdue_initials(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.beyond12_release_initial_reminder(uuid[]) TO service_role;

-- 7. notification registry (shape of 20261205100000) ------------------------------------------------------------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
VALUES
  ('admin', 'beyond_12_reopened', 'Beyond 12 hours / unmanned post report reopened',
   'An admin reopened a closed Beyond 12 Hours or Unmanned Post report, so both acknowledgements were cleared. Check the reason on the report and acknowledge again.',
   'DAR & Coverage', 'medium', true, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"},{"t":"class_manager","c":"manhour"}]', '2026-12-15', true),
  ('admin', 'beyond_12_initial_overdue', 'Beyond 12 hours / unmanned post report still Initial after 24 hours',
   'A supervisor filed a report as INITIAL more than 24 hours ago and has not completed it as Final. Sent once per report.',
   'DAR & Coverage', 'medium', false, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"},{"t":"class_manager","c":"manhour"}]', '2026-12-15', true),
  ('supervisor', 'beyond_12_initial_overdue_filer', 'Your Beyond 12 report is still Initial after 24 hours',
   'A report you filed as INITIAL more than 24 hours ago has not been completed as Final. Complete it as Final, or update it.',
   'DAR & Coverage', 'medium', true, true, '{in_app}', false,
   '[{"t":"filer"}]', '2026-12-15', true)
ON CONFLICT (source, key) DO NOTHING;

-- Postconditions (catalog only): the columns exist, the four functions are SECURITY DEFINER with a pinned search_path and the right EXECUTE
-- grants, the two replaced bodies carry the new assignments, and the registry rows are there.
DO $$
DECLARE
  f record;
  v_src text;
BEGIN
  IF (SELECT count(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'beyond_12_hours'
         AND column_name IN ('updated_by', 'edited_at', 'reopened_by', 'reopened_at', 'reopen_reason', 'initial_reminder_at')) <> 6 THEN
    RAISE EXCEPTION 'beyond_12_hours is missing one of the six new columns';
  END IF;
  FOR f IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('beyond12_update', 'beyond12_reopen', 'beyond12_claim_overdue_initials', 'beyond12_release_initial_reminder') LOOP
    IF NOT f.prosecdef OR NOT EXISTS (SELECT 1 FROM unnest(f.proconfig) c WHERE c LIKE 'search_path=%') THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER with a pinned search_path', f.proname;
    END IF;
    IF has_function_privilege('anon', f.oid, 'EXECUTE') THEN
      RAISE EXCEPTION '% must not be executable by anon', f.proname;
    END IF;
    IF f.proname IN ('beyond12_update', 'beyond12_reopen') THEN
      IF NOT has_function_privilege('authenticated', f.oid, 'EXECUTE') OR has_function_privilege('service_role', f.oid, 'EXECUTE') THEN
        RAISE EXCEPTION '% has the wrong EXECUTE grants', f.proname;
      END IF;
    ELSIF has_function_privilege('authenticated', f.oid, 'EXECUTE') OR NOT has_function_privilege('service_role', f.oid, 'EXECUTE') THEN
      RAISE EXCEPTION '% must be executable by service_role only', f.proname;
    END IF;
  END LOOP;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'beyond12_update';
  IF v_src IS NULL OR position('updated_by = auth.uid()' IN v_src) = 0 OR position('edited_at = clock_timestamp()' IN v_src) = 0 THEN
    RAISE EXCEPTION 'beyond12_update does not stamp updated_by / edited_at';
  END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'beyond12_reopen';
  IF v_src IS NULL OR position('reopen_reason = btrim(p_reason)' IN v_src) = 0 OR position('reopened_by = auth.uid()' IN v_src) = 0 THEN
    RAISE EXCEPTION 'beyond12_reopen does not store who / when / why';
  END IF;
  IF (SELECT count(*) FROM public.notification_registry
       WHERE (source, key) IN (('admin', 'beyond_12_reopened'), ('admin', 'beyond_12_initial_overdue'), ('supervisor', 'beyond_12_initial_overdue_filer'))) <> 3 THEN
    RAISE EXCEPTION 'the three Beyond 12 audit / reminder registry rows are missing';
  END IF;
END
$$;
