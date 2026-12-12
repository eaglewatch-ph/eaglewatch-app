-- 20260827191000_awol_offramp_backfill_orphaned_cases.sql
-- Close the AWOL cases that 20260827190000's trigger bug left open.
--
-- SCOPE — this repairs the trigger's own failures ONLY.
-- 179 open cases belong to guards who are no longer in an AWOL status, but they
-- are two different populations and only one of them is a trigger victim:
--
--   A. 66 cases — employees.status DID change to a non-AWOL status after the case
--      opened. awol_auto_offramp fired, its UPDATE hit zero rows under caller RLS,
--      and the case stayed open. These are repaired here.
--
--   B. 113 cases — employees.status NEVER changed after the case opened. The guard
--      was `on_duty` at detection (source-1 no-show / source-2 overdue-leave open a
--      case WITHOUT flipping status) and is still `on_duty`. The trigger never had
--      an event to fire on, so these are not its doing — they are unactioned Review
--      candidates awaiting a human Confirm or Dismiss. 77 of them still have no DTR
--      at all since detection, i.e. they are live AWOL exposure. Closing them from a
--      migration would silently make that exposure disappear and would bypass
--      dismissAwolCandidate's mandatory reason + audit row. Left alone deliberately.
--
-- RECONSTRUCTION
-- employees_status_audit is written by log_employee_status_change, which IS
-- SECURITY DEFINER, so it captured every status change including the ones the
-- off-ramp missed. It covers 2026-04-28 onward; the affected cases span
-- 2026-06-06 .. 2026-08-25, so coverage is complete.
--
-- For each victim we replay what the trigger would have written at the moment it
-- failed — using the FIRST qualifying status change after the case opened, not the
-- guard's current status. Those differ for 8 of the 66 (a guard who returned to
-- duty and later resigned should close as 'returned' on the day they returned, not
-- as 'cleared' today). closed_at is that change's timestamp, so the Resolved tab
-- shows the real timeline instead of 66 cases all closing on deploy day.
-- closing_movement_id reuses the trigger's own 1-hour recency bound and stays NULL
-- when no movement backs the change — honest, same as the live trigger.

DO $$
DECLARE
  v_matched int;
  v_returned int;
  v_cleared int;
BEGIN
  DROP TABLE IF EXISTS _awol_offramp_backfill;
  CREATE TEMP TABLE _awol_offramp_backfill AS
  WITH orphan AS (
    SELECT ac.id AS case_id, ac.employee_id, ac.created_at AS case_created
      FROM public.awol_cases ac
      JOIN public.employees e ON e.id = ac.employee_id
     WHERE ac.closed_at IS NULL
       -- guard is currently OUTSIDE the pipeline. A guard who went AWOL again is
       -- excluded on purpose: their open row is now serving as the current case,
       -- and retro-closing it would leave them with no open case at all.
       AND e.status NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent')
  )
  SELECT DISTINCT ON (o.case_id)
         o.case_id,
         o.employee_id,
         a.changed_at AS closed_at,
         CASE WHEN a.new_status IN ('on_duty','borrowed') THEN 'returned' ELSE 'cleared' END AS outcome
    FROM orphan o
    JOIN public.employees_status_audit a
      ON a.employee_id = o.employee_id
     AND a.changed_at >= o.case_created
     AND a.new_status IS DISTINCT FROM a.old_status
     AND a.new_status NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent')
   ORDER BY o.case_id, a.changed_at ASC;

  SELECT count(*) INTO v_matched FROM _awol_offramp_backfill;

  -- Replay guard: CI resets the DB and replays migrations from zero, where none of
  -- these rows exist. Return quietly rather than asserting against prod-only data.
  IF v_matched = 0 THEN
    RAISE NOTICE 'awol_offramp_backfill: no orphaned cases — not prod, skipping';
    DROP TABLE _awol_offramp_backfill;
    RETURN;
  END IF;

  -- Sanity bound: the known prod population is 66. A number wildly above that means
  -- the selection logic is wrong, not that more cases broke — fail loudly.
  IF v_matched > 200 THEN
    RAISE EXCEPTION 'awol_offramp_backfill: matched % cases, expected ~66 — refusing to run', v_matched;
  END IF;

  UPDATE public.awol_cases ac
     SET closed_at = b.closed_at,
         outcome   = b.outcome,
         closing_movement_id = (
           SELECT m.id FROM public.guard_movement_reports m
            WHERE m.guard_id = b.employee_id
              AND m.created_at <= b.closed_at
              AND m.created_at >= b.closed_at - interval '1 hour'
              AND m.movement_type NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent')
            ORDER BY m.created_at DESC
            LIMIT 1
         )
    FROM _awol_offramp_backfill b
   WHERE ac.id = b.case_id
     AND ac.closed_at IS NULL;   -- idempotent: a re-run closes nothing twice

  GET DIAGNOSTICS v_matched = ROW_COUNT;
  SELECT count(*) FILTER (WHERE outcome='returned'), count(*) FILTER (WHERE outcome='cleared')
    INTO v_returned, v_cleared FROM _awol_offramp_backfill;

  RAISE NOTICE 'awol_offramp_backfill: closed % cases (% returned, % cleared)',
    v_matched, v_returned, v_cleared;

  DROP TABLE _awol_offramp_backfill;
END $$;
