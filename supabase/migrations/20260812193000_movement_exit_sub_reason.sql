-- Exit sub-reason taxonomy (Experience D5).
--
-- WHY: the Experience page's "Lost by exit reason" panel tops out at the five
-- coarse terminal reasons (resigned / dismissed / backout / awol_permanent /
-- deceased). HR wants the layer under that — pay, distance, client conflict… —
-- captured at movement-filing time (and editable later, when the exit
-- interview happens after the filing).
--
-- DESIGN: `guard_movement_reports.exit_sub_reason` is the source of truth
-- (captured on the filing form, editable post-file). The Experience pipeline
-- reads `employee_employment_episodes` only — episodes get their exit facts
-- from the `_episode_lifecycle_on_status_change` trigger, which copies from
-- `employees` and has no movement linkage. So this migration:
--   1. adds the capture column + CHECK on guard_movement_reports;
--   2. adds `exit_sub_reason` + `exit_movement_id` to the episodes table;
--   3. extends the lifecycle trigger to stamp both at episode-close time by
--      looking up the movement that caused the close (covers every writer:
--      submitMovement immediate-apply, deferred admin acknowledge, the
--      bulk-apply RPC, the AWOL-notices escalation — all of which insert the
--      movement row BEFORE the employees.status update fires this trigger);
--   4. adds a small sync trigger so a post-file edit of the movement's
--      sub-reason propagates to the linked episode;
--   5. backfills `exit_movement_id` for already-closed episodes where exactly
--      one candidate movement matches, so post-hoc sub-reason edits on
--      existing exits propagate too.
--
-- The taxonomy list below must stay in lockstep with EXIT_SUB_REASONS in
-- lib/movements/labels.ts (single TS source; this CHECK is the DB twin).

-- 1) Capture column on movements. Type-gated: only the four sub-reasonable
--    terminal types may carry one (deceased deliberately excluded).
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS exit_sub_reason text;

ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_exit_sub_reason_check;
ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_exit_sub_reason_check
  CHECK (
    exit_sub_reason IS NULL OR (
      movement_type IN ('resigned', 'dismissed', 'backout', 'awol_permanent')
      AND exit_sub_reason IN (
        'pay', 'distance', 'family_personal', 'health', 'another_job',
        'abroad', 'schooling', 'post_assignment', 'client_conflict',
        'attendance', 'performance', 'misconduct', 'client_request',
        'requirements', 'other'
      )
    )
  );

-- 2) Analytic copy + movement linkage on episodes. ON DELETE SET NULL: a
--    deleted movement orphans the link, never the episode.
ALTER TABLE public.employee_employment_episodes
  ADD COLUMN IF NOT EXISTS exit_sub_reason text,
  ADD COLUMN IF NOT EXISTS exit_movement_id uuid
    REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL;

ALTER TABLE public.employee_employment_episodes
  DROP CONSTRAINT IF EXISTS employee_employment_episodes_exit_sub_reason_check;
ALTER TABLE public.employee_employment_episodes
  ADD CONSTRAINT employee_employment_episodes_exit_sub_reason_check
  CHECK (
    exit_sub_reason IS NULL OR exit_sub_reason IN (
      'pay', 'distance', 'family_personal', 'health', 'another_job',
      'abroad', 'schooling', 'post_assignment', 'client_conflict',
      'attendance', 'performance', 'misconduct', 'client_request',
      'requirements', 'other'
    )
  );

-- FK + sync-trigger lookup both filter on exit_movement_id; partial index
-- keeps it cheap (most historical rows stay NULL).
CREATE INDEX IF NOT EXISTS idx_episodes_exit_movement_id
  ON public.employee_employment_episodes (exit_movement_id)
  WHERE exit_movement_id IS NOT NULL;

-- 3) Lifecycle trigger — full LIVE definition (fetched via pg_get_functiondef
--    2026-08-12) plus the movement lookup + two stamped columns in the close
--    branch. Everything else is verbatim; do not "tidy" the reopen branch.
--
--    Lookup rules: same guard, movement_type equal to the terminal status
--    being applied, not void (cancelled/withdrawn) and not a parked duplicate
--    (needs_review), filed within the last 60 days (a stale same-type
--    movement from a previous stint must not be mis-attributed to this
--    close), newest first. No review_status='acknowledged' requirement on
--    purpose: at immediate-apply time the row is already final, but the
--    deferred path may order the movement-row update after the employees
--    update — the row EXISTS either way, which is all the lookup needs.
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
  v_exit_move_id uuid;
  v_exit_sub     text;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    SELECT m.id, m.exit_sub_reason
      INTO v_exit_move_id, v_exit_sub
      FROM public.guard_movement_reports m
     WHERE m.guard_id = NEW.id
       AND m.movement_type = NEW.status
       AND m.review_status NOT IN ('cancelled','withdrawn','needs_review')
       AND m.created_at >= now() - interval '60 days'
     ORDER BY m.created_at DESC
     LIMIT 1;

    UPDATE public.employee_employment_episodes
       SET end_date      = GREATEST(COALESCE(NEW.end_date, v_today_pht), start_date),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position,
           exit_movement_id = v_exit_move_id,
           exit_sub_reason  = v_exit_sub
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

    UPDATE public.employees
       SET end_date = NULL
     WHERE id = NEW.id AND end_date IS NOT NULL;
  END IF;

  RETURN NEW;
END;
$function$;

-- 4) Post-file edit propagation: the exit interview happens AFTER the filing,
--    so the sub-reason is routinely added/corrected on an already-applied
--    movement. Keyed on exit_movement_id — precise, and a no-op for episodes
--    this feature never linked. Runs under the editing admin's session; the
--    "episodes: admin write" RLS policy admits it (same context the lifecycle
--    trigger already writes episodes from).
CREATE OR REPLACE FUNCTION public._movement_exit_sub_reason_sync()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  UPDATE public.employee_employment_episodes
     SET exit_sub_reason = NEW.exit_sub_reason
   WHERE exit_movement_id = NEW.id
     AND exit_sub_reason IS DISTINCT FROM NEW.exit_sub_reason;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_movement_exit_sub_reason_sync ON public.guard_movement_reports;
CREATE TRIGGER trg_movement_exit_sub_reason_sync
AFTER UPDATE OF exit_sub_reason ON public.guard_movement_reports
FOR EACH ROW
WHEN (OLD.exit_sub_reason IS DISTINCT FROM NEW.exit_sub_reason)
EXECUTE FUNCTION public._movement_exit_sub_reason_sync();

-- 5) Backfill the movement linkage for already-closed episodes so post-hoc
--    sub-reason edits on existing exits reach the analytics too. Conservative
--    on purpose: stamp only when exactly ONE candidate movement matches the
--    episode (same guard, movement_type = exit_reason, non-void, effective
--    date within ±45 days of the episode end) AND that movement matches only
--    this episode — anything ambiguous stays NULL. Bulk-close placeholder
--    episodes (end_date is the 2026-05-27 stamp, not an event — see
--    public.is_undated_exit) are excluded: matching against a fake date would
--    link the wrong movement. Idempotent (exit_movement_id IS NULL filter);
--    finds 0 rows on a from-zero CI replay and asserts nothing.
WITH candidates AS (
  SELECT ep.id AS episode_id,
         m.id  AS movement_id,
         count(*) OVER (PARTITION BY ep.id) AS n_per_episode,
         count(*) OVER (PARTITION BY m.id)  AS n_per_movement
    FROM public.employee_employment_episodes ep
    JOIN public.guard_movement_reports m
      ON m.guard_id = ep.employee_id
     AND m.movement_type = ep.exit_reason
     AND m.review_status NOT IN ('cancelled','withdrawn','needs_review')
     AND m.effective_date BETWEEN ep.end_date - 45 AND ep.end_date + 45
   WHERE ep.exit_reason IS NOT NULL
     AND ep.end_date IS NOT NULL
     AND ep.exit_movement_id IS NULL
     AND NOT public.is_undated_exit(ep.end_date, ep.source)
)
UPDATE public.employee_employment_episodes ep
   SET exit_movement_id = c.movement_id
  FROM candidates c
 WHERE ep.id = c.episode_id
   AND c.n_per_episode = 1
   AND c.n_per_movement = 1;
