-- Retire the `holiday` DTR status.
--
-- WHY
-- `dtr_entries.status = 'holiday'` was inert end to end: no writer anywhere in
-- the app or the DB, 0 rows on prod out of 22,635, and the `holidays` master
-- table empty. That alone would be reason enough to leave it alone. The reason
-- to REMOVE it is that the value is self-contradictory, and the contradiction
-- is structural rather than accidental:
--
--   * duty_streak_is_bounded() / v_dtr_consecutive_streaks count it as REST,
--     so a holiday row would bound a consecutive-duty streak.
--   * NON_WORKING_DTR_STATUSES (lib/dtr/hours.ts) deliberately EXCLUDES it, so
--     the same row's hours are BILLED — "the guard worked the holiday".
--
-- One row cannot both be rest and be billable duty. The column answers "what
-- did this guard do that day?" (present / absent / day_off / leave); holiday
-- answers "what kind of DATE was it?", which is a property of the date and the
-- client's locality, not of the guard-day. Forcing the second question into
-- the first destroys the fact premium pay depends on — whether the guard
-- actually worked. Owner's ruling, 2026-09-07: "there are no holidays for
-- guards, they still work."
--
-- Every live holiday consumer already models it correctly, keyed by DATE off
-- the `holidays` master table, and NONE of them reads this status:
--   lib/payroll/pht-working-days.ts   (working-day snapping for DMC/release)
--   lib/dar/list-dar-rows.ts          -> authorizedGdsForDate(..., isHoliday)
--   fill-rate-queries.ts, ci_stats(), uir_stats(), DetachmentHealthCard,
--   soundoff-page-data.ts
-- `holidays` and `idof_entries.holiday_count` are therefore left UNTOUCHED —
-- they are the right home, merely unpopulated. This migration removes the one
-- representation that never got a writer.
--
-- WHY THE CHECK ALONE IS NOT ENOUGH
-- Dropping it from the CHECK closes the hole (dar_status_codes.dtr_status is
-- CHECK-constrained against the same vocabulary, so a future DAR code could
-- otherwise have mapped a worked holiday straight onto a rest day -- the exact
-- shape of the bug #1066 closed for AWOL/SUSP/UI/RTB). But leaving 'holiday'
-- in the streak rest arms would leave a value the column can no longer hold
-- sitting in the rule that defines rest, which is precisely what a later
-- reader "helpfully restores". Both go, together.
--
-- SAFETY
-- Zero rows carry the status, so every object below is rewritten to be
-- content-identical. The matview is rebuilt from the 20260907160000 text with
-- exactly ONE line changed; the pre-flight refuses to run if any holiday row
-- has appeared since. Replay-safe by construction: the assertions are "must be
-- zero", which a from-zero CI replay satisfies trivially.

-- ---------------------------------------------------------------------------
-- 1. Pre-flight. Both counts are 0 on prod (verified 2026-09-07) and 0 on a
--    from-zero replay, so this is an assertion, not a prod-keyed repair.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_rows  bigint;
  v_codes bigint;
BEGIN
  SELECT count(*) INTO v_rows  FROM public.dtr_entries      WHERE status = 'holiday';
  SELECT count(*) INTO v_codes FROM public.dar_status_codes WHERE dtr_status = 'holiday';
  IF v_rows <> 0 OR v_codes <> 0 THEN
    RAISE EXCEPTION 'retire_dtr_holiday_status: % dtr_entries and % dar_status_codes still use holiday -- migrate them before retiring the status', v_rows, v_codes;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The vocabulary. dar_status_codes.dtr_status is the one that could have
--    produced a holiday row (a new code mapping onto it); dtr_entries is the
--    column itself.
-- ---------------------------------------------------------------------------
ALTER TABLE public.dar_status_codes DROP CONSTRAINT dar_status_codes_dtr_status_check;
ALTER TABLE public.dar_status_codes ADD  CONSTRAINT dar_status_codes_dtr_status_check
  CHECK (dtr_status IN ('present','absent','day_off','leave'));

ALTER TABLE public.dtr_entries DROP CONSTRAINT dtr_entries_status_check;
ALTER TABLE public.dtr_entries ADD  CONSTRAINT dtr_entries_status_check
  CHECK (status IN ('present','absent','day_off','leave'));

-- ---------------------------------------------------------------------------
-- 3. The rest rule, row-at-a-time arm. Restated from 20260907160000 with the
--    single 'holiday' token removed from the filed-rest list -- see the PR for
--    the mechanical one-line diff.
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
      AND r.status IN ('day_off', 'leave')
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


-- CREATE OR REPLACE preserves the ACL prod carries ({postgres=X,service_role=X},
-- verified 2026-09-07), but a from-zero replay runs it as a plain CREATE and
-- re-applies pg_default_acl. Restate the lockdown so both paths land the same.
REVOKE EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date) TO service_role;

-- ---------------------------------------------------------------------------
-- 4. The two sound-off rederive guards. `holiday` sat in their "never rebuild
--    this cell" lists; with the status impossible the entry is dead text, and
--    dead text in a protect-list is how a reader concludes the value is live.
--    apply_soundoff_to_dtr is restated verbatim from 20260727180000 (its body
--    md5s identical to prod). rederive_dtr_cell is restated from the LIVE
--    pg_get_functiondef instead: prod carries a body that matches NO migration
--    file (1029 chars vs 1162/1195/1493 in the three that define it), so the
--    repo text would have silently reverted whatever drifted it. Transcription
--    verified by md5 against prod, 8b710e4cf66d9143134ee0818f733fee.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(
  p_guard_id       uuid,
  p_store_id       uuid,
  p_detachment_id  uuid,
  p_shift          text,
  p_type           text,
  p_submitted_at   timestamptz,
  p_hours_rendered numeric
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_work_date  date;
  v_prescribed numeric;
  v_end_ts     timestamptz;
BEGIN
  IF p_type = 'start' THEN
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;
    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      status        = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN 'present' ELSE public.dtr_entries.status END,
      hours_worked  = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN NULL ELSE public.dtr_entries.hours_worked END,
      hours_rendered = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN NULL ELSE public.dtr_entries.hours_rendered END,
      source        = 'soundoff',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF p_type = 'end' THEN
    v_work_date  := public.soundoff_work_date(p_guard_id, 'end', p_submitted_at);
    v_prescribed := public.prescribed_hours_for_shift(p_detachment_id, v_work_date, p_shift);
    v_end_ts     := public.duty_end_for_shift(p_detachment_id, v_work_date, p_shift);

    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift,
       NULL, p_hours_rendered,
       -- New cell: no existing time_in to measure a span against.
       public.dtr_is_extension(p_hours_rendered, v_prescribed, NULL, p_submitted_at, v_end_ts),
       CASE
         WHEN p_hours_rendered IS NOT NULL AND v_prescribed IS NOT NULL AND p_hours_rendered < v_prescribed THEN true
         ELSE false
       END,
       'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = EXCLUDED.time_out,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      status        = CASE WHEN public.dtr_entries.status = 'day_off'
                             AND public.dtr_entries.manually_edited_at IS NULL
                           THEN 'present' ELSE public.dtr_entries.status END,
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(EXTRACT(EPOCH FROM (EXCLUDED.time_out - public.dtr_entries.time_in)) / 3600.0, 2)
        ELSE NULL END,
      hours_rendered = EXCLUDED.hours_rendered,
      -- Existing cell: measure the span against the Start we already have.
      is_extension   = public.dtr_is_extension(
                         EXCLUDED.hours_rendered, v_prescribed,
                         public.dtr_entries.time_in, EXCLUDED.time_out, v_end_ts),
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'soundoff',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();

  ELSIF p_type = 'day_off' THEN
    v_work_date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;

    IF NOT EXISTS (
      SELECT 1 FROM public.guard_soundoffs g
       WHERE g.guard_id = p_guard_id
         AND g.type IN ('start', 'end')
         AND g.deleted_at IS NULL
         AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = v_work_date
    ) THEN
      INSERT INTO public.dtr_entries
        (guard_id, store_id, detachment_id, work_date, status, hours_worked, source)
      VALUES
        (p_guard_id, p_store_id, p_detachment_id, v_work_date, 'day_off', 0, 'soundoff')
      ON CONFLICT (guard_id, work_date) DO UPDATE SET
        status         = 'day_off',
        detachment_id  = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
        time_in        = NULL,
        time_out       = NULL,
        hours_worked   = 0,
        hours_rendered = NULL,
        is_extension   = false,
        is_undertime   = false,
        source         = 'soundoff',
        confirmed_by   = NULL,
        confirmed_at   = NULL,
        updated_at     = now()
      WHERE public.dtr_entries.status NOT IN ('leave', 'absent')
        AND public.dtr_entries.manually_edited_at IS NULL;
    END IF;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_manual timestamptz;
  v_status text;
  r RECORD;
BEGIN
  IF p_work_date IS NULL THEN RETURN; END IF;

  SELECT manually_edited_at, status INTO v_manual, v_status
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL OR v_status IN ('leave', 'absent') THEN RETURN; END IF;

  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
     AND source = 'soundoff' AND manually_edited_at IS NULL;

  FOR r IN
    SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type,
           g.submitted_at, g.hours_rendered
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND g.deleted_at IS NULL
       AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
     ORDER BY g.submitted_at ASC
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type,
      r.submitted_at, r.hours_rendered);
  END LOOP;
END;
$function$;


REVOKE EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid, uuid, uuid, text, text, timestamptz, numeric) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_soundoff_to_dtr(uuid, uuid, uuid, text, text, timestamptz, numeric) TO service_role;
REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) TO service_role;

-- ---------------------------------------------------------------------------
-- 5. The rest rule, set-based arm. v_dtr_duty_streak_current reads the matview,
--    so it is dropped and recreated around it (20260905130000 house pattern).
--    This whole block is 20260907160000 lines 115-267 with exactly ONE line
--    changed -- the `bounded` CTE's filed-rest list. Nothing else moves: same
--    CTEs, same indexes, same grants, same app_settings cache reset.
--    CREATE MATERIALIZED VIEW ... AS SELECT populates immediately, so no
--    separate REFRESH is needed. At 0 holiday rows the contents are identical.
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
     AND r.status IN ('day_off', 'leave')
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
