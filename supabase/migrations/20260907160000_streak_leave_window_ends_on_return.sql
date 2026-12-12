-- Duty-streak leave windows must CLOSE when the guard comes back.
--
-- THE BUG (found 2026-09-07 while auditing the dead dtr_entries statuses)
-- Both halves of the rest-day rule -- the `typed` CTE inside
-- v_dtr_consecutive_streaks and arm 2 of duty_streak_is_bounded() -- tested a
-- leave movement with:
--     p_day >= m.effective_date
--     AND (m.expected_return IS NULL OR p_day < m.expected_return)
-- The second line is VACUOUSLY TRUE FOREVER when expected_return IS NULL, so an
-- open-ended acknowledged leave swallowed every later duty day the guard ever
-- filed. Measured on prod before this migration: 70 acknowledged leave movements
-- are open-ended, 71 `present` DTR rows across 21 guards were being dropped from
-- the matview outright, and 6 of those guards are back on `employees.status =
-- 'on_duty'` filing daily -- their duty streaks were invisible to the SA
-- non-compliance dashboards AND to the guard-fatigue sweep, which reads the same
-- matview through v_dtr_duty_streak_current. Worst case: 17 consecutive duty days
-- since 2026-08-17, never once flagged.
--
-- WHY IT LOOKS LIKE DATA AND IS NOT
-- 4 of those 6 guards have no return-to-duty movement at all -- they simply
-- resumed filing. Nothing in the app reconciles "guard filed a duty day" against
-- "guard is still marked on leave", so waiting for the movement to be closed by
-- hand is waiting forever. The DTR row IS the return.
--
-- THE FIX
-- A leave movement now defines a HALF-OPEN window
--     [effective_date, window_end)
--     window_end = LEAST(expected_return, first `present` DTR row on/after
--                        effective_date)
-- LEAST() ignores NULLs, so the window still runs forever only when BOTH are
-- unknown: no expected return AND not one duty day filed since. That is the only
-- case where "still on leave" is actually what the data says.
--
-- Because window_end is at most the first `present` row, NO `present` row can
-- ever fall inside a window again. The exclusion in `typed` is therefore narrowed
-- to `day_off` rows only, which is all it was ever meant to suppress (a guard on
-- leave must not accrue "2 consecutive day-off" deviations). Arm C6 of
-- scripts/test_streak_bounds_agreement.sql is the tripwire that keeps it true.
--
-- ALSO FIXED: the leave-type list.
-- Both sites hard-coded 5 of the movement types. The
-- guard_movement_reports_movement_type_check constraint defines EIGHT leave
-- types; `on_201_completion_leave`, `on_educational_leave` and
-- `on_paternity_leave` were silently not rest. They have 0 acknowledged rows on
-- prod today, so this changes no current number -- it stops the next paternity
-- leave from reading as a 7th-day violation.
--
-- The two sites are kept textually parallel on purpose: the matview is the
-- set-based fast path, the functions are the single-row reference implementation,
-- and scripts/test_streak_bounds_agreement.sql fails the moment they diverge.


-- ---------------------------------------------------------------------------
-- Reference implementation (single row). Rewritten first so the agreement test
-- has something to compare the new matview against.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.duty_streak_is_bounded(p_guard_id uuid, p_day_before date)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM dtr_entries r
    WHERE r.guard_id  = p_guard_id
      AND r.work_date = p_day_before
      AND r.status IN ('day_off', 'leave', 'holiday')
  )
  OR EXISTS (
    SELECT 1
    FROM guard_movement_reports m
    LEFT JOIN LATERAL (
      -- the guard's own return to duty: the first duty day filed on or after the
      -- leave started. NULL when they have not filed one.
      SELECT min(r.work_date) AS first_present
        FROM dtr_entries r
       WHERE r.guard_id  = m.guard_id
         AND r.status    = 'present'
         AND r.work_date >= m.effective_date
    ) fp ON true
    WHERE m.guard_id = p_guard_id
      AND m.movement_type IN (
        'on_201_completion_leave','on_educational_leave','on_emergency_leave',
        'on_maternity_leave','on_paternity_leave','on_sick_leave',
        'on_training_leave','on_vacation_leave'
      )
      AND m.review_status = 'acknowledged'
      AND p_day_before >= m.effective_date
      -- window_end = LEAST(expected_return, first_present); NULL only when both
      -- are NULL, i.e. the leave genuinely has no end in the data yet.
      AND (LEAST(m.expected_return, fp.first_present) IS NULL
           OR p_day_before < LEAST(m.expected_return, fp.first_present))
  );
$function$;

-- CREATE OR REPLACE preserves the ACL an existing function already carries (prod
-- verified 2026-09-07: {postgres=X, service_role=X}), but a from-zero replay --
-- CI's `supabase db reset`, and migration-replay.yml -- runs this as a plain
-- CREATE, which re-applies public.pg_default_acl and hands EXECUTE to anon AND
-- authenticated. Restate the lockdown 20260907100000 put in place so the two
-- paths land on the same grants. The app never calls this directly: it reads the
-- precomputed columns through get_consecutive_streaks() / get_current_duty_streaks().
REVOKE EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date) TO service_role;

-- duty_streak_start_evidence() is unchanged: it delegates the 'rested' decision
-- to duty_streak_is_bounded() above and only adds the filing_gap/unknown split.


-- ---------------------------------------------------------------------------
-- Set-based implementation. v_dtr_duty_streak_current reads the matview, so it
-- has to be dropped and recreated around it (20260905130000 house pattern).
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS public.v_dtr_duty_streak_current;
DROP MATERIALIZED VIEW IF EXISTS public.v_dtr_consecutive_streaks;

CREATE MATERIALIZED VIEW public.v_dtr_consecutive_streaks AS
WITH leave_windows AS (
  -- One acknowledged leave movement -> one half-open window [effective_date, window_end).
  -- Referenced twice below, so PostgreSQL materialises it once (multiply-
  -- referenced CTEs are not inlined) and the LATERAL runs per movement, not per
  -- DTR row. Index: dtr_entries_guard_id_work_date_key.
  SELECT m.guard_id,
         m.effective_date,
         LEAST(m.expected_return, fp.first_present) AS window_end
    FROM guard_movement_reports m
    LEFT JOIN LATERAL (
      SELECT min(r.work_date) AS first_present
        FROM dtr_entries r
       WHERE r.guard_id  = m.guard_id
         AND r.status    = 'present'::text
         AND r.work_date >= m.effective_date
    ) fp ON true
   WHERE m.movement_type = ANY (ARRAY[
           'on_201_completion_leave'::text, 'on_educational_leave'::text,
           'on_emergency_leave'::text, 'on_maternity_leave'::text,
           'on_paternity_leave'::text, 'on_sick_leave'::text,
           'on_training_leave'::text, 'on_vacation_leave'::text])
     AND m.review_status = 'acknowledged'::text
), typed AS (
  SELECT d.guard_id,
         d.detachment_id,
         d.work_date,
         d.status,
         d.shift,
         d.work_date - (row_number() OVER (PARTITION BY d.guard_id, d.status ORDER BY d.work_date) - 1)::double precision * '1 day'::interval AS island_key
    FROM dtr_entries d
   WHERE d.status = ANY (ARRAY['present'::text, 'day_off'::text])
     -- day_off ONLY. A duty day inside a leave window is a contradiction the new
     -- window definition cannot produce, and dropping one is what hid 71 duty
     -- days for 21 guards before this migration.
     AND (d.status <> 'day_off'::text
          OR NOT EXISTS (
               SELECT 1
                 FROM leave_windows w
                WHERE w.guard_id  = d.guard_id
                  AND d.work_date >= w.effective_date
                  AND (w.window_end IS NULL OR d.work_date < w.window_end)))
), streaks AS (
  SELECT t.guard_id,
         t.detachment_id,
         t.work_date,
         t.status,
         t.shift,
         row_number() OVER (PARTITION BY t.guard_id, t.status, t.island_key ORDER BY t.work_date) AS streak_len
    FROM typed t
), base AS (
  SELECT guard_id,
         detachment_id,
         work_date,
         CASE WHEN status = 'present'::text THEN streak_len ELSE NULL::bigint END AS duty_streak_days,
         CASE WHEN status = 'day_off'::text THEN streak_len ELSE NULL::bigint END AS off_streak_days,
         shift,
         -- the day immediately before this duty streak started
         CASE WHEN status = 'present'::text THEN work_date - streak_len::int ELSE NULL::date END AS prev_date
    FROM streaks
), prev_keys AS (
  SELECT DISTINCT guard_id, prev_date FROM base WHERE prev_date IS NOT NULL
), bounded AS (
  -- arm 1: the guard has a filed rest row on prev_date
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN dtr_entries r
      ON r.guard_id = p.guard_id
     AND r.work_date = p.prev_date
     AND r.status IN ('day_off', 'leave', 'holiday')
  UNION  -- not UNION ALL: overlapping leaves must not duplicate a key
  -- arm 2: an acknowledged leave window covers prev_date
  SELECT p.guard_id, p.prev_date
    FROM prev_keys p
    JOIN leave_windows w
      ON w.guard_id = p.guard_id
     AND p.prev_date >= w.effective_date
     AND (w.window_end IS NULL OR p.prev_date < w.window_end)
)
SELECT b.guard_id,
       b.detachment_id,
       b.work_date,
       b.duty_streak_days,
       b.off_streak_days,
       b.shift,
       -- NULL for day_off rows, matching the `duty_streak_days IS NULL` guard the
       -- per-row callers used.
       CASE WHEN b.prev_date IS NULL THEN NULL ELSE (bd.guard_id IS NOT NULL) END AS streak_bounded,
       CASE WHEN b.prev_date IS NULL THEN NULL
            WHEN bd.guard_id IS NOT NULL THEN 'rested'
            WHEN det.dtr_filing_start_date IS NOT NULL
             AND b.prev_date >= det.dtr_filing_start_date THEN 'filing_gap'
            ELSE 'unknown'
       END AS streak_start_evidence
  FROM base b
  LEFT JOIN bounded bd ON bd.guard_id = b.guard_id AND bd.prev_date = b.prev_date
  LEFT JOIN detachments det ON det.id = b.detachment_id;

-- Indexes restated from the dropped matview. The UNIQUE one must exist before
-- refresh_consecutive_streaks() can REFRESH ... CONCURRENTLY.
CREATE UNIQUE INDEX v_dtr_consecutive_streaks_pk
  ON public.v_dtr_consecutive_streaks USING btree (guard_id, work_date);
CREATE INDEX v_dtr_consecutive_streaks_det_date
  ON public.v_dtr_consecutive_streaks USING btree (detachment_id, work_date);
CREATE INDEX v_dtr_consecutive_streaks_duty
  ON public.v_dtr_consecutive_streaks USING btree (duty_streak_days) WHERE (duty_streak_days IS NOT NULL);
CREATE INDEX v_dtr_consecutive_streaks_off
  ON public.v_dtr_consecutive_streaks USING btree (off_streak_days) WHERE (off_streak_days IS NOT NULL);

-- CREATE re-applies public.pg_default_acl, which grants anon + authenticated
-- arwdDxtm on every new relation in `public`. That would silently undo
-- 20260604153000 / 20260818090000, so revoke explicitly. Matviews cannot take
-- security_invoker; the app reads them only via the SECURITY DEFINER RPCs.
REVOKE ALL ON public.v_dtr_consecutive_streaks FROM anon, authenticated;
GRANT SELECT ON public.v_dtr_consecutive_streaks TO service_role;

-- Restated byte-for-byte from 20260905130000 apart from being a CREATE again.
CREATE VIEW public.v_dtr_duty_streak_current
  WITH (security_invoker = true) AS
WITH latest AS (
  SELECT DISTINCT ON (s.guard_id)
         s.guard_id,
         s.detachment_id,
         s.work_date,
         s.duty_streak_days,
         s.off_streak_days,
         s.shift,
         s.streak_bounded,
         s.streak_start_evidence
    FROM v_dtr_consecutive_streaks s
   ORDER BY s.guard_id, s.work_date DESC
)
SELECT guard_id,
       detachment_id,
       work_date AS latest_work_date,
       duty_streak_days AS current_duty_streak,
       shift,
       streak_bounded,
       streak_start_evidence
  FROM latest
 WHERE duty_streak_days IS NOT NULL;

REVOKE ALL ON public.v_dtr_duty_streak_current FROM anon, authenticated;
GRANT SELECT ON public.v_dtr_duty_streak_current TO service_role;

-- The matview was just rebuilt from scratch, so the change-signature cache in
-- refresh_consecutive_streaks() would otherwise let the NEXT refresh no-op
-- against a signature recorded for the OLD definition.
DELETE FROM public.app_settings
 WHERE key = 'matview_refresh.v_dtr_consecutive_streaks';
