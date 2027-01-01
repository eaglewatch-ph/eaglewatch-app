-- ============================================================================
-- ONE-TIME backfill. Repairs soundoff-sourced dtr_entries mis-bucketed by the
-- old UTC ::date logic, by replaying every sound-off through the corrected
-- apply_soundoff_to_dtr (must already be live — migration
-- 20260603_120000_dtr_workdate_pht_start_anchored).
-- DO NOT add to supabase/migrations/ — must never re-run.
--
-- Run order (each block is a separate execute_sql call):
--   STEP A  — create the durable backup (persists; safe to re-run).
--   STEP B  — DRY RUN: delete+replay+restore, compute verification metrics,
--             then RAISE to force a full ROLLBACK (nothing persists). Read the
--             metrics off the raised message.
--   [human gate: metrics must be ds_in_off=0, impossible=0, sample_guard=0,
--    preserved_mismatch=0, ns_out_off>0]
--   STEP C  — REAL RUN: identical delete+replay+restore as one atomic DO block
--             (no RAISE) — completes and persists.
--   STEP C2 — refresh the materialized view (see note below).
--   STEP D  — post-commit verification SELECT.
--
-- NOTE: public.v_dtr_consecutive_streaks is a MATERIALIZED view (refreshed by
-- pg_cron every 5 min). After this one-time bulk change, refresh it explicitly
-- so the Duty Pattern page / non-compliance dashboard reflect the fix
-- immediately instead of waiting up to 5 min. REFRESH ... CONCURRENTLY cannot
-- run inside a transaction/DO block, so it is its own statement (STEP C2).
--
-- Rollback after STEP C if ever needed:
--   DELETE FROM public.dtr_entries WHERE source='soundoff';
--   INSERT INTO public.dtr_entries SELECT * FROM public.dtr_entries_backup_20260603;
-- ============================================================================


-- ─── STEP A · durable backup ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dtr_entries_backup_20260603 AS
SELECT * FROM public.dtr_entries WHERE source = 'soundoff';


-- ─── STEP B · DRY RUN (rolls back via RAISE; reports metrics) ────────────────
DO $$
DECLARE
  r record;
  v_ds_in_off        int;
  v_impossible       int;
  v_ns_out_off       int;
  v_sample_guard     int;
  v_preserved_mism   int;
BEGIN
  DELETE FROM public.dtr_entries
  WHERE source = 'soundoff' AND manually_edited_by IS NULL AND confirmed_at IS NULL;

  FOR r IN
    SELECT guard_id, store_id, detachment_id, shift, type, submitted_at, hours_rendered
    FROM public.guard_soundoffs
    ORDER BY guard_id, submitted_at
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type, r.submitted_at, r.hours_rendered);
  END LOOP;

  INSERT INTO public.dtr_entries
  SELECT * FROM public.dtr_entries_backup_20260603 b
  WHERE b.manually_edited_by IS NOT NULL OR b.confirmed_at IS NOT NULL
  ON CONFLICT (guard_id, work_date) DO UPDATE SET
    status=EXCLUDED.status, time_in=EXCLUDED.time_in, time_out=EXCLUDED.time_out,
    hours_worked=EXCLUDED.hours_worked, hours_rendered=EXCLUDED.hours_rendered,
    is_extension=EXCLUDED.is_extension, is_undertime=EXCLUDED.is_undertime, shift=EXCLUDED.shift,
    detachment_id=EXCLUDED.detachment_id, store_id=EXCLUDED.store_id,
    manually_edited_by=EXCLUDED.manually_edited_by, manually_edited_at=EXCLUDED.manually_edited_at,
    edit_reason_code=EXCLUDED.edit_reason_code, edit_reason_detail=EXCLUDED.edit_reason_detail,
    confirmed_by=EXCLUDED.confirmed_by, confirmed_at=EXCLUDED.confirmed_at,
    source=EXCLUDED.source, updated_at=EXCLUDED.updated_at;

  SELECT
    count(*) FILTER (WHERE shift='DS' AND time_in IS NOT NULL
                     AND (time_in AT TIME ZONE 'Asia/Manila')::date <> work_date),
    count(*) FILTER (WHERE time_in IS NOT NULL AND time_out IS NOT NULL AND time_out <= time_in),
    count(*) FILTER (WHERE shift='NS' AND time_out IS NOT NULL
                     AND (time_out AT TIME ZONE 'Asia/Manila')::date <> work_date)
  INTO v_ds_in_off, v_impossible, v_ns_out_off
  FROM public.dtr_entries WHERE source='soundoff';

  SELECT count(*) INTO v_sample_guard FROM public.dtr_entries
  WHERE guard_id='31e8b448-3da8-4eea-bb6e-8c8e9bdd5c4a' AND work_date IN ('2026-05-15','2026-05-23');

  SELECT count(*) INTO v_preserved_mism
  FROM public.dtr_entries d
  JOIN public.dtr_entries_backup_20260603 b USING (guard_id, work_date)
  WHERE (b.manually_edited_by IS NOT NULL OR b.confirmed_at IS NOT NULL)
    AND (d.manually_edited_by IS DISTINCT FROM b.manually_edited_by
      OR d.hours_rendered     IS DISTINCT FROM b.hours_rendered
      OR d.status             IS DISTINCT FROM b.status);

  RAISE EXCEPTION 'DRYRUN ds_in_off=% impossible=% ns_out_off=% sample_guard=% preserved_mismatch=%',
    v_ds_in_off, v_impossible, v_ns_out_off, v_sample_guard, v_preserved_mism;
END $$;


-- ─── STEP C · REAL RUN (atomic; persists) ────────────────────────────────────
-- Identical to STEP B without the metric SELECTs / RAISE. A DO block is one
-- transaction: if anything errors, the whole thing rolls back.
DO $$
DECLARE r record;
BEGIN
  DELETE FROM public.dtr_entries
  WHERE source = 'soundoff' AND manually_edited_by IS NULL AND confirmed_at IS NULL;

  FOR r IN
    SELECT guard_id, store_id, detachment_id, shift, type, submitted_at, hours_rendered
    FROM public.guard_soundoffs
    ORDER BY guard_id, submitted_at
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type, r.submitted_at, r.hours_rendered);
  END LOOP;

  INSERT INTO public.dtr_entries
  SELECT * FROM public.dtr_entries_backup_20260603 b
  WHERE b.manually_edited_by IS NOT NULL OR b.confirmed_at IS NOT NULL
  ON CONFLICT (guard_id, work_date) DO UPDATE SET
    status=EXCLUDED.status, time_in=EXCLUDED.time_in, time_out=EXCLUDED.time_out,
    hours_worked=EXCLUDED.hours_worked, hours_rendered=EXCLUDED.hours_rendered,
    is_extension=EXCLUDED.is_extension, is_undertime=EXCLUDED.is_undertime, shift=EXCLUDED.shift,
    detachment_id=EXCLUDED.detachment_id, store_id=EXCLUDED.store_id,
    manually_edited_by=EXCLUDED.manually_edited_by, manually_edited_at=EXCLUDED.manually_edited_at,
    edit_reason_code=EXCLUDED.edit_reason_code, edit_reason_detail=EXCLUDED.edit_reason_detail,
    confirmed_by=EXCLUDED.confirmed_by, confirmed_at=EXCLUDED.confirmed_at,
    source=EXCLUDED.source, updated_at=EXCLUDED.updated_at;
END $$;


-- ─── STEP C2 · refresh the materialized streak view (NOT in a txn) ───────────
SELECT public.refresh_consecutive_streaks();


-- ─── STEP D · post-commit verification ───────────────────────────────────────
SELECT
  count(*) FILTER (WHERE shift='DS' AND time_in IS NOT NULL
                   AND (time_in AT TIME ZONE 'Asia/Manila')::date <> work_date) AS ds_in_off,       -- want 0
  count(*) FILTER (WHERE time_in IS NOT NULL AND time_out IS NOT NULL AND time_out <= time_in) AS impossible, -- want 0
  count(*) FILTER (WHERE shift='NS' AND time_out IS NOT NULL
                   AND (time_out AT TIME ZONE 'Asia/Manila')::date <> work_date) AS ns_out_off       -- want >0 (CORRECT)
FROM public.dtr_entries WHERE source='soundoff';
