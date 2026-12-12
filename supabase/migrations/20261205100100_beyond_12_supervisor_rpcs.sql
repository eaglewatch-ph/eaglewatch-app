-- 20261205100100_beyond_12_supervisor_rpcs.sql
-- Beyond 12 Hours supervisor form, part 2 of 2: the checked RPCs (plan docs/superpowers/plans/2026-11-15-beyond-12-supervisor-form.md, Task 2 and
-- Revisions 1-3). Part 1 (20261205100000) added the columns and removed every direct write path; EVERY write to public.beyond_12_hours now goes
-- through these five SECURITY DEFINER functions (search_path pinned, EXECUTE revoked from PUBLIC/anon, granted to authenticated only):
--
--   beyond12_file(p_detachment_id uuid, p_report jsonb, p_stage text, p_client_submission_id uuid, p_allow_duplicate boolean DEFAULT false) -> jsonb
--       {status: created | replayed | duplicate | invalid | guard_moved, id, stage, duplicate_id, missing[]}
--   beyond12_update(p_id uuid, p_expected_updated_at timestamptz, p_op_id uuid, p_report jsonb, p_finalize boolean, p_allow_duplicate boolean DEFAULT false) -> jsonb
--       {status: updated | replayed | stale | locked | invalid | duplicate | guard_moved, id, stage, finalized, acks_cleared, updated_at, duplicate_id, missing[]}
--   beyond12_acknowledge(p_id uuid, p_dept text, p_expected_updated_at timestamptz) -> jsonb
--       {status: acknowledged | already | not_final | stale | locked, closed}
--   beyond12_reopen(p_id uuid, p_reason text) -> jsonb
--       {status: reopened | not_closed | locked}
--   beyond12_search_guards(p_q text, p_detachment_id uuid, p_limit int DEFAULT 20) -> TABLE(id, full_name, guard_code, detachment_id, detachment_name, in_detachment)
--
-- 'guard_moved' (non-admin callers only): the picked guard is not on the detachment (missing = ['guard_id']), answered apart from the 42501 "you do not cover
-- this detachment" so the supervisor is told the right thing.
-- Errors: SQLSTATE 42501 (not active / wrong role / read-only classification for the section / not covering / not the department), 22023 (bad stage, department, report_type, missing
-- version or op id, short reopen reason, malformed value), P0002 (unknown report id).
--
-- WHO MAY ACT. Every function requires an ACTIVE account (is_active_user) and then: file / update / search = admin tier OR the 'supervisor' role
-- (loadSupervisorPortalAccess, lib/auth.ts); an ADMIN must also hold the 'reports-supervisor' section write permission (beyond12__can_edit_section, a mirror of
-- canEditSection; reopen and search too); a non-admin must COVER the detachment through detachment_supervisors, resolved exactly like
-- findEmployeeIdForUser (a primary user_id match wins; otherwise exactly one linked_user_ids alias; two or more alias matches deny).
-- acknowledge = admin tier AND the department (profiles.admin_classifications / manager_classifications contain it, or super_admin /
-- department_manager); a supervisor-only profile with a leftover classification is refused. reopen = admin tier.
--
-- CHECK ORDER (a replay is answered before anything about the CURRENT state can refuse it; only identity checks precede it):
--   file:   active + role -> client_submission_id -> replay by (client_submission_id AND submitted_by = caller) -> stage/payload shape ->
--           coverage -> guard eligibility -> validation -> advisory lock on the incident -> replay re-check -> duplicate -> INSERT ... ON CONFLICT
--   update: active + role -> shape (op id, version, payload) -> row FOR UPDATE -> op-id receipt replay -> coverage of the row's CURRENT detachment
--           -> legacy / both-acknowledged -> locked -> version (stale) -> eligibility of CHANGED references only -> validation -> duplicate -> write
--   acknowledge / reopen: active + admin tier (+ department) -> shape -> row FOR UPDATE -> legacy locked -> ...
--
-- VALIDATION. Required-for-Final fields (beyond12__missing_final) apply when the resulting stage is final (a Final edit is validated like a new
-- Final); the consistency checks (beyond12__inconsistent: ordering, the 36 h / 7 day spans, the anchor date inside incident_date..+1, recalled
-- guard <> extending guard) apply to every stage whenever the values involved are present. Both name the offending field in `missing`.
-- p_report: only the 15 report keys are read (server-owned columns in the payload are ignored); on file an absent key is NULL, on update an
-- absent key keeps the stored value and an explicit JSON null clears it; blank strings are NULL.
--
-- LEGACY ROWS (filed_via = 'guard') are read-only for everybody: update / acknowledge / reopen answer 'locked'.
-- NO updated_at BUMP on acknowledge (an acknowledgement must not make an open edit form stale); an edit that clears acknowledgements, a reopen
-- and every applied edit bump it (clock_timestamp()). Edit receipts live in applied_op_ids (last 50).
--
-- Written for replay from zero and production. CREATE OR REPLACE (never DROP + CREATE): a re-created function would be re-granted by the default
-- privileges, so every function re-states its REVOKE/GRANT.

-- 1. private helpers (nobody can EXECUTE them; the five RPCs run as the owner and call them) -----------------------------------------------

-- EMPLOYEE_ACTIVE_WORKFORCE_STATUSES (lib/employee-statuses.ts) = II active + III temporarily inactive. Copied here; vitest
-- (lib/beyond-12/__tests__/status-parity.test.ts) reads THIS array literal and compares it with the TypeScript constant.
CREATE OR REPLACE FUNCTION public.beyond12__active_statuses() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp
AS $fn$
  SELECT ARRAY[
    'issued_assignment_order','on_duty','borrowed',
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave','on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
    'under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent',
    'reserve','floating','quarantine','on_lockdown','no_transportation'
  ]::text[]
$fn$;

-- The caller's own employees.id, exactly as findEmployeeIdForUser / pickPrimaryOrLoneAlias (lib/auth.ts, lib/employees/employee-for-user.ts):
-- the row with user_id = auth.uid() wins; otherwise exactly one row holding auth.uid() in linked_user_ids; two or more alias matches -> NULL.
CREATE OR REPLACE FUNCTION public.beyond12__caller_employee_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  WITH m AS (
    SELECT e.id, (e.user_id = auth.uid()) AS is_primary
    FROM public.employees e
    WHERE auth.uid() IS NOT NULL AND (e.user_id = auth.uid() OR auth.uid() = ANY (e.linked_user_ids))
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM m WHERE is_primary) THEN (SELECT id FROM m WHERE is_primary ORDER BY id LIMIT 1)
    WHEN (SELECT count(*) FROM m) = 1 THEN (SELECT id FROM m)
    ELSE NULL
  END
$fn$;

-- Identity gate shared by every RPC: an ACTIVE signed-in account, admin tier or (unless p_admin_only) the supervisor role. Returns 'tier' (the admin tier) or
-- 'supervisor'; anything else raises 42501.
CREATE OR REPLACE FUNCTION public.beyond12__actor(p_admin_only boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN
    RAISE EXCEPTION 'beyond12: not an active account' USING ERRCODE = '42501';
  END IF;
  IF (SELECT public.is_admin_tier()) THEN
    RETURN 'tier';
  END IF;
  IF NOT p_admin_only AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND 'supervisor' = ANY (p.roles)) THEN
    RETURN 'supervisor';
  END IF;
  RAISE EXCEPTION 'beyond12: not allowed' USING ERRCODE = '42501';
END
$fn$;

-- Mirror of canEditSection(access, 'reports-supervisor') (lib/admin-rbac/access.ts; same rule as doc201_admin_can_view_section with the 'write' axis):
-- an active super admin / department manager always; any other profile needs one admin classification with no 'all' or 'write' restriction on
-- the section. An unclassified admin therefore cannot write. The server actions apply the same gate (requireSectionEdit), but the RPCs are
-- executable by authenticated, so the database must refuse a restricted admin that calls them directly.
CREATE OR REPLACE FUNCTION public.beyond12__can_edit_section() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'reports-supervisor' AND r.restricted_action IN ('all', 'write'))
         )
       )
  )
$fn$;

-- Identity gate of the four WRITING / SEARCHING RPCs (file, update, reopen, search): beyond12__actor, then, for the admin tier, the
-- 'reports-supervisor' section write gate. A supervisor passes through exactly as before (the section gate narrows ADMINS only, like requireSectionEdit).
-- acknowledge stays on beyond12__actor(true): it is department-gated, not section-gated.
CREATE OR REPLACE FUNCTION public.beyond12__writer(p_admin_only boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor text := public.beyond12__actor(p_admin_only);
BEGIN
  IF v_actor = 'tier' AND NOT public.beyond12__can_edit_section() THEN
    RAISE EXCEPTION 'beyond12: read-only access for your classification' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END
$fn$;

-- Does the caller cover this detachment (a detachment_supervisors row of THEIR employee)?
CREATE OR REPLACE FUNCTION public.beyond12__covers(p_detachment_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT p_detachment_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.detachment_supervisors ds
    WHERE ds.detachment_id = p_detachment_id AND ds.employee_id = public.beyond12__caller_employee_id())
$fn$;

-- An employee a report may name as a guard: type 'guard' in the active-workforce statuses.
CREATE OR REPLACE FUNCTION public.beyond12__guard_eligible(p_employee_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
  SELECT p_employee_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.employees e
    WHERE e.id = p_employee_id AND e.employee_type = 'guard' AND e.status = ANY (public.beyond12__active_statuses()))
$fn$;

-- The 15 report keys, blank strings -> null, text fields trimmed; anything else in the payload is dropped.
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
                         'recalled_at','recalled_time_in_at','recalled_duty_end_at','unmanned_from_at','hazard_pay','reported_by_name'])
$fn$;

-- Fields REQUIRED for a Final report (a blank string counts as missing). Beyond 12: recalled guard, time recalled, time in, duty end, regular end,
-- time out, shift, post, hazard pay. Unmanned post: post, reason, unmanned from; the covering guard and covered-at only together.
CREATE OR REPLACE FUNCTION public.beyond12__missing_final(r public.beyond_12_hours) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $fn$
DECLARE
  v text[] := '{}';
BEGIN
  IF r.guard_id IS NULL THEN v := array_append(v, 'guard_id'); END IF;
  IF r.incident_date IS NULL THEN v := array_append(v, 'incident_date'); END IF;
  IF coalesce(btrim(r.post_assigned), '') = '' THEN v := array_append(v, 'post_assigned'); END IF;
  IF r.report_type = 'beyond_12_hours' THEN
    IF r.recalled_guard_id IS NULL THEN v := array_append(v, 'recalled_guard_id'); END IF;
    IF r.recalled_at IS NULL THEN v := array_append(v, 'recalled_at'); END IF;
    IF r.recalled_time_in_at IS NULL THEN v := array_append(v, 'recalled_time_in_at'); END IF;
    IF r.recalled_duty_end_at IS NULL THEN v := array_append(v, 'recalled_duty_end_at'); END IF;
    IF r.regular_end_at IS NULL THEN v := array_append(v, 'regular_end_at'); END IF;
    IF r.time_out_at IS NULL THEN v := array_append(v, 'time_out_at'); END IF;
    IF r.shift IS NULL THEN v := array_append(v, 'shift'); END IF;
    IF r.hazard_pay IS NULL THEN v := array_append(v, 'hazard_pay'); END IF;
  ELSE
    IF coalesce(btrim(r.reason), '') = '' THEN v := array_append(v, 'reason'); END IF;
    IF r.unmanned_from_at IS NULL THEN v := array_append(v, 'unmanned_from_at'); END IF;
    IF r.recalled_guard_id IS NOT NULL AND r.recalled_time_in_at IS NULL THEN v := array_append(v, 'recalled_time_in_at'); END IF;
    IF r.recalled_time_in_at IS NOT NULL AND r.recalled_guard_id IS NULL THEN v := array_append(v, 'recalled_guard_id'); END IF;
  END IF;
  RETURN v;
END
$fn$;

-- Genuine dependencies between the values that ARE present (any stage). The offending (later) field is named.
--   Beyond 12: time_out >= regular_end (<= 36 h); recalled_time_in >= recalled_at (<= 36 h); recalled_duty_end > recalled_time_in (<= 36 h);
--              |recalled_at - regular_end| <= 36 h; regular_end's PHT date within incident_date .. incident_date + 1.
--   Unmanned:  recalled_time_in (covered at) >= unmanned_from (<= 7 days); unmanned_from's PHT date within incident_date .. incident_date + 1.
--   Both:      the recalled / covering guard is not the extending / absent guard; shift (when present) is 'day' or 'night'.
CREATE OR REPLACE FUNCTION public.beyond12__inconsistent(r public.beyond_12_hours) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $fn$
DECLARE
  v text[] := '{}';
  v_day date;
  c_span constant interval := interval '36 hours';
BEGIN
  IF r.recalled_guard_id IS NOT NULL AND r.recalled_guard_id = r.guard_id THEN v := array_append(v, 'recalled_guard_id'); END IF;
  -- beyond_12_hours_shift_check would otherwise escape as a raw 23514
  IF r.shift IS NOT NULL AND r.shift NOT IN ('day', 'night') THEN v := array_append(v, 'shift'); END IF;
  IF r.report_type = 'beyond_12_hours' THEN
    IF r.regular_end_at IS NOT NULL AND r.incident_date IS NOT NULL THEN
      v_day := (r.regular_end_at AT TIME ZONE 'Asia/Manila')::date;
      IF v_day < r.incident_date OR v_day > r.incident_date + 1 THEN v := array_append(v, 'regular_end_at'); END IF;
    END IF;
    IF r.time_out_at IS NOT NULL AND r.regular_end_at IS NOT NULL
       AND (r.time_out_at < r.regular_end_at OR r.time_out_at - r.regular_end_at > c_span) THEN v := array_append(v, 'time_out_at'); END IF;
    IF r.recalled_at IS NOT NULL AND r.regular_end_at IS NOT NULL
       AND abs(extract(epoch FROM (r.recalled_at - r.regular_end_at))) > extract(epoch FROM c_span) THEN v := array_append(v, 'recalled_at'); END IF;
    IF r.recalled_time_in_at IS NOT NULL AND r.recalled_at IS NOT NULL
       AND (r.recalled_time_in_at < r.recalled_at OR r.recalled_time_in_at - r.recalled_at > c_span) THEN v := array_append(v, 'recalled_time_in_at'); END IF;
    IF r.recalled_duty_end_at IS NOT NULL AND r.recalled_time_in_at IS NOT NULL
       AND (r.recalled_duty_end_at <= r.recalled_time_in_at OR r.recalled_duty_end_at - r.recalled_time_in_at > c_span) THEN v := array_append(v, 'recalled_duty_end_at'); END IF;
  ELSE
    IF r.unmanned_from_at IS NOT NULL AND r.incident_date IS NOT NULL THEN
      v_day := (r.unmanned_from_at AT TIME ZONE 'Asia/Manila')::date;
      IF v_day < r.incident_date OR v_day > r.incident_date + 1 THEN v := array_append(v, 'unmanned_from_at'); END IF;
    END IF;
    IF r.recalled_time_in_at IS NOT NULL AND r.unmanned_from_at IS NOT NULL
       AND (r.recalled_time_in_at < r.unmanned_from_at OR r.recalled_time_in_at - r.unmanned_from_at > interval '7 days') THEN v := array_append(v, 'recalled_time_in_at'); END IF;
  END IF;
  RETURN v;
END
$fn$;

REVOKE ALL ON FUNCTION public.beyond12__active_statuses() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__caller_employee_id() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__actor(boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__can_edit_section() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__writer(boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__covers(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__guard_eligible(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__clean_report(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__missing_final(public.beyond_12_hours) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.beyond12__inconsistent(public.beyond_12_hours) FROM PUBLIC, anon, authenticated, service_role;

-- 2. beyond12_file ---------------------------------------------------------------------------------------------------------------------------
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
    hazard_pay, reported_by_name, finalized_at, finalized_by, duplicate_override)
  VALUES (
    r.guard_id, auth.uid(), v_store, r.report_type, r.incident_date, r.reason, p_client_submission_id,
    p_stage, 'supervisor', p_detachment_id, r.shift, r.post_assigned, r.regular_end_at, r.time_out_at,
    r.recalled_guard_id, r.recalled_at, r.recalled_time_in_at, r.recalled_duty_end_at, r.unmanned_from_at,
    r.hazard_pay, r.reported_by_name,
    CASE WHEN p_stage = 'final' THEN now() END, CASE WHEN p_stage = 'final' THEN auth.uid() END,
    v_dup IS NOT NULL)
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

-- 3. beyond12_update -------------------------------------------------------------------------------------------------------------------------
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
    updated_at = clock_timestamp()
  WHERE b.id = r.id
  RETURNING b.updated_at INTO v_ts;

  RETURN jsonb_build_object('status', 'updated', 'id', r.id, 'stage', CASE WHEN v_final THEN 'final' ELSE r.stage END,
    'finalized', v_became_final, 'acks_cleared', v_cleared, 'updated_at', v_ts);
END
$fn$;

-- 4. beyond12_acknowledge --------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.beyond12_acknowledge(
  p_id uuid,
  p_dept text,
  p_expected_updated_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  r public.beyond_12_hours;
  v_dep_at timestamptz;
  v_man_at timestamptz;
BEGIN
  PERFORM public.beyond12__actor(true);   -- active AND admin tier (a supervisor-only profile with a leftover class is refused)
  IF p_dept IS NULL OR p_dept NOT IN ('deployment', 'manhour') THEN
    RAISE EXCEPTION 'beyond12_acknowledge: department must be deployment or manhour' USING ERRCODE = '22023';
  END IF;
  IF p_expected_updated_at IS NULL THEN
    RAISE EXCEPTION 'beyond12_acknowledge: the reviewed version is required' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND (p_dept = ANY (p.admin_classifications) OR p_dept = ANY (p.manager_classifications) OR p.roles && ARRAY['super_admin', 'department_manager']::text[])
  ) THEN
    RAISE EXCEPTION 'beyond12_acknowledge: you do not hold this department' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO r FROM public.beyond_12_hours b WHERE b.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'beyond12_acknowledge: unknown report' USING ERRCODE = 'P0002';
  END IF;
  IF r.filed_via = 'guard' THEN
    RETURN jsonb_build_object('status', 'locked', 'id', r.id);
  END IF;
  IF r.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status', 'stale', 'id', r.id);
  END IF;
  IF r.stage <> 'final' THEN
    RETURN jsonb_build_object('status', 'not_final', 'id', r.id);
  END IF;
  IF (p_dept = 'deployment' AND r.deployment_ack_at IS NOT NULL) OR (p_dept = 'manhour' AND r.manhour_ack_at IS NOT NULL) THEN
    RETURN jsonb_build_object('status', 'already', 'id', r.id, 'closed', r.deployment_ack_at IS NOT NULL AND r.manhour_ack_at IS NOT NULL);
  END IF;

  -- updated_at is NOT bumped: an acknowledgement must not make an open edit form stale.
  IF p_dept = 'deployment' THEN
    v_dep_at := now(); v_man_at := r.manhour_ack_at;
    UPDATE public.beyond_12_hours b SET deployment_ack_at = v_dep_at, deployment_ack_by = auth.uid() WHERE b.id = r.id;
  ELSE
    v_dep_at := r.deployment_ack_at; v_man_at := now();
    UPDATE public.beyond_12_hours b SET manhour_ack_at = v_man_at, manhour_ack_by = auth.uid() WHERE b.id = r.id;
  END IF;
  IF v_dep_at IS NOT NULL AND v_man_at IS NOT NULL THEN
    UPDATE public.beyond_12_hours b SET review_status = 'acknowledged', reviewer_id = auth.uid(), reviewed_at = now() WHERE b.id = r.id;
    RETURN jsonb_build_object('status', 'acknowledged', 'id', r.id, 'closed', true);
  END IF;
  RETURN jsonb_build_object('status', 'acknowledged', 'id', r.id, 'closed', false);
END
$fn$;

-- 5. beyond12_reopen -------------------------------------------------------------------------------------------------------------------------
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
  IF p_reason IS NULL OR length(btrim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'beyond12_reopen: a reason of at least 5 characters is required' USING ERRCODE = '22023';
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
    updated_at = clock_timestamp()
  WHERE b.id = r.id;
  RETURN jsonb_build_object('status', 'reopened', 'id', r.id);
END
$fn$;

-- 6. beyond12_search_guards ------------------------------------------------------------------------------------------------------------------
-- A narrow search for the recalled / covering guard: any active-workforce guard, this detachment's first. Returns ONLY the six columns
-- (employees RLS stays closed to a supervisor outside their detachments; this is the one door, and it is name/code/detachment only).
CREATE OR REPLACE FUNCTION public.beyond12_search_guards(
  p_q text,
  p_detachment_id uuid,
  p_limit integer DEFAULT 20
) RETURNS TABLE (
  id uuid,
  full_name text,
  guard_code text,
  detachment_id uuid,
  detachment_name text,
  in_detachment boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_q text := btrim(coalesce(p_q, ''));
  v_esc text;
BEGIN
  PERFORM public.beyond12__writer(false);
  IF length(v_q) < 2 THEN
    RETURN;
  END IF;
  -- escape the LIKE metacharacters so "%" and "_" in a query match themselves
  v_esc := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
  RETURN QUERY
  SELECT s.id, s.full_name, s.guard_code, s.detachment_id, s.detachment_name, s.in_detachment
  FROM (
    SELECT e.id, e.full_name, e.guard_code, e.detachment_id, d.name AS detachment_name,
           (p_detachment_id IS NOT NULL AND e.detachment_id IS NOT DISTINCT FROM p_detachment_id) AS in_detachment
    FROM public.employees e
    LEFT JOIN public.detachments d ON d.id = e.detachment_id
    WHERE e.employee_type = 'guard'
      AND e.status = ANY (public.beyond12__active_statuses())
      AND (e.full_name ILIKE '%' || v_esc || '%' OR e.guard_code ILIKE v_esc || '%')
  ) s
  ORDER BY s.in_detachment DESC, s.full_name, s.id
  LIMIT greatest(1, least(coalesce(p_limit, 20), 50));
END
$fn$;

-- 7. grants: authenticated only ---------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.beyond12_file(uuid, jsonb, text, uuid, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_acknowledge(uuid, text, timestamptz) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_reopen(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_search_guards(text, uuid, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.beyond12_file(uuid, jsonb, text, uuid, boolean) FROM service_role;
REVOKE ALL ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) FROM service_role;
REVOKE ALL ON FUNCTION public.beyond12_acknowledge(uuid, text, timestamptz) FROM service_role;
REVOKE ALL ON FUNCTION public.beyond12_reopen(uuid, text) FROM service_role;
REVOKE ALL ON FUNCTION public.beyond12_search_guards(text, uuid, integer) FROM service_role;
GRANT EXECUTE ON FUNCTION public.beyond12_file(uuid, jsonb, text, uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_update(uuid, timestamptz, uuid, jsonb, boolean, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_acknowledge(uuid, text, timestamptz) TO authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_reopen(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.beyond12_search_guards(text, uuid, integer) TO authenticated;

-- Postconditions (catalog only): the five RPCs are SECURITY DEFINER with a pinned search_path, executable by authenticated and nobody else;
-- the ten private helpers are executable by nobody (the RPCs run as the owner).
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('beyond12_file', 'beyond12_update', 'beyond12_acknowledge', 'beyond12_reopen', 'beyond12_search_guards') LOOP
    IF NOT f.prosecdef OR NOT EXISTS (SELECT 1 FROM unnest(f.proconfig) c WHERE c LIKE 'search_path=%') THEN
      RAISE EXCEPTION '% must be SECURITY DEFINER with a pinned search_path', f.proname;
    END IF;
    IF has_function_privilege('anon', f.oid, 'EXECUTE') OR NOT has_function_privilege('authenticated', f.oid, 'EXECUTE')
       OR has_function_privilege('service_role', f.oid, 'EXECUTE') THEN
      RAISE EXCEPTION '% has the wrong EXECUTE grants', f.proname;
    END IF;
  END LOOP;
  FOR f IN SELECT p.oid, p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'beyond12\_\_%' LOOP
    IF has_function_privilege('anon', f.oid, 'EXECUTE') OR has_function_privilege('authenticated', f.oid, 'EXECUTE')
       OR has_function_privilege('service_role', f.oid, 'EXECUTE') THEN
      RAISE EXCEPTION '% must not be executable by a session role or service_role', f.proname;
    END IF;
  END LOOP;
END
$$;
