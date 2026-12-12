-- Manpower Roster v2: extend per-day Augmentation overlay to 4 cells.
-- The matrix already tracks DS/NS regulars (ds_count, ns_count). v2 lets
-- supervisors also overlay per-day reductions (DS/NS) so a one-off client
-- request to drop a shift's headcount can be applied without editing IDOF.
-- All four are independently editable on the Manpower Matrix card.

ALTER TABLE public.detachment_augmentation_counts
  ADD COLUMN IF NOT EXISTS reduction_ds_count integer NOT NULL DEFAULT 0
    CHECK (reduction_ds_count >= 0);

ALTER TABLE public.detachment_augmentation_counts
  ADD COLUMN IF NOT EXISTS reduction_ns_count integer NOT NULL DEFAULT 0
    CHECK (reduction_ns_count >= 0);
