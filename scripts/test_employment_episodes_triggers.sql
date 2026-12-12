-- Trigger correctness tests for employee_employment_episodes.
-- Run via mcp__plugin_supabase_supabase__execute_sql.  Creates a synthetic
-- test employee, runs scenarios, asserts via RAISE, then cleans up.
-- Wrap the whole thing in a transaction that ROLLBACKs at the end so
-- nothing leaks to prod.

BEGIN;

-- Disable the audit trigger temporarily (we don't want test rows to log).
-- (Not strictly necessary; left for reference if audit becomes noisy.)

DO $$
DECLARE
  v_emp_id uuid;
  v_episode_count int;
  v_open_code text;
  v_open_reason text;
BEGIN
  ------------------------------------------------------------------
  -- Scenario A: INSERT trigger opens initial episode for new guard
  ------------------------------------------------------------------
  INSERT INTO public.employees (employee_type, full_name, status, guard_code, start_date)
  VALUES ('guard', 'TEST_EPISODES_A', 'for_interview', 'TST_A1', CURRENT_DATE)
  RETURNING id INTO v_emp_id;

  SELECT count(*) INTO v_episode_count
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id;
  IF v_episode_count <> 1 THEN
    RAISE EXCEPTION 'A FAIL: expected 1 episode after INSERT, got %', v_episode_count;
  END IF;

  SELECT guard_code, exit_reason INTO v_open_code, v_open_reason
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id;
  IF v_open_code <> 'TST_A1' OR v_open_reason IS NOT NULL THEN
    RAISE EXCEPTION 'A FAIL: open episode should have code=TST_A1 and exit_reason=NULL; got (%, %)',
      v_open_code, v_open_reason;
  END IF;

  ------------------------------------------------------------------
  -- Scenario B: status → terminal closes the open episode
  ------------------------------------------------------------------
  UPDATE public.employees SET status='resigned', end_date = CURRENT_DATE WHERE id = v_emp_id;

  SELECT count(*) INTO v_episode_count
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id AND exit_reason IS NULL;
  IF v_episode_count <> 0 THEN
    RAISE EXCEPTION 'B FAIL: open episode should be closed after status=resigned';
  END IF;

  SELECT exit_reason INTO v_open_reason
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id;
  IF v_open_reason <> 'resigned' THEN
    RAISE EXCEPTION 'B FAIL: closed episode should have exit_reason=resigned, got %', v_open_reason;
  END IF;

  ------------------------------------------------------------------
  -- Scenario C: status → non-terminal (back to duty) opens a new episode
  ------------------------------------------------------------------
  UPDATE public.employees SET status='on_duty', guard_code='TST_A2' WHERE id = v_emp_id;

  SELECT count(*) INTO v_episode_count
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id;
  IF v_episode_count <> 2 THEN
    RAISE EXCEPTION 'C FAIL: should have 2 episodes (one closed, one open), got %', v_episode_count;
  END IF;

  SELECT count(*) INTO v_episode_count
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id AND exit_reason IS NULL;
  IF v_episode_count <> 1 THEN
    RAISE EXCEPTION 'C FAIL: should have exactly 1 open episode, got %', v_episode_count;
  END IF;

  SELECT guard_code INTO v_open_code
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id AND exit_reason IS NULL;
  IF v_open_code <> 'TST_A2' THEN
    RAISE EXCEPTION 'C FAIL: new open episode should have code=TST_A2, got %', v_open_code;
  END IF;

  ------------------------------------------------------------------
  -- Scenario D: leave status does NOT change episode count
  ------------------------------------------------------------------
  UPDATE public.employees SET status='on_vacation_leave' WHERE id = v_emp_id;

  SELECT count(*) INTO v_episode_count
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id AND exit_reason IS NULL;
  IF v_episode_count <> 1 THEN
    RAISE EXCEPTION 'D FAIL: leave should keep episode open, got % open', v_episode_count;
  END IF;

  ------------------------------------------------------------------
  -- Scenario E: code change syncs to open episode
  ------------------------------------------------------------------
  UPDATE public.employees SET guard_code='TST_A3' WHERE id = v_emp_id;

  SELECT guard_code INTO v_open_code
    FROM public.employee_employment_episodes WHERE employee_id = v_emp_id AND exit_reason IS NULL;
  IF v_open_code <> 'TST_A3' THEN
    RAISE EXCEPTION 'E FAIL: open episode code should sync to TST_A3, got %', v_open_code;
  END IF;

  ------------------------------------------------------------------
  -- Scenario F: array column reflects closed episode's code
  ------------------------------------------------------------------
  -- Trigger 4 should have written TST_A1 (the code of the now-closed episode) into employees.previous_guard_codes
  PERFORM 1 FROM public.employees
    WHERE id = v_emp_id AND 'TST_A1' = ANY(previous_guard_codes);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F FAIL: TST_A1 should be in previous_guard_codes array';
  END IF;

  -- And TST_A3 (current code) should NOT be in the array
  PERFORM 1 FROM public.employees
    WHERE id = v_emp_id AND 'TST_A3' = ANY(previous_guard_codes);
  IF FOUND THEN
    RAISE EXCEPTION 'F FAIL: TST_A3 (current code) should NOT be in previous_guard_codes';
  END IF;

  ------------------------------------------------------------------
  -- Scenario G: unique index prevents two open episodes
  ------------------------------------------------------------------
  BEGIN
    INSERT INTO public.employee_employment_episodes (employee_id, guard_code, start_date, source)
    VALUES (v_emp_id, 'TST_DUP', CURRENT_DATE, 'manual');
    RAISE EXCEPTION 'G FAIL: should have hit unique violation';
  EXCEPTION WHEN unique_violation THEN
    -- expected; continue
  END;

  ------------------------------------------------------------------
  -- Scenario H: legacy episodes don't violate unique index
  ------------------------------------------------------------------
  INSERT INTO public.employee_employment_episodes
    (employee_id, guard_code, start_date, end_date, exit_reason, source)
  VALUES (v_emp_id, 'TST_LEG', NULL, NULL, 'unknown_legacy', 'legacy_array');
  -- If we get here, the insert succeeded — verify the row is there
  SELECT count(*) INTO v_episode_count
    FROM public.employee_employment_episodes
    WHERE employee_id = v_emp_id AND exit_reason = 'unknown_legacy';
  IF v_episode_count <> 1 THEN
    RAISE EXCEPTION 'H FAIL: legacy episode insert should succeed, got % rows', v_episode_count;
  END IF;

  RAISE NOTICE 'All 8 scenarios passed for employee %', v_emp_id;
END $$;

ROLLBACK;
