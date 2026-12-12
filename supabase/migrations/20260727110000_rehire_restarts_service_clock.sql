-- 20260727110000_rehire_restarts_service_clock.sql
--
-- Policy (owner decision, 2026-07-27): a rehired guard's service clock
-- restarts on their REHIRE date. Time away must not count toward loyalty
-- milestones.
--
-- WHAT WAS ACTUALLY WRONG
-- _episode_lifecycle_on_status_change's reopen branch stamps the new episode
-- with COALESCE(NEW.start_date, CURRENT_DATE) — employees.start_date. For a
-- genuine rehire the app DOES advance employees.start_date, so this is already
-- correct: 24 of the 25 guards who currently hold more than one dated episode
-- restart cleanly on their rehire date (e.g. stint 1 closes 2026-05-27, stint 2
-- opens 2026-06-22). The policy is therefore already met in the common path,
-- and a blanket switch to CURRENT_DATE would REGRESS it — it would overwrite a
-- deliberately backdated rehire with the date the paperwork happened to be
-- processed.
--
-- The failure is narrower: when the status returns to non-terminal WITHOUT
-- employees.start_date being advanced — a backout reversal, or a reseed briefly
-- flipping a guard's status — the stale start_date still points into the stint
-- that just closed. The new episode then overlaps the old one and the guard
-- keeps accruing service across a gap they were not employed for.
--
-- Observed live: 1 guard (backout 2026-07-02 -> 2026-07-09, reopened
-- 2026-07-21 but stamped 2026-07-02), plus the 4 phantom episodes cleaned up in
-- 20260727090000, which were the same mechanism driven by a reseed.
--
-- THE FIX
-- Keep employees.start_date when it genuinely describes a new stint (i.e. it
-- falls after the last close), and fall back to the reopen date when it does
-- not. GREATEST(..., v_last_end + 1) guarantees the new stint can never begin
-- on or before the previous one ended, even if the previous close was
-- backdated into the future.
--
-- Interval math is unaffected for everyone else: lib/experience/intervals.ts
-- and v_guard_experience_days merge episodes, so the only guards whose totals
-- move are those who were double-counting a gap — which is the point.

CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_last_end     date;
  v_start        date;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    UPDATE public.employee_employment_episodes
       SET end_date      = COALESCE(NEW.end_date, CURRENT_DATE),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    SELECT max(end_date) INTO v_last_end
      FROM public.employee_employment_episodes
     WHERE employee_id = NEW.id
       AND exit_reason IS NOT NULL
       AND end_date IS NOT NULL;

    v_start := COALESCE(NEW.start_date, CURRENT_DATE);

    -- employees.start_date was not advanced for this rehire — it still points
    -- at (or into) the stint that just closed. Restart the clock at the reopen
    -- instead of silently bridging the gap.
    IF v_last_end IS NOT NULL AND v_start <= v_last_end THEN
      v_start := GREATEST(CURRENT_DATE, v_last_end + 1);
    END IF;

    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, v_start, 'movement');
  END IF;

  RETURN NEW;
END;
$fn$;

-- Backfill the one guard already carrying an overlapping open episode. Written
-- as a set-based rule rather than a hardcoded id: any OPEN episode that starts
-- on or before an earlier close for the same guard is restamped to the day
-- after that close, or the day the episode row was actually created (PHT),
-- whichever is later — the same rule the trigger now applies going forward.
WITH prior AS (
  SELECT ep.id,
         (SELECT max(p.end_date)
            FROM public.employee_employment_episodes p
           WHERE p.employee_id = ep.employee_id
             AND p.exit_reason IS NOT NULL
             AND p.end_date IS NOT NULL) AS last_end,
         (ep.created_at AT TIME ZONE 'Asia/Manila')::date AS opened_on
  FROM public.employee_employment_episodes ep
  WHERE ep.exit_reason IS NULL
    AND ep.start_date IS NOT NULL
)
UPDATE public.employee_employment_episodes e
   SET start_date = GREATEST(prior.opened_on, prior.last_end + 1)
  FROM prior
 WHERE e.id = prior.id
   AND prior.last_end IS NOT NULL
   AND e.start_date <= prior.last_end;
