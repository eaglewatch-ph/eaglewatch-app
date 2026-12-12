-- 20260728000000_clear_stale_exit_date_on_active.sql
--
-- An employee who is NOT in a terminal status has not exited, so
-- `employees.end_date` must be NULL for them. Two paths were leaving a stale
-- exit date behind on rehires:
--
--   1. `_episode_lifecycle_on_status_change()` — the rehire branch
--      (terminal -> non-terminal) opens a fresh episode but never cleared
--      `employees.end_date`, so the PREVIOUS stint's exit date stayed on the
--      row while `start_date` moved forward to the new hire date.
--   2. The roster reseed's `end_date = COALESCE(_reseed_exit_date(...), e.end_date)`
--      — `_reseed_exit_date` correctly returns NULL for a non-terminal status,
--      and the COALESCE then fell back to the stale value, re-preserving it on
--      every round. Fixed separately in 20260728000100.
--
-- Invisible until PR #744 recovered 4,324 exit dates from the shifted export:
-- before that these rows mostly had `end_date IS NULL` and nothing looked wrong.
-- Afterwards 22 active employees carried an exit date, 16 of them EARLIER than
-- their own start date, which renders as an impossible row in two places users
-- actually read — the Employees masterlist "End Date" column and the profile's
-- Employment History card (e.g. guard [code removed] [name removed]: hired 2026-07-17,
-- "ended" 2024-10-04, status On Duty).
--
-- The episodes were correct throughout; only the denormalised scalar was wrong.

-- ---------------------------------------------------------------------------
-- 1. Archive every row we are about to touch.
--
-- 5 of the 22 have their exit date ONLY on the employees row (single open
-- episode, no closed episode to hold it) — step 3 would otherwise destroy it
-- with no way back. Keep the pre-change values so any of this is reversible.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public._backup_stale_end_date_20260728 (
  employee_id   uuid PRIMARY KEY,
  guard_code    text,
  full_name     text,
  employee_type text,
  status        text,
  start_date    date,
  end_date      date,
  backed_up_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public._backup_stale_end_date_20260728 ENABLE ROW LEVEL SECURITY;

-- Backup table: no policies, so only service_role (which bypasses RLS) reads it.
-- New public tables get no implicit PostgREST grants after 2026-10-30, so be explicit.
GRANT ALL ON public._backup_stale_end_date_20260728 TO service_role;

INSERT INTO public._backup_stale_end_date_20260728
  (employee_id, guard_code, full_name, employee_type, status, start_date, end_date)
SELECT e.id, e.guard_code, e.full_name, e.employee_type, e.status, e.start_date, e.end_date
FROM public.employees e
WHERE e.end_date IS NOT NULL
  AND e.status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased'])
  AND EXISTS (SELECT 1 FROM public.employee_employment_episodes ep
              WHERE ep.employee_id = e.id AND ep.exit_reason IS NULL)
ON CONFLICT (employee_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Push the date DOWN into the episode that should have carried it.
--
-- 8 of the 22 have a closed episode (exit_reason set) whose `end_date` is NULL
-- — one of the 863 legacy_array rows the 2026-05-27 import left undated. For
-- those the employees scalar IS the missing episode date, so move it rather
-- than drop it. Only fills NULLs; never overwrites a real episode date.
-- ---------------------------------------------------------------------------
WITH target AS (
  SELECT DISTINCT ON (ep.employee_id) ep.id AS episode_id, e.end_date
  FROM public.employees e
  JOIN public.employee_employment_episodes ep ON ep.employee_id = e.id
  WHERE e.end_date IS NOT NULL
    AND e.status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased'])
    AND EXISTS (SELECT 1 FROM public.employee_employment_episodes o
                WHERE o.employee_id = e.id AND o.exit_reason IS NULL)
    AND ep.exit_reason IS NOT NULL
    AND ep.end_date IS NULL
    AND (ep.start_date IS NULL OR ep.start_date <= e.end_date)
  ORDER BY ep.employee_id, ep.start_date DESC NULLS LAST
)
UPDATE public.employee_employment_episodes ep
   SET end_date = t.end_date,
       notes    = concat_ws(' | ', ep.notes,
                            'end_date recovered from employees.end_date by 20260728000000')
  FROM target t
 WHERE ep.id = t.episode_id;

-- ---------------------------------------------------------------------------
-- 3. Clear the scalar on everyone who is mid-employment.
--
-- Scoped to rows with an OPEN episode: that is positive evidence the person is
-- currently employed. Employees with no episodes at all (189 supervisors, who
-- predate the episodes table) are deliberately left alone — for them a set
-- end_date may be a legitimately recorded contract end, not reseed residue.
-- ---------------------------------------------------------------------------
UPDATE public.employees e
   SET end_date = NULL
 WHERE e.end_date IS NOT NULL
   AND e.status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased'])
   AND EXISTS (SELECT 1 FROM public.employee_employment_episodes ep
               WHERE ep.employee_id = e.id AND ep.exit_reason IS NULL);

-- ---------------------------------------------------------------------------
-- 4. Stop it recurring on the next rehire.
--
-- Body is 20260727230000's verbatim, with ONE addition marked below. Read from
-- the LIVE `pg_get_functiondef`, not from a migration file — a from-scratch
-- rewrite of this exact function silently dropped three behaviours in
-- 20260727110000 and had to be restored in 20260727230000. Do not retype it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_last_end     date;
  v_start        date;
  v_today_pht    date    := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    UPDATE public.employee_employment_episodes
       SET end_date      = COALESCE(NEW.end_date, v_today_pht),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;

    UPDATE public.employees
       SET detachment_id = NULL
     WHERE id = NEW.id AND detachment_id IS NOT NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    SELECT max(end_date) INTO v_last_end
      FROM public.employee_employment_episodes
     WHERE employee_id = NEW.id
       AND exit_reason IS NOT NULL
       AND end_date IS NOT NULL;

    v_start := COALESCE(NEW.start_date, v_today_pht);

    IF v_last_end IS NOT NULL AND v_start <= v_last_end THEN
      v_start := GREATEST(v_today_pht, v_last_end + 1);
    END IF;

    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, v_start, 'movement');

    -- ADDED 20260728000000: the previous stint's exit date is now held by the
    -- episode closed above; leaving it on the employees row makes the rehired
    -- guard read as "started <new date>, ended <old date>". This is an AFTER
    -- trigger, so assigning NEW.end_date would not persist — UPDATE the row,
    -- exactly as the detachment_id clear above does. Safe from recursion: the
    -- trigger is AFTER UPDATE OF status, and this touches only end_date.
    UPDATE public.employees
       SET end_date = NULL
     WHERE id = NEW.id AND end_date IS NOT NULL;
  END IF;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 5. Assert the invariant now holds.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_left int;
  v_backwards int;
BEGIN
  SELECT count(*) INTO v_left
  FROM public.employees e
  WHERE e.end_date IS NOT NULL
    AND e.status <> ALL (ARRAY['dismissed','backout','resigned','awol_permanent','deceased'])
    AND EXISTS (SELECT 1 FROM public.employee_employment_episodes ep
                WHERE ep.employee_id = e.id AND ep.exit_reason IS NULL);
  IF v_left <> 0 THEN
    RAISE EXCEPTION 'employees still carrying an exit date while mid-employment: %', v_left;
  END IF;

  -- The remaining `end_date < start_date` rows are genuine data-entry quirks on
  -- ALREADY-terminal people (back-outs recorded a day or three before their own
  -- start date) plus one duplicate legacy record. They are not this bug and are
  -- deliberately left untouched — asserted so the count cannot grow unnoticed.
  SELECT count(*) INTO v_backwards
  FROM public.employees
  WHERE end_date IS NOT NULL AND start_date IS NOT NULL AND end_date < start_date;
  IF v_backwards > 11 THEN
    RAISE EXCEPTION 'unexpected backwards employment dates: % (expected <= 11 terminal-status legacy rows)', v_backwards;
  END IF;
END $$;
