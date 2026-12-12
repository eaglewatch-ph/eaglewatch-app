-- Applier for the roster column-shift recovery.
--
-- The export writes the trailing 5-value block (Date Resigned .. ATM Number)
-- one column LEFT of its headers from 2026-06-03 on, so the importer read the
-- neighbour's value. Two data losses followed:
--   * `resigned` guards' exit dates were never captured (their value sits under
--     the header "Actual Location Category"). ~4,281 episodes fell back to the
--     2026-05-27 bulk-import placeholder that public.is_undated_exit() treats
--     as "date unknown" and every Experience surface excludes.
--   * ATM numbers stopped updating (the "ATM Number" column reads empty).
-- Evidence + detection: scripts/roster_sheet_columns.py.
--
-- The recovered values live in the archived sheets, not in this file: a
-- 4,500-row VALUES list is unreviewable and would replay pointlessly in CI.
-- scripts/backfill_roster_shift_2026_07_27.py re-derives them from
-- docs/imports/ and calls this RPC — dry-run by default, --apply to write.
-- Re-running is a no-op once applied.
--
-- NOTE: giving a placeholder row a real end_date brings that episode back INTO
-- the Experience service-clock maths. That is the intent, not a side effect.

CREATE OR REPLACE FUNCTION public._apply_roster_shift_backfill(
  p_exits jsonb DEFAULT '[]'::jsonb,   -- [{ep_id, emp_id, new_end}]
  p_atms  jsonb DEFAULT '[]'::jsonb,   -- [{emp_id, atm}]
  p_apply boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
SET statement_timeout TO '600s'
AS $function$
DECLARE
  v_bad        int := 0;
  v_future     int := 0;
  v_ep_would   int := 0;
  v_emp_would  int := 0;
  v_atm_would  int := 0;
  v_ep_done    int := 0;
  v_emp_done   int := 0;
  v_atm_done   int := 0;
  v_today      date := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  CREATE TEMP TABLE _sx (ep_id uuid, emp_id uuid, new_end date) ON COMMIT DROP;
  INSERT INTO _sx (ep_id, emp_id, new_end)
  SELECT (r->>'ep_id')::uuid, (r->>'emp_id')::uuid, (r->>'new_end')::date
  FROM jsonb_array_elements(p_exits) r;

  CREATE TEMP TABLE _sa (emp_id uuid, atm text) ON COMMIT DROP;
  INSERT INTO _sa (emp_id, atm)
  SELECT (r->>'emp_id')::uuid, NULLIF(r->>'atm','')
  FROM jsonb_array_elements(p_atms) r;

  -- Every target must still exist, still be terminal, and never end before it
  -- started.
  SELECT count(*) INTO v_bad
  FROM _sx b
  LEFT JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
  WHERE ep.id IS NULL
     OR ep.exit_reason IS NULL
     OR b.new_end IS NULL
     OR (ep.start_date IS NOT NULL AND b.new_end < ep.start_date);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'roster_shift: % exit row(s) missing, non-terminal, or ending before start', v_bad;
  END IF;

  -- Advisory only: a future exit date is legitimate for a filed-in-advance
  -- resignation, but a spike would mean the sheet moved again.
  SELECT count(*) INTO v_future FROM _sx WHERE new_end > v_today;

  SELECT count(*) INTO v_ep_would
  FROM _sx b JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
  WHERE ep.end_date IS DISTINCT FROM b.new_end;

  SELECT count(*) INTO v_emp_would
  FROM _sx b JOIN public.employees e ON e.id = b.emp_id
  WHERE e.end_date IS DISTINCT FROM b.new_end;

  SELECT count(*) INTO v_atm_would
  FROM _sa a JOIN public.employees e ON e.id = a.emp_id
  WHERE a.atm IS NOT NULL AND e.atm_number IS DISTINCT FROM a.atm;

  IF p_apply THEN
    UPDATE public.employee_employment_episodes ep
    SET end_date = b.new_end
    FROM _sx b
    WHERE ep.id = b.ep_id AND ep.end_date IS DISTINCT FROM b.new_end;
    GET DIAGNOSTICS v_ep_done = ROW_COUNT;

    -- end_date-only UPDATE fires no employee trigger
    -- (_episode_lifecycle_on_status_change is AFTER UPDATE OF status), so this
    -- cannot feed back into the episode write above.
    UPDATE public.employees e
    SET end_date = b.new_end
    FROM _sx b
    WHERE e.id = b.emp_id AND e.end_date IS DISTINCT FROM b.new_end;
    GET DIAGNOSTICS v_emp_done = ROW_COUNT;

    UPDATE public.employees e
    SET atm_number = a.atm,
        with_atm   = true
    FROM _sa a
    WHERE e.id = a.emp_id AND a.atm IS NOT NULL
      AND e.atm_number IS DISTINCT FROM a.atm;
    GET DIAGNOSTICS v_atm_done = ROW_COUNT;

    SELECT count(*) INTO v_bad
    FROM _sx b JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
    WHERE ep.end_date IS DISTINCT FROM b.new_end;
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'roster_shift: % exit row(s) did not take', v_bad;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'input', jsonb_build_object('exits', jsonb_array_length(p_exits),
                                'atms',  jsonb_array_length(p_atms)),
    'would_change', jsonb_build_object('episode_end_date', v_ep_would,
                                       'employee_end_date', v_emp_would,
                                       'atm_number', v_atm_would),
    'changed', jsonb_build_object('episode_end_date', v_ep_done,
                                  'employee_end_date', v_emp_done,
                                  'atm_number', v_atm_done),
    'future_dated_exits', v_future,
    'undated_exits_remaining', (
      SELECT count(*) FROM public.employee_employment_episodes
      WHERE exit_reason IS NOT NULL AND public.is_undated_exit(end_date, source))
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._apply_roster_shift_backfill(jsonb, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._apply_roster_shift_backfill(jsonb, jsonb, boolean) TO service_role;
