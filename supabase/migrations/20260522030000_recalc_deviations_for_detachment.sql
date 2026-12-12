-- ================================================================
-- recalc_deviations_for_detachment(detachment, from_date, to_date)
--
-- Admin-only backfill function. After an IDOF or detachment duty-time
-- correction, existing deviation rows still carry the snapshot prescribed
-- / extension / shortage values from when the sound-off first fired the
-- trigger. This function refreshes those snapshots against the *current*
-- IDOF (via public.prescribed_hours_for_shift) without touching the
-- underlying sound-off rows.
--
-- What it does (all inside one transaction):
--   1. dtr_entries.is_extension / is_undertime — recomputed strict
--      (> / <) against current prescribed_hours_for_shift. Matches the
--      strict-rule semantics established by 20260514150000.
--   2. duty_extensions: prescribed_hours + extension_hours updated to
--      reflect current IDOF. Existing rows are preserved (they may be
--      historical user submissions); when the new extension would be ≤ 0
--      the row is left in place with extension_hours = 0 so admins see
--      the data discrepancy and can decide manually.
--   3. undertime_reports: same treatment with shortage_hours.
--
-- What it does NOT do:
--   * INSERT new duty_extensions / undertime_reports rows when a dtr_entry
--     flips into deviation. Those tables represent user-submitted forms;
--     auto-creating them would forge submissions.
--   * DELETE rows. Even when the recalculation says "no longer a
--     deviation", we keep the historical row so the admin can see the
--     before/after.
--
-- Returns a single row of summary counts so the caller can show a toast.
-- ================================================================

CREATE OR REPLACE FUNCTION public.recalc_deviations_for_detachment(
  p_detachment_id uuid,
  p_from_date     date,
  p_to_date       date
) RETURNS TABLE (
  dtr_updated int,
  ext_updated int,
  und_updated int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_dtr int;
  v_ext int;
  v_und int;
BEGIN
  -- 1. Refresh dtr_entries flags. Strict comparison; null prescribed
  -- means "no IDOF in effect" → flags stay false.
  WITH updated AS (
    UPDATE public.dtr_entries d
    SET
      is_extension = CASE
        WHEN d.hours_rendered IS NOT NULL
          AND public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift) IS NOT NULL
        THEN d.hours_rendered > public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift)
        ELSE false
      END,
      is_undertime = CASE
        WHEN d.hours_rendered IS NOT NULL
          AND public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift) IS NOT NULL
        THEN d.hours_rendered < public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift)
        ELSE false
      END,
      updated_at = now()
    WHERE d.detachment_id = p_detachment_id
      AND d.work_date BETWEEN p_from_date AND p_to_date
      AND d.status = 'present'
    RETURNING 1
  )
  SELECT COALESCE(count(*), 0) INTO v_dtr FROM updated;

  -- 2. Refresh duty_extensions snapshots. shift comes from the matching
  -- dtr_entry; if no DTR row exists we keep the existing prescribed.
  WITH updated AS (
    UPDATE public.duty_extensions e
    SET
      prescribed_hours = COALESCE(
        public.prescribed_hours_for_shift(
          e.detachment_id, e.work_date,
          (SELECT shift FROM public.dtr_entries
            WHERE guard_id = e.guard_id AND work_date = e.work_date LIMIT 1)
        ),
        e.prescribed_hours
      ),
      extension_hours = GREATEST(0,
        e.actual_hours - COALESCE(
          public.prescribed_hours_for_shift(
            e.detachment_id, e.work_date,
            (SELECT shift FROM public.dtr_entries
              WHERE guard_id = e.guard_id AND work_date = e.work_date LIMIT 1)
          ),
          e.prescribed_hours
        )
      )
    WHERE e.detachment_id = p_detachment_id
      AND e.work_date BETWEEN p_from_date AND p_to_date
    RETURNING 1
  )
  SELECT COALESCE(count(*), 0) INTO v_ext FROM updated;

  -- 3. Refresh undertime_reports snapshots.
  WITH updated AS (
    UPDATE public.undertime_reports u
    SET
      prescribed_hours = COALESCE(
        public.prescribed_hours_for_shift(
          u.detachment_id, u.work_date,
          (SELECT shift FROM public.dtr_entries
            WHERE guard_id = u.guard_id AND work_date = u.work_date LIMIT 1)
        ),
        u.prescribed_hours
      ),
      shortage_hours = GREATEST(0,
        COALESCE(
          public.prescribed_hours_for_shift(
            u.detachment_id, u.work_date,
            (SELECT shift FROM public.dtr_entries
              WHERE guard_id = u.guard_id AND work_date = u.work_date LIMIT 1)
          ),
          u.prescribed_hours
        ) - u.actual_hours
      )
    WHERE u.detachment_id = p_detachment_id
      AND u.work_date BETWEEN p_from_date AND p_to_date
    RETURNING 1
  )
  SELECT COALESCE(count(*), 0) INTO v_und FROM updated;

  RETURN QUERY SELECT v_dtr, v_ext, v_und;
END;
$$;

COMMENT ON FUNCTION public.recalc_deviations_for_detachment IS
  'Backfill deviation snapshots for one detachment + date range against current IDOF. Updates dtr_entries flags + duty_extensions/undertime_reports prescribed/extension/shortage values. Does not insert or delete rows.';

GRANT EXECUTE ON FUNCTION public.recalc_deviations_for_detachment(uuid, date, date) TO authenticated;
