-- Perf (Tier 1): dar_entries carries two IDENTICAL unique indexes on
-- (detachment_id, work_date, post_id, shift):
--   * dar_entries_detachment_id_work_date_post_id_shift_key — backs the UNIQUE
--     constraint (pg_constraint contype='u'); KEEP.
--   * uq_dar_entries_det_date_post_shift — a plain index added by
--     20260528010000_dar_entries_carry_over.sql with IF NOT EXISTS, redundant
--     with the constraint; DROP.
-- Every INSERT/UPDATE maintained both. ON CONFLICT targets infer from the
-- column list, so the surviving constraint index serves all upserts unchanged.

DROP INDEX IF EXISTS public.uq_dar_entries_det_date_post_shift;
