-- ================================================================
-- Migration 017: DTR audit columns + flag types
-- Adds manual-edit audit fields and a flag_type for exception bucket.
-- Also ensures dtr_entries.detachment_id and detachments.store_group
-- exist (they're used by the app; guard against drifted migrations).
-- ================================================================

ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_dtr_entries_detachment_date
  ON public.dtr_entries(detachment_id, work_date);

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS store_group integer;

ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS manually_edited_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS manually_edited_at  timestamptz,
  ADD COLUMN IF NOT EXISTS edit_reason_code    text
    CHECK (edit_reason_code IN (
      'no_soundoff_submitted',
      'incorrect_soundoff_data',
      'schedule_change',
      'absence_no_show',
      'duplicate_or_system_error',
      'other'
    )),
  ADD COLUMN IF NOT EXISTS edit_reason_detail  text,
  ADD COLUMN IF NOT EXISTS flag_type           text
    CHECK (flag_type IN (
      'missing_start',
      'missing_end',
      'extension',
      'mismatch',
      'duplicate_soundoff',
      'day_off_conflict'
    ));

CREATE INDEX IF NOT EXISTS idx_dtr_flag_type
  ON public.dtr_entries(flag_type)
  WHERE flag_type IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_dtr_edited
  ON public.dtr_entries(manually_edited_at)
  WHERE manually_edited_at IS NOT NULL;
