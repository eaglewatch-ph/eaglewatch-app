-- ================================================================
-- "Rule C" for dtr_entries.is_extension.
--
-- Before (20260518010000_dtr_extension_past_end.sql):
--   is_extension = time_out > duty_end_for_shift(...)      -- strict, no grace
--   …with a fallback to hours_rendered > prescribed ONLY when the detachment
--   has no configured window.
--
-- Two defects with that (measured 2026-07-27 on prod, 120-day window — see
-- docs/runbooks/extension-signals.md, D1/D2):
--
--   D1  time_out is the sound-off SUBMISSION timestamp, not the moment the
--       guard left the post. With zero tolerance, filing 90 seconds late
--       reads as an extension. 61% of all flags were under 15 minutes, across
--       105 of 115 detachments — universal phone-lag, not one bad store.
--
--   D2  An End filed the NEXT afternoon leaves time_out ~13h stale while the
--       declared hours are correct. That row is *hours*-plausible but
--       *clock*-absurd, so a plain grace period cannot suppress it.
--
--   …and a third, quieter defect the old fallback caused: when a window WAS
--   configured, the hours arm was never consulted at all, so a guard who
--   declared genuine overtime but happened to file before the window closed
--   was silently NOT flagged. That is 681 real extensions currently missed.
--
-- After (Rule C):
--   is_extension =
--        (hours_rendered > prescribed)                    -- declared overtime
--     OR (time_out > duty_end + 15 min                    -- clock overtime…
--         AND (time_out - time_in) - hours_rendered <= 2h)  -- …if believable
--
-- The hours arm now applies ALWAYS (window configured or not) — IDOF is the
-- authority for hours per CLAUDE.md invariant #3. The clock arm gains a grace
-- period for D1 and a plausibility gate for D2.
--
-- Measured effect on prod (120d, 12,316 present rows with a time_out):
--   flagged today   7,151
--   flagged Rule C  4,258   (−40%)
--     …of which  3,574 stale/noise flags dropped
--                  681 genuine hours-based extensions newly caught
--
-- On the 2026-05-14 "remove grace" migration: that one removed a 0.5h grace
-- from the PRESCRIBED-HOURS rule because early ARRIVAL inflated rendered-vs-
-- prescribed. The 2026-05-18 past-end rewrite already fixed early arrival by
-- anchoring to clock time. This is an EXIT-side grace — a different mechanism
-- that does not re-open what that migration deliberately closed.
--
-- is_undertime is NOT touched.
-- ================================================================


-- ----------------------------------------------------------------
-- 1. The rule itself, in one place.
--
--    Pure function of its arguments so it can be called identically from the
--    trigger (on write) and from the backfill (over history) — there is no
--    second copy of this expression anywhere. The two thresholds below are the
--    ONLY place those literals may appear; lib/dtr/extension-rule.test.ts
--    fails if they drift or if a caller inlines the rule instead.
-- ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dtr_is_extension(
  p_hours_rendered numeric,
  p_prescribed     numeric,
  p_time_in        timestamptz,
  p_time_out       timestamptz,
  p_duty_end       timestamptz
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    -- Arm 1 — declared overtime. Authoritative (IDOF), so it counts whether or
    -- not the detachment has a configured duty window. NULL on either side
    -- (no IDOF row, or an End with no declared hours) means "unknown", not
    -- "extension".
    COALESCE(p_hours_rendered > p_prescribed, false)

    OR

    -- Arm 2 — clock overtime, but only when the clock is believable.
    COALESCE(
      p_time_out > p_duty_end + INTERVAL '15 minutes'
      AND (
        -- Plausibility gate (D2): if the elapsed span exceeds the hours the
        -- guard actually declared by more than this, the timestamp is a late
        -- filing, not time on post — so the clock says nothing about overtime.
        -- When the span cannot be measured (no Start row, or no declared
        -- hours) we cannot disprove the clock, so we let it stand rather than
        -- silently dropping a flag.
        p_time_in IS NULL
        OR p_hours_rendered IS NULL
        OR (p_time_out - p_time_in) - (p_hours_rendered * INTERVAL '1 hour')
             <= INTERVAL '2 hours'
      ),
      false
    );
$$;

COMMENT ON FUNCTION public.dtr_is_extension(numeric, numeric, timestamptz, timestamptz, timestamptz)
  IS 'Rule C: canonical is_extension. (hours_rendered > prescribed) OR (clock past duty_end + grace, when the clock is plausible). See docs/runbooks/extension-signals.md.';


-- ----------------------------------------------------------------
-- 2. Row-level convenience wrapper — resolves a dtr_entries row's own
--    prescribed hours + duty end, and applies the same not-a-worked-cell
--    guards the old backfill used (non-present / no time_out / no detachment
--    can never be an extension).
-- ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dtr_row_is_extension(d public.dtr_entries)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN d.status <> 'present'   THEN false
    WHEN d.time_out IS NULL      THEN false
    WHEN d.detachment_id IS NULL THEN false
    ELSE public.dtr_is_extension(
      d.hours_rendered,
      public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift),
      d.time_in,
      d.time_out,
      public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift)
    )
  END;
$$;


-- ----------------------------------------------------------------
-- 3. Rewrite apply_soundoff_to_dtr to use the shared rule.
--
--    Only the two is_extension expressions in the 'end' branch change. Every
--    other line is carried over verbatim from 20260702160000 +
--    20260702170000 + 20260702190000 (the soft-delete guard).
--
--    NOTE the asymmetry between the two calls, which fixes a real bug:
--    the old code set `is_extension = EXCLUDED.is_extension` on conflict, so
--    the flag was computed from the VALUES list — which has no access to the
--    existing row's time_in. The plausibility gate NEEDS time_in, so the
--    DO UPDATE branch now recomputes against public.dtr_entries.time_in,
--    exactly like hours_worked already did. The VALUES branch (a brand-new
--    cell, no Start yet) passes NULL and the gate abstains, as designed.
-- ----------------------------------------------------------------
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
      WHERE public.dtr_entries.status NOT IN ('leave', 'holiday', 'absent')
        AND public.dtr_entries.manually_edited_at IS NULL;
    END IF;
  END IF;
END;
$function$;


-- ----------------------------------------------------------------
-- 4. Backfill history + a single deduped recompute_dtr_flags pass.
--
--    trg_dtr_recompute_flags fires per-row on an is_extension UPDATE, which
--    would call recompute_dtr_flags once per changed row (thousands of
--    redundant recomputes of the same (detachment, work_date) group). Disable
--    it for the backfill, collect the DISTINCT pairs that actually changed,
--    and recompute each exactly once.
--
--    Manually-edited cells are SKIPPED. Per 20260702170000 an admin-corrected
--    cell is frozen against re-derivation in both directions; a rule change is
--    not a licence to overwrite one. (9 such rows on prod, none flagged.)
--    Confirmations are deliberately preserved — unlike the trigger, this
--    backfill does not null confirmed_by / confirmed_at, because changing a
--    display flag is not a reason to invalidate a supervisor's sign-off.
-- ----------------------------------------------------------------
DO $$
DECLARE
  r       record;
  v_pairs bigint := 0;
BEGIN
  ALTER TABLE public.dtr_entries DISABLE TRIGGER trg_dtr_recompute_flags;

  CREATE TEMP TABLE _ext_rule_c_changed ON COMMIT DROP AS
  WITH upd AS (
    UPDATE public.dtr_entries d
       SET is_extension = public.dtr_row_is_extension(d)
     WHERE d.manually_edited_at IS NULL
       AND d.is_extension IS DISTINCT FROM public.dtr_row_is_extension(d)
    RETURNING d.detachment_id, d.work_date
  )
  SELECT DISTINCT detachment_id, work_date
    FROM upd
   WHERE detachment_id IS NOT NULL;

  ALTER TABLE public.dtr_entries ENABLE TRIGGER trg_dtr_recompute_flags;

  FOR r IN SELECT detachment_id, work_date FROM _ext_rule_c_changed LOOP
    PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date);
    v_pairs := v_pairs + 1;
  END LOOP;

  RAISE NOTICE 'Rule C backfill: recomputed flags for % (detachment, work_date) pairs', v_pairs;
END $$;
