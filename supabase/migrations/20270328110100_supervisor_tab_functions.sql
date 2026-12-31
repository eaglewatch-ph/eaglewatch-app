-- The writes of the Supervisors tab and of HR > Supervisors: one person saved in one transaction, bulk amounts, "Supervisor since", history corrections, a reason
-- added later, and the Promotion Order signatories. Every function checks its caller first (42501). "Someone else is saving" (a lock not given at once or within
-- 5 s, or a deadlock) is answered as busy, with nothing written. No function here raises SQLSTATE 40001.
--
-- LOCK ORDER of a roster save: the store_group_renumber advisory lock, then the roster table's own statement locks (DELETE ... WHERE false, which takes the
-- territory lock), then WITHOUT WAITING the employee and every site of the save, then one allowance lock per person + site, sites by id. A filing holds the employee
-- row and then waits for the roster locks, and our inserts' foreign keys need that row: waiting for it here would be a deadlock, so the save gives way instead.
-- The functions that do not write the roster take their people without waiting too, before their first lock or write.
--
-- BACKOUT (before 20270328110000's):
--   DROP FUNCTION public.save_supervisor_assignment(uuid, uuid, jsonb, jsonb, jsonb), public.remove_supervisor_assignment(uuid, uuid, jsonb, text),
--     public.save_supervisor_amounts(uuid, jsonb), public.set_supervisor_since(jsonb), public.correct_position_periods(jsonb),
--     public.add_position_period(uuid, uuid, text, date, date, text, text, uuid), public.add_classification_reason(uuid, text, text),
--     public.save_promotion_signatories(jsonb, jsonb);
--   apply_supervisor_allowance: CREATE OR REPLACE it (same signature and grants, SECURITY INVOKER, SET search_path = 'public') with its live body minus the one
--     line that begins "PERFORM pg_advisory_xact_lock"; that is the body this file replaced.
--   employee_classification_changes.reason_added_by / reason_added_at stay (never drop a column that holds data).

-- ---- 0. apply_supervisor_allowance: one writer per person + site ---------------------------------------------------------------------------------------------
-- It reads the open row and then writes, so writers of the same person + site take turns. Patched in place on the live body: only the lock line is added.
DO $patch$
DECLARE
  v_src    text;
  v_cnt    int;
  v_anchor constant text := 'BEGIN' || chr(10) || '  SELECT id, effective_from,';
  v_new    constant text := 'BEGIN' || chr(10)
    || '  PERFORM pg_advisory_xact_lock(hashtextextended(''supervisor_allowance:'' || p_detachment_id::text || '':'' || p_employee_id::text, 0));' || chr(10)
    || '  SELECT id, effective_from,';
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.apply_supervisor_allowance(uuid,uuid,text,text,integer,text)'::regprocedure;
  IF strpos(v_src, 'supervisor_allowance:') > 0 THEN
    RAISE NOTICE 'supervisor_tab_functions: apply_supervisor_allowance already patched, skipped';
    RETURN;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_anchor, ''))) / length(v_anchor);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'supervisor_tab_functions: the apply_supervisor_allowance anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  EXECUTE format($f$CREATE OR REPLACE FUNCTION public.apply_supervisor_allowance(p_detachment_id uuid, p_employee_id uuid, p_client text, p_agency text, p_count_override integer, p_standard_override text)
    RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = 'public' AS %L$f$, replace(v_src, v_anchor, v_new));
END
$patch$;

-- ---- 1. one person: add or edit ------------------------------------------------------------------------------------------------------------------------------
-- p_expected: what the user saw. {"assigned": false} (or NULL) for someone not yet on the site; else the current values of every key p_new sends (reason apart).
-- p_new: position, shift, promotion_order_label, position_since, supervisor_since, reason, client_subsidized, agency_subsidized, count_override,
--        standard_override. A key that is not sent is not touched.
-- p_also: [{"detachment_id", "position", "position_since"}], the person's other sites the user ticked, with the values the user saw there; only position and
--        position_since are copied to them.
-- An emptied position_since on a position that stays clears the start date. Only someone who can be a supervisor is added.
-- result: saved | stale | departed | not_assignable | not_assigned | invalid_position | sa_taken | reason_needed | future | before_joining | before_previous |
--         overlap | busy (also: the locks were given only after Manila midnight)
CREATE OR REPLACE FUNCTION public.save_supervisor_assignment(p_detachment_id uuid, p_employee_id uuid, p_expected jsonb, p_new jsonb, p_also jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  c_positions constant text[] := ARRAY['Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever', 'Safety Marshal', 'CCTV', 'Security Assistant'];
  c_keys      constant text[] := ARRAY['position', 'shift', 'promotion_order_label', 'position_since', 'supervisor_since', 'reason', 'client_subsidized', 'agency_subsidized', 'count_override', 'standard_override'];
  v_exp      jsonb := coalesce(p_expected, '{"assigned": false}'::jsonb);
  v_add      boolean;
  v_also     jsonb := coalesce(p_also, '[]'::jsonb);
  v_today    date;
  v_reason   text := nullif(btrim(p_new ->> 'reason'), '');
  v_type     text;
  v_status   text;
  v_title    text;
  v_joined   date;
  v_since    date;
  v_newsince date;
  v_clear    boolean;
  v_sites    uuid[];
  v_site     uuid;
  v_on       boolean;
  v_cur      public.detachment_supervisors%ROWTYPE;
  v_open     public.supervisor_position_history%ROWTYPE;
  v_allow    public.detachment_supervisor_allowance%ROWTYPE;
  v_target   text;
  v_new_sa   boolean;
  v_possince date;
  v_entry    jsonb;
  v_now      jsonb;
  v_key      text;
  v_before   datemultirange;
  v_sa_before uuid[];
  v_gapless  boolean;
  v_shift    text;
  v_label    text;
  v_client   text;
  v_agency   text;
  v_count    integer;
  v_standard text;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('clients'), false) THEN
    RAISE EXCEPTION 'Not authorized to change supervisor assignments' USING ERRCODE = '42501';
  END IF;

  -- shape of the request (a programming error of the caller, not a user refusal)
  v_add := coalesce((v_exp ->> 'assigned')::boolean, true) = false;
  IF p_detachment_id IS NULL OR p_employee_id IS NULL OR jsonb_typeof(p_new) IS DISTINCT FROM 'object' OR jsonb_typeof(v_exp) <> 'object' OR jsonb_typeof(v_also) <> 'array' THEN
    RAISE EXCEPTION 'save_supervisor_assignment: invalid input' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_new) k WHERE k <> ALL (c_keys))
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_exp) k WHERE k <> 'assigned' AND k <> ALL (c_keys)) THEN
    RAISE EXCEPTION 'save_supervisor_assignment: unknown key' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_new) k
              WHERE k <> 'reason' AND NOT (v_exp ? k) AND (NOT v_add OR k = 'supervisor_since')) THEN
    RAISE EXCEPTION 'save_supervisor_assignment: p_expected must hold every value that is being changed' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_also) e
              WHERE jsonb_typeof(e) <> 'object' OR NOT (e ? 'detachment_id' AND e ? 'position' AND e ? 'position_since') OR (e ->> 'detachment_id')::uuid = p_detachment_id)
     OR (SELECT count(*) <> count(DISTINCT (e ->> 'detachment_id')::uuid) FROM jsonb_array_elements(v_also) e) THEN
    RAISE EXCEPTION 'save_supervisor_assignment: invalid p_also' USING ERRCODE = '22023';
  END IF;

  BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
    DELETE FROM public.detachment_supervisors WHERE false;   -- the table's statement locks, the territory lock among them

    PERFORM 1 FROM public.employees e WHERE e.id = p_employee_id FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    SELECT e.employee_type, e.status, e.start_date, e.position INTO v_type, v_status, v_joined, v_title FROM public.employees e WHERE e.id = p_employee_id;

    SELECT array_agg(s ORDER BY s) INTO v_sites
      FROM (SELECT p_detachment_id AS s UNION ALL SELECT (e ->> 'detachment_id')::uuid FROM jsonb_array_elements(v_also) e) x;

    -- sites, ids sorted; the one that gets a new Security Assistant as the store-group join locks it
    FOREACH v_site IN ARRAY v_sites LOOP
      SELECT * INTO v_cur FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_site AND ds.employee_id = p_employee_id;
      v_on := FOUND;
      v_target := CASE WHEN p_new ? 'position' THEN nullif(p_new ->> 'position', '') ELSE v_cur.position END;
      IF (NOT v_on AND v_type = 'sa') OR (v_target = 'Security Assistant' AND v_cur.position IS DISTINCT FROM v_target) THEN
        PERFORM 1 FROM public.detachments d WHERE d.id = v_site FOR NO KEY UPDATE NOWAIT;
      ELSE
        PERFORM 1 FROM public.detachments d WHERE d.id = v_site FOR KEY SHARE NOWAIT;
      END IF;
      IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    END LOOP;
    FOREACH v_site IN ARRAY v_sites LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('supervisor_allowance:' || v_site::text || ':' || p_employee_id::text, 0));
    END LOOP;
    -- the day of every date below. apply_supervisor_allowance dates by now(), so a save that waited past Manila midnight writes nothing and is sent again.
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;
    IF v_today <> (now() AT TIME ZONE 'Asia/Manila')::date THEN RETURN jsonb_build_object('result', 'busy'); END IF;

    -- read again under the locks and compare with what the user saw, before the first write
    SELECT sp.start_date INTO v_since FROM public.supervisor_profiles sp WHERE sp.employee_id = p_employee_id;
    SELECT * INTO v_allow FROM public.detachment_supervisor_allowance a
     WHERE a.detachment_id = p_detachment_id AND a.employee_id = p_employee_id AND a.effective_from <= v_today AND (a.effective_to IS NULL OR a.effective_to >= v_today)
     ORDER BY a.effective_from DESC, a.updated_at DESC NULLS LAST, a.id DESC LIMIT 1;
    SELECT * INTO v_cur FROM public.detachment_supervisors ds WHERE ds.detachment_id = p_detachment_id AND ds.employee_id = p_employee_id;
    v_on := FOUND;
    SELECT * INTO v_open FROM public.supervisor_position_history h WHERE h.detachment_id = p_detachment_id AND h.employee_id = p_employee_id AND h.ended_on IS NULL;
    IF v_on = v_add THEN RETURN jsonb_build_object('result', 'stale'); END IF;

    v_now := jsonb_build_object(
      'position', v_cur.position, 'shift', v_cur.shift, 'promotion_order_label', v_cur.promotion_order_label, 'position_since', v_open.started_on,
      'supervisor_since', v_since, 'client_subsidized', v_allow.client_subsidized, 'agency_subsidized', v_allow.agency_subsidized,
      'count_override', v_allow.count_override, 'standard_override', v_allow.standard_override);
    FOR v_key IN SELECT k FROM jsonb_object_keys(v_exp) k WHERE k NOT IN ('assigned', 'reason') LOOP
      IF nullif(v_exp ->> v_key, '') IS DISTINCT FROM nullif(v_now ->> v_key, '') THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    END LOOP;

    FOR v_entry IN SELECT e FROM jsonb_array_elements(v_also) e LOOP
      v_site := (v_entry ->> 'detachment_id')::uuid;
      SELECT * INTO v_cur FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_site AND ds.employee_id = p_employee_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_assigned'); END IF;
      SELECT * INTO v_open FROM public.supervisor_position_history h WHERE h.detachment_id = v_site AND h.employee_id = p_employee_id AND h.ended_on IS NULL;
      IF nullif(v_entry ->> 'position', '') IS DISTINCT FROM nullif(v_cur.position, '')
         OR (nullif(v_entry ->> 'position_since', ''))::date IS DISTINCT FROM v_open.started_on THEN
        RETURN jsonb_build_object('result', 'stale');
      END IF;
    END LOOP;

    -- refusals
    IF public.is_permanent_out_status(v_status) THEN RETURN jsonb_build_object('result', 'departed'); END IF;
    -- who can be added, as lib/detachments/assignable-employees.ts: a supervisor or SA by type, or a support role by job title. Someone listed stays editable.
    IF v_add AND NOT (coalesce(v_type IN ('supervisor', 'sa'), false) OR coalesce(v_title IN ('Safety Marshal', 'CCTV'), false)) THEN
      RETURN jsonb_build_object('result', 'not_assignable');
    END IF;
    IF p_new ? 'position' AND nullif(p_new ->> 'position', '') <> ALL (c_positions) THEN RETURN jsonb_build_object('result', 'invalid_position'); END IF;

    v_possince := (nullif(p_new ->> 'position_since', ''))::date;
    v_newsince := CASE WHEN p_new ? 'supervisor_since' THEN (nullif(p_new ->> 'supervisor_since', ''))::date ELSE v_since END;
    FOREACH v_site IN ARRAY v_sites LOOP
      SELECT * INTO v_cur FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_site AND ds.employee_id = p_employee_id;
      v_on := FOUND;
      SELECT * INTO v_open FROM public.supervisor_position_history h WHERE h.detachment_id = v_site AND h.employee_id = p_employee_id AND h.ended_on IS NULL;
      v_target := CASE WHEN p_new ? 'position' THEN nullif(p_new ->> 'position', '') ELSE nullif(v_cur.position, '') END;
      v_new_sa := (v_type = 'sa' OR v_target = 'Security Assistant')
                  AND NOT (v_on AND (v_type = 'sa' OR coalesce(v_cur.position = 'Security Assistant', false)));
      IF v_new_sa AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds JOIN public.employees e ON e.id = ds.employee_id
                               WHERE ds.detachment_id = v_site AND ds.employee_id <> p_employee_id AND (e.employee_type = 'sa' OR ds.position = 'Security Assistant')) THEN
        RETURN jsonb_build_object('result', 'sa_taken');
      END IF;
      IF v_on AND v_target IS DISTINCT FROM nullif(v_cur.position, '') THEN
        IF v_reason IS NULL THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;
        IF coalesce(v_possince, v_today) < v_open.started_on THEN RETURN jsonb_build_object('result', 'before_previous'); END IF;
      END IF;
    END LOOP;
    IF v_possince > v_today OR (p_new ? 'supervisor_since' AND v_newsince > v_today) THEN RETURN jsonb_build_object('result', 'future'); END IF;
    IF v_newsince IS DISTINCT FROM v_since AND v_newsince < v_joined THEN RETURN jsonb_build_object('result', 'before_joining'); END IF;

    -- writes. The history moves BEFORE the roster row, so the roster trigger finds nothing left to do whenever it runs.
    v_gapless := EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups);
    -- a known "in this position since" that was emptied while the edited site keeps its position. With a position change, no date means today.
    v_clear := p_new ? 'position_since' AND v_possince IS NULL AND EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.supervisor_position_history h ON h.detachment_id = ds.detachment_id AND h.employee_id = ds.employee_id AND h.ended_on IS NULL
       WHERE ds.detachment_id = p_detachment_id AND ds.employee_id = p_employee_id AND h.started_on IS NOT NULL
         AND (NOT p_new ? 'position' OR nullif(ds.position, '') IS NOT DISTINCT FROM nullif(p_new ->> 'position', '')));
    FOREACH v_site IN ARRAY v_sites LOOP
      SELECT * INTO v_cur FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_site AND ds.employee_id = p_employee_id;
      v_on := FOUND;
      SELECT * INTO v_open FROM public.supervisor_position_history h WHERE h.detachment_id = v_site AND h.employee_id = p_employee_id AND h.ended_on IS NULL;
      v_target := CASE WHEN p_new ? 'position' THEN nullif(p_new ->> 'position', '') ELSE nullif(v_cur.position, '') END;
      v_new_sa := (v_type = 'sa' OR v_target = 'Security Assistant')
                  AND NOT (v_on AND (v_type = 'sa' OR coalesce(v_cur.position = 'Security Assistant', false)));
      SELECT coalesce(array_agg(ds.employee_id), '{}'::uuid[]) INTO v_sa_before
        FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_site AND ds.position = 'Security Assistant';
      v_before := public.supervisor_doubled_days(p_employee_id, v_site);

      IF NOT v_on OR v_target IS DISTINCT FROM nullif(v_cur.position, '') THEN
        PERFORM public.supervisor_history_move(p_employee_id, v_site, v_target, coalesce(v_possince, v_today), v_reason, NULL);
      ELSIF v_target IS NOT NULL AND (v_possince IS NOT NULL OR v_clear) THEN
        IF v_open.id IS NULL THEN
          IF v_possince IS NOT NULL THEN
            PERFORM public.supervisor_history_move(p_employee_id, v_site, v_target, v_possince, v_reason, NULL);
          END IF;
        ELSIF v_open.started_on IS DISTINCT FROM v_possince THEN
          -- same position, another date: a correction of the open period
          IF NOT public.supervisor_period_correct(v_open.id, v_possince, NULL) THEN
            RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'overlap';
          END IF;
        END IF;
      END IF;
      IF NOT public.supervisor_periods_ok(p_employee_id, v_site, v_before) THEN
        RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'overlap';
      END IF;

      v_shift := v_cur.shift;
      v_label := v_cur.promotion_order_label;
      IF v_site = p_detachment_id THEN   -- shift and wording belong to the edited site only
        IF p_new ? 'shift' THEN v_shift := nullif(p_new ->> 'shift', ''); END IF;
        IF p_new ? 'promotion_order_label' THEN v_label := nullif(p_new ->> 'promotion_order_label', ''); END IF;
      END IF;
      IF NOT v_on THEN
        INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift, promotion_order_label)
        VALUES (v_site, p_employee_id, v_target, v_shift, v_label);
      ELSIF v_target IS DISTINCT FROM nullif(v_cur.position, '') OR v_shift IS DISTINCT FROM v_cur.shift OR v_label IS DISTINCT FROM v_cur.promotion_order_label THEN
        UPDATE public.detachment_supervisors SET position = v_target, shift = v_shift, promotion_order_label = v_label WHERE id = v_cur.id;
      END IF;
      -- a newly added Security Assistant joins the group the SA already has, as on sync_detachment_supervisors
      IF v_new_sa AND v_gapless THEN
        PERFORM public.store_groups_join_new_sa(v_site, v_sa_before);
      END IF;
    END LOOP;

    IF v_newsince IS DISTINCT FROM v_since THEN
      INSERT INTO public.supervisor_profiles AS sp (employee_id, start_date, updated_at, updated_by)
      VALUES (p_employee_id, v_newsince, now(), auth.uid())
      ON CONFLICT (employee_id) DO UPDATE SET start_date = excluded.start_date, updated_at = now(), updated_by = auth.uid()
        WHERE sp.start_date IS NOT DISTINCT FROM v_since;
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'stale'; END IF;
    END IF;

    -- allowance last: a key not sent keeps the value in force today
    v_client := CASE WHEN p_new ? 'client_subsidized' THEN nullif(p_new ->> 'client_subsidized', '') ELSE v_allow.client_subsidized END;
    v_agency := CASE WHEN p_new ? 'agency_subsidized' THEN nullif(p_new ->> 'agency_subsidized', '') ELSE v_allow.agency_subsidized END;
    v_count := CASE WHEN p_new ? 'count_override' THEN (nullif(p_new ->> 'count_override', ''))::integer ELSE v_allow.count_override END;
    v_standard := CASE WHEN p_new ? 'standard_override' THEN nullif(p_new ->> 'standard_override', '') ELSE v_allow.standard_override END;
    IF (v_client, v_agency, v_count, v_standard) IS DISTINCT FROM (v_allow.client_subsidized, v_allow.agency_subsidized, v_allow.count_override, v_allow.standard_override) THEN
      PERFORM public.apply_supervisor_allowance(p_detachment_id, p_employee_id, v_client, v_agency, v_count, v_standard);
    END IF;

    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN RETURN jsonb_build_object('result', 'busy');
    WHEN SQLSTATE 'EWH01' THEN RETURN jsonb_build_object('result', SQLERRM);
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.save_supervisor_assignment(uuid, uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.save_supervisor_assignment(uuid, uuid, jsonb, jsonb, jsonb) TO authenticated;

-- ---- 2. one person: remove -----------------------------------------------------------------------------------------------------------------------------------
-- p_expected: what the user saw. "position", "shift", "promotion_order_label" and "position_since" must be there (a null value is fine): the removal takes them
-- away. Every key sent is compared. Allowance rows stay, as before. For someone who left permanently and has no saved last post, every assignment is saved first.
-- result: saved | stale | reason_needed | busy
CREATE OR REPLACE FUNCTION public.remove_supervisor_assignment(p_detachment_id uuid, p_employee_id uuid, p_expected jsonb, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_today date;
  v_cur   public.detachment_supervisors%ROWTYPE;
  v_open  public.supervisor_position_history%ROWTYPE;
  v_since date;
  v_allow public.detachment_supervisor_allowance%ROWTYPE;
  v_now   jsonb;
  v_key   text;
  v_exited_at timestamptz;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('clients'), false) THEN
    RAISE EXCEPTION 'Not authorized to change supervisor assignments' USING ERRCODE = '42501';
  END IF;
  IF p_detachment_id IS NULL OR p_employee_id IS NULL OR jsonb_typeof(p_expected) IS DISTINCT FROM 'object'
     OR NOT (p_expected ?& ARRAY['position', 'shift', 'promotion_order_label', 'position_since']) THEN
    RAISE EXCEPTION 'remove_supervisor_assignment: invalid input' USING ERRCODE = '22023';
  END IF;
  IF nullif(btrim(p_reason), '') IS NULL THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;

  BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
    DELETE FROM public.detachment_supervisors WHERE false;
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;
    PERFORM 1 FROM public.employees e WHERE e.id = p_employee_id FOR KEY SHARE NOWAIT;
    PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR KEY SHARE NOWAIT;
    PERFORM pg_advisory_xact_lock(hashtextextended('supervisor_allowance:' || p_detachment_id::text || ':' || p_employee_id::text, 0));

    SELECT * INTO v_cur FROM public.detachment_supervisors ds WHERE ds.detachment_id = p_detachment_id AND ds.employee_id = p_employee_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    SELECT * INTO v_open FROM public.supervisor_position_history h WHERE h.detachment_id = p_detachment_id AND h.employee_id = p_employee_id AND h.ended_on IS NULL;
    SELECT sp.start_date INTO v_since FROM public.supervisor_profiles sp WHERE sp.employee_id = p_employee_id;
    SELECT * INTO v_allow FROM public.detachment_supervisor_allowance a
     WHERE a.detachment_id = p_detachment_id AND a.employee_id = p_employee_id AND a.effective_from <= v_today AND (a.effective_to IS NULL OR a.effective_to >= v_today)
     ORDER BY a.effective_from DESC, a.updated_at DESC NULLS LAST, a.id DESC LIMIT 1;
    v_now := jsonb_build_object(
      'position', v_cur.position, 'shift', v_cur.shift, 'promotion_order_label', v_cur.promotion_order_label, 'position_since', v_open.started_on,
      'supervisor_since', v_since, 'client_subsidized', v_allow.client_subsidized, 'agency_subsidized', v_allow.agency_subsidized,
      'count_override', v_allow.count_override, 'standard_override', v_allow.standard_override);
    FOR v_key IN SELECT k FROM jsonb_object_keys(p_expected) k WHERE k <> 'assigned' LOOP
      IF NOT v_now ? v_key THEN RAISE EXCEPTION 'remove_supervisor_assignment: unknown key' USING ERRCODE = '22023'; END IF;
      IF nullif(p_expected ->> v_key, '') IS DISTINCT FROM nullif(v_now ->> v_key, '') THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    END LOOP;

    -- SAVE BEFORE DELETE, under the rule of clear_permanent_out_assignments(): someone permanently out with no saved row gets every assignment they hold
    -- saved, with the allowance rate of the day they left; someone with any saved row gets nothing new.
    v_exited_at := clock_timestamp();
    INSERT INTO public.supervisor_exit_snapshots
      (employee_id, exited_at, exit_status, detachment_id, detachment_name, position, shift, client_subsidized, agency_subsidized, allowance_effective_from)
    SELECT e.id, v_exited_at, e.status, g.detachment_id, d.name, g.position, g.shift, a.client_subsidized, a.agency_subsidized, a.effective_from
      FROM public.employees e
      JOIN public.detachment_supervisors g ON g.employee_id = e.id
      LEFT JOIN public.detachments d ON d.id = g.detachment_id
      CROSS JOIN LATERAL (SELECT public.supervisor_change_day(e.id, v_today) AS day) out_on
      LEFT JOIN LATERAL (
        SELECT x.client_subsidized, x.agency_subsidized, x.effective_from
          FROM public.detachment_supervisor_allowance x
         WHERE x.detachment_id = g.detachment_id AND x.employee_id = e.id AND x.effective_from <= out_on.day AND (x.effective_to IS NULL OR x.effective_to >= out_on.day)
         ORDER BY x.effective_from DESC, x.updated_at DESC NULLS LAST, x.id DESC
         LIMIT 1
      ) a ON true
     WHERE e.id = p_employee_id AND public.is_permanent_out_status(e.status)
       AND NOT EXISTS (SELECT 1 FROM public.supervisor_exit_snapshots s WHERE s.employee_id = e.id);

    -- the day the person left, for someone who is permanently out
    PERFORM public.supervisor_history_move(p_employee_id, p_detachment_id, NULL, least(public.supervisor_change_day(p_employee_id, v_today), v_today), NULL, btrim(p_reason));
    DELETE FROM public.detachment_supervisors WHERE id = v_cur.id;
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.remove_supervisor_assignment(uuid, uuid, jsonb, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.remove_supervisor_assignment(uuid, uuid, jsonb, text) TO authenticated;

-- ---- 3. Paste many / Copy: the two amounts, all or nothing ----------------------------------------------------------------------------------------------------
-- p_rows: [{"employee_id", "client_subsidized", "agency_subsidized", "expected_client_subsidized", "expected_agency_subsidized"}]; expected_* are the amounts
-- the user saw (null or "" = none). A person no longer on the site, or amounts that differ from those seen, make the whole batch stale. The overrides in force
-- today are read under the person's lock and kept as they are, so an override changed a moment before is kept. result: saved (with "changed") | stale | busy
CREATE OR REPLACE FUNCTION public.save_supervisor_amounts(p_detachment_id uuid, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_today   date;
  r         record;
  v_allow   public.detachment_supervisor_allowance%ROWTYPE;
  v_client  text;
  v_agency  text;
  v_changed int := 0;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('clients'), false) THEN
    RAISE EXCEPTION 'Not authorized to change supervisor allowances' USING ERRCODE = '42501';
  END IF;
  IF p_detachment_id IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) e
                 WHERE jsonb_typeof(e) <> 'object' OR e ->> 'employee_id' IS NULL
                    OR NOT (e ? 'client_subsidized' AND e ? 'agency_subsidized' AND e ? 'expected_client_subsidized' AND e ? 'expected_agency_subsidized'))
     OR (SELECT count(*) <> count(DISTINCT (e ->> 'employee_id')::uuid) FROM jsonb_array_elements(p_rows) e) THEN
    RAISE EXCEPTION 'save_supervisor_amounts: invalid input' USING ERRCODE = '22023';
  END IF;

  BEGIN
    -- every person first, without waiting, before the first lock or write
    FOR r IN SELECT (e ->> 'employee_id')::uuid AS id FROM jsonb_array_elements(p_rows) e ORDER BY 1 LOOP
      PERFORM 1 FROM public.employees x WHERE x.id = r.id FOR KEY SHARE NOWAIT;
      IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    END LOOP;
    PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    FOR r IN SELECT (e ->> 'employee_id')::uuid AS id FROM jsonb_array_elements(p_rows) e ORDER BY 1 LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('supervisor_allowance:' || p_detachment_id::text || ':' || r.id::text, 0));
    END LOOP;
    -- as in the one-person save: apply_supervisor_allowance dates by now()
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;
    IF v_today <> (now() AT TIME ZONE 'Asia/Manila')::date THEN RETURN jsonb_build_object('result', 'busy'); END IF;

    -- a refusal at any row raises, so the rows before it are undone too
    FOR r IN SELECT (e ->> 'employee_id')::uuid AS id, nullif(e ->> 'client_subsidized', '') AS client, nullif(e ->> 'agency_subsidized', '') AS agency,
                    nullif(e ->> 'expected_client_subsidized', '') AS seen_client, nullif(e ->> 'expected_agency_subsidized', '') AS seen_agency
               FROM jsonb_array_elements(p_rows) e ORDER BY 1 LOOP
      IF NOT EXISTS (SELECT 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id = p_detachment_id AND ds.employee_id = r.id) THEN
        RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'stale';
      END IF;
      SELECT * INTO v_allow FROM public.detachment_supervisor_allowance a
       WHERE a.detachment_id = p_detachment_id AND a.employee_id = r.id AND a.effective_from <= v_today AND (a.effective_to IS NULL OR a.effective_to >= v_today)
       ORDER BY a.effective_from DESC, a.updated_at DESC NULLS LAST, a.id DESC LIMIT 1;
      IF (r.seen_client, r.seen_agency) IS DISTINCT FROM (nullif(v_allow.client_subsidized, ''), nullif(v_allow.agency_subsidized, '')) THEN
        RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'stale';
      END IF;
      v_client := r.client;
      v_agency := r.agency;
      IF (v_client, v_agency) IS DISTINCT FROM (v_allow.client_subsidized, v_allow.agency_subsidized) THEN
        PERFORM public.apply_supervisor_allowance(p_detachment_id, r.id, v_client, v_agency, v_allow.count_override, v_allow.standard_override);
        v_changed := v_changed + 1;
      END IF;
    END LOOP;
    RETURN jsonb_build_object('result', 'saved', 'changed', v_changed);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN RETURN jsonb_build_object('result', 'busy');
    WHEN SQLSTATE 'EWH01' THEN RETURN jsonb_build_object('result', SQLERRM);
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.save_supervisor_amounts(uuid, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.save_supervisor_amounts(uuid, jsonb) TO authenticated;

-- ---- 4. Supervisor since ----------------------------------------------------------------------------------------------------------------------------------------
-- p_rows: up to 200 {"employee_id", "expected", "date"}. Returns [{"employee_id", "result"}]: saved | stale | before_joining | future | busy (then every row).
-- Only a NEW date before the joining date is refused; one that is on file already stays.
CREATE OR REPLACE FUNCTION public.set_supervisor_since(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_today    date;
  r          record;
  v_out      jsonb := '[]'::jsonb;
  v_result   text;
  v_joined   date;
  v_cur      date;
  v_has_row  boolean;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('clients') OR public.can_edit_admin_section('human-resources'), false) THEN
    RAISE EXCEPTION 'Not authorized to change supervisor records' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'set_supervisor_since: invalid input' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) > 200
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) e WHERE jsonb_typeof(e) <> 'object' OR e ->> 'employee_id' IS NULL OR NOT (e ? 'expected' AND e ? 'date')) THEN
    RAISE EXCEPTION 'set_supervisor_since: invalid input' USING ERRCODE = '22023';
  END IF;

  BEGIN
    FOR r IN SELECT DISTINCT (e ->> 'employee_id')::uuid AS id FROM jsonb_array_elements(p_rows) e ORDER BY 1 LOOP
      PERFORM 1 FROM public.employees x WHERE x.id = r.id FOR KEY SHARE NOWAIT;
    END LOOP;
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;

    FOR r IN SELECT (e ->> 'employee_id')::uuid AS id, (nullif(e ->> 'expected', ''))::date AS expected, (nullif(e ->> 'date', ''))::date AS since
               FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(e, ord) ORDER BY ord LOOP
      SELECT x.start_date INTO v_joined FROM public.employees x WHERE x.id = r.id;
      IF NOT FOUND THEN
        v_result := 'stale';
      ELSE
        SELECT sp.start_date INTO v_cur FROM public.supervisor_profiles sp WHERE sp.employee_id = r.id;
        v_has_row := FOUND;
        IF r.since > v_today THEN
          v_result := 'future';
        ELSIF r.since IS DISTINCT FROM v_cur AND r.since < v_joined THEN
          v_result := 'before_joining';
        ELSIF NOT v_has_row AND r.since IS NULL THEN
          v_result := CASE WHEN r.expected IS NULL THEN 'saved' ELSE 'stale' END;   -- nothing to clear: no empty profile row
        ELSE
          -- compare and write in one statement, the first insert included
          INSERT INTO public.supervisor_profiles AS sp (employee_id, start_date, updated_at, updated_by)
          SELECT r.id, r.since, now(), auth.uid()
           WHERE r.expected IS NULL OR EXISTS (SELECT 1 FROM public.supervisor_profiles p WHERE p.employee_id = r.id)
          ON CONFLICT (employee_id) DO UPDATE SET start_date = excluded.start_date, updated_at = now(), updated_by = auth.uid()
            WHERE sp.start_date IS NOT DISTINCT FROM r.expected;
          v_result := CASE WHEN FOUND THEN 'saved' ELSE 'stale' END;
        END IF;
      END IF;
      v_out := v_out || jsonb_build_object('employee_id', r.id, 'result', v_result);
    END LOOP;
    RETURN v_out;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('employee_id', e ->> 'employee_id', 'result', 'busy') ORDER BY ord), '[]'::jsonb)
                FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(e, ord));
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.set_supervisor_since(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.set_supervisor_since(jsonb) TO authenticated;

-- ---- 5. history corrections ---------------------------------------------------------------------------------------------------------------------------------------
-- p_rows: up to 200 {"id", "expected": {"started_on", "ended_on"}, "started_on", "ended_on", "evidence_order_id"?}. Returns [{"id", "result"}], each row on its
-- own: saved | stale | future | overlap | not_allowed (only the roster opens and closes a period; an end before the start) | busy (then every row).
-- A boundary shared with the neighbouring period moves both.
CREATE OR REPLACE FUNCTION public.correct_position_periods(p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_today  date;
  r        record;
  h        public.supervisor_position_history%ROWTYPE;
  v_out    jsonb := '[]'::jsonb;
  v_result text;
  v_before datemultirange;
  v_start  date;
  v_end    date;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('clients') OR public.can_edit_admin_section('human-resources'), false) THEN
    RAISE EXCEPTION 'Not authorized to change supervisor records' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'correct_position_periods: invalid input' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) > 200
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) e
                 WHERE jsonb_typeof(e) <> 'object' OR e ->> 'id' IS NULL OR jsonb_typeof(e -> 'expected') IS DISTINCT FROM 'object'
                    OR NOT (e ? 'started_on' AND e ? 'ended_on') OR NOT (e -> 'expected' ? 'started_on' AND e -> 'expected' ? 'ended_on')) THEN
    RAISE EXCEPTION 'correct_position_periods: invalid input' USING ERRCODE = '22023';
  END IF;

  BEGIN
    DELETE FROM public.detachment_supervisors WHERE false;   -- the roster lock first, as every writer of the history
    FOR r IN SELECT DISTINCT x.employee_id, x.detachment_id FROM public.supervisor_position_history x
              WHERE x.id IN (SELECT (e ->> 'id')::bigint FROM jsonb_array_elements(p_rows) e)
              ORDER BY 1, 2 LOOP
      PERFORM 1 FROM public.employees e WHERE e.id = r.employee_id FOR KEY SHARE NOWAIT;
      PERFORM 1 FROM public.detachments d WHERE d.id = r.detachment_id FOR KEY SHARE NOWAIT;
    END LOOP;
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;

    FOR r IN SELECT e AS doc FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(e, ord) ORDER BY ord LOOP
      v_start := (nullif(r.doc ->> 'started_on', ''))::date;
      v_end := (nullif(r.doc ->> 'ended_on', ''))::date;
      SELECT * INTO h FROM public.supervisor_position_history x WHERE x.id = (r.doc ->> 'id')::bigint FOR UPDATE;
      IF NOT FOUND
         OR h.started_on IS DISTINCT FROM (nullif(r.doc -> 'expected' ->> 'started_on', ''))::date
         OR h.ended_on IS DISTINCT FROM (nullif(r.doc -> 'expected' ->> 'ended_on', ''))::date THEN
        v_result := 'stale';
      ELSIF v_start > v_today OR v_end > v_today THEN
        v_result := 'future';
      ELSIF (h.ended_on IS NULL) <> (v_end IS NULL) OR coalesce(v_start > v_end, false) THEN
        v_result := 'not_allowed';
      ELSE
        BEGIN
          v_before := public.supervisor_doubled_days(h.employee_id, h.detachment_id);
          IF NOT public.supervisor_period_correct(h.id, v_start, v_end) THEN
            RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'overlap';
          END IF;
          IF NOT public.supervisor_periods_ok(h.employee_id, h.detachment_id, v_before) THEN
            RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'overlap';
          END IF;
          IF r.doc ? 'evidence_order_id' AND NOT coalesce(v_start = v_end, false) THEN
            -- onto the row that holds the corrected days now: the correction may have joined this period into another of the same position
            UPDATE public.supervisor_position_history x SET evidence_order_id = (nullif(r.doc ->> 'evidence_order_id', ''))::uuid, corrected_by = auth.uid(), corrected_at = now()
             WHERE x.id = (SELECT n.id FROM public.supervisor_position_history n
                            WHERE n.id = h.id
                               OR (n.employee_id = h.employee_id AND n.detachment_id IS NOT DISTINCT FROM h.detachment_id
                                   AND (h.detachment_id IS NOT NULL OR n.detachment_name = h.detachment_name) AND n.position = h.position AND NOT n.merged_away
                                   AND (n.started_on IS NULL OR n.started_on <= v_start) AND (n.ended_on IS NULL OR n.ended_on >= v_end))
                            ORDER BY (n.id = h.id) DESC, n.corrected_at DESC NULLS LAST, n.id LIMIT 1);
          END IF;
          v_result := 'saved';
        EXCEPTION WHEN SQLSTATE 'EWH01' THEN
          v_result := SQLERRM;
        END;
      END IF;
      v_out := v_out || jsonb_build_object('id', (r.doc ->> 'id')::bigint, 'result', v_result);
    END LOOP;
    RETURN v_out;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('id', (e ->> 'id')::bigint, 'result', 'busy') ORDER BY ord), '[]'::jsonb)
                FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(e, ord));
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.correct_position_periods(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.correct_position_periods(jsonb) TO authenticated;

-- "Add an earlier position": closed periods only, nothing after today, source manual or paper.
-- result: saved | future | overlap | not_allowed | busy
CREATE OR REPLACE FUNCTION public.add_position_period(
  p_employee_id uuid, p_detachment_id uuid, p_position text, p_started_on date, p_ended_on date, p_reason text, p_source text, p_evidence_order_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_today  date;
  v_name   text;
  v_before datemultirange;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('clients') OR public.can_edit_admin_section('human-resources'), false) THEN
    RAISE EXCEPTION 'Not authorized to change supervisor records' USING ERRCODE = '42501';
  END IF;
  IF p_position IS NULL OR p_position NOT IN ('Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever', 'Safety Marshal', 'CCTV', 'Security Assistant')
     OR p_source IS NULL OR p_source NOT IN ('manual', 'paper') OR p_ended_on IS NULL OR coalesce(p_started_on >= p_ended_on, false) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  BEGIN
    DELETE FROM public.detachment_supervisors WHERE false;
    v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;
    IF p_ended_on > v_today OR p_started_on > v_today THEN RETURN jsonb_build_object('result', 'future'); END IF;
    PERFORM 1 FROM public.employees e WHERE e.id = p_employee_id FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_allowed'); END IF;
    SELECT d.name INTO v_name FROM public.detachments d WHERE d.id = p_detachment_id FOR KEY SHARE NOWAIT;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_allowed'); END IF;

    v_before := public.supervisor_doubled_days(p_employee_id, p_detachment_id);
    INSERT INTO public.supervisor_position_history (employee_id, detachment_id, detachment_name, position, started_on, ended_on, reason, source, evidence_order_id, created_by)
    VALUES (p_employee_id, p_detachment_id, v_name, p_position, p_started_on, p_ended_on, nullif(btrim(p_reason), ''), p_source, p_evidence_order_id, auth.uid());
    PERFORM public.supervisor_periods_normalize(p_employee_id, p_detachment_id);
    IF NOT public.supervisor_periods_ok(p_employee_id, p_detachment_id, v_before) THEN
      RAISE EXCEPTION USING ERRCODE = 'EWH01', MESSAGE = 'overlap';
    END IF;
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN RETURN jsonb_build_object('result', 'busy');
    WHEN SQLSTATE 'EWH01' THEN RETURN jsonb_build_object('result', SQLERRM);
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.add_position_period(uuid, uuid, text, date, date, text, text, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.add_position_period(uuid, uuid, text, date, date, text, text, uuid) TO authenticated;

-- ---- 6. a reason added later to a promotion or role change --------------------------------------------------------------------------------------------------------
DO $cols$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.employee_classification_changes
    ADD COLUMN IF NOT EXISTS reason_added_by uuid,
    ADD COLUMN IF NOT EXISTS reason_added_at timestamptz;
END
$cols$;

-- Fills an empty reason, or changes one that was added later; never one given at the time. result: saved | stale | reason_needed | given_at_time | busy
CREATE OR REPLACE FUNCTION public.add_classification_reason(p_id uuid, p_expected text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_reason text;
  v_added  timestamptz;
BEGIN
  IF NOT coalesce(public.can_edit_admin_section('human-resources'), false) THEN
    RAISE EXCEPTION 'Not authorized to add a reason' USING ERRCODE = '42501';
  END IF;
  IF nullif(btrim(p_reason), '') IS NULL THEN RETURN jsonb_build_object('result', 'reason_needed'); END IF;

  BEGIN
    SELECT nullif(btrim(c.reason), ''), c.reason_added_at INTO v_reason, v_added
      FROM public.employee_classification_changes c WHERE c.id = p_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    IF v_reason IS DISTINCT FROM nullif(btrim(p_expected), '') THEN RETURN jsonb_build_object('result', 'stale'); END IF;
    IF v_reason IS NOT NULL AND v_added IS NULL THEN RETURN jsonb_build_object('result', 'given_at_time'); END IF;
    UPDATE public.employee_classification_changes SET reason = btrim(p_reason), reason_added_by = auth.uid(), reason_added_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.add_classification_reason(uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.add_classification_reason(uuid, text, text) TO authenticated;

-- ---- 7. Promotion Order signatories: the list is replaced in one transaction ------------------------------------------------------------------------------------
-- p_rows / p_expected: [{"role_label", "name", "title"}] in order; p_expected is the list as the user saw it. result: saved | stale | role_needed | name_needed | busy
-- admin-tier-ok: save_promotion_signatories — the admin tier is checked through is_admin_tier(); the super_admin / department_manager literals mirror canEditSettings.
CREATE OR REPLACE FUNCTION public.save_promotion_signatories(p_rows jsonb, p_expected jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_current  jsonb;
  v_expected jsonb;
BEGIN
  IF NOT coalesce(public.is_active_user() AND public.is_admin_tier()
                  AND (SELECT p.roles && ARRAY['super_admin', 'department_manager']::text[] FROM public.profiles p WHERE p.id = auth.uid()), false) THEN
    RAISE EXCEPTION 'Only a Super Admin or Department Manager can change the signatories' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_typeof(p_expected) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'save_promotion_signatories: invalid input' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) e WHERE coalesce(btrim(e ->> 'role_label'), '') = '') THEN
    RETURN jsonb_build_object('result', 'role_needed');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) e WHERE coalesce(btrim(e ->> 'name'), '') = '') THEN
    RETURN jsonb_build_object('result', 'name_needed');
  END IF;

  BEGIN
    LOCK TABLE public.promotion_order_signatories IN SHARE ROW EXCLUSIVE MODE;
    SELECT coalesce(jsonb_agg(jsonb_build_object('role_label', s.role_label, 'name', s.name, 'title', s.title) ORDER BY s.sort_order, s.created_at, s.id), '[]'::jsonb)
      INTO v_current FROM public.promotion_order_signatories s;
    SELECT coalesce(jsonb_agg(jsonb_build_object('role_label', e ->> 'role_label', 'name', e ->> 'name', 'title', e ->> 'title') ORDER BY ord), '[]'::jsonb)
      INTO v_expected FROM jsonb_array_elements(p_expected) WITH ORDINALITY AS t(e, ord);
    IF v_current <> v_expected THEN RETURN jsonb_build_object('result', 'stale'); END IF;

    DELETE FROM public.promotion_order_signatories WHERE id IS NOT NULL;
    INSERT INTO public.promotion_order_signatories (role_label, name, title, sort_order, active, updated_at, updated_by)
    SELECT btrim(e ->> 'role_label'), btrim(e ->> 'name'), coalesce(btrim(e ->> 'title'), ''), (ord * 10)::int, true, now(), auth.uid()
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(e, ord);
    RETURN jsonb_build_object('result', 'saved');
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN RETURN jsonb_build_object('result', 'busy');
  END;
END
$fn$;
REVOKE ALL ON FUNCTION public.save_promotion_signatories(jsonb, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.save_promotion_signatories(jsonb, jsonb) TO authenticated;
