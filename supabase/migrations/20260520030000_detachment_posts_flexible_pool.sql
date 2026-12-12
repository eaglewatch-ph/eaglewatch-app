-- 20260520_030000_detachment_posts_flexible_pool.sql
-- Add days_active + post_type to support flexible per-detachment post pools.
-- Pre-corrective UPDATE on shift_filter for command_role rows ensures the
-- new CHECK constraint can attach without violating existing rows whose
-- shift_filter might be NULL or wrong-shift.

-- Pre-corrective UPDATE: align command_role rows to their canonical shift.
-- No-op on current Inoza data (verified 2026-05-20); defensive against any
-- future detachment whose admin set command_role with the wrong shift_filter.
UPDATE public.detachment_posts SET shift_filter = 'DS'
  WHERE command_role = 'dc'  AND shift_filter IS DISTINCT FROM 'DS';
UPDATE public.detachment_posts SET shift_filter = 'NS'
  WHERE command_role = 'adc' AND shift_filter IS DISTINCT FROM 'NS';

-- Add the two new columns. NOT NULL DEFAULT populates existing rows in
-- place under Postgres 11+ (no table rewrite).
ALTER TABLE public.detachment_posts
  ADD COLUMN days_active text[] NOT NULL DEFAULT
    ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday']::text[],
  ADD COLUMN post_type text NOT NULL DEFAULT 'permanent'
    CHECK (post_type IN ('permanent','temporary'));

-- Command-role coherence: DC is always permanent + DS-only; ADC is always
-- permanent + NS-only. Impossible to misconfigure after this lands.
ALTER TABLE public.detachment_posts
  ADD CONSTRAINT detachment_posts_command_role_consistent_chk
  CHECK (
    command_role IS NULL
    OR (command_role = 'dc'  AND post_type = 'permanent' AND shift_filter = 'DS')
    OR (command_role = 'adc' AND post_type = 'permanent' AND shift_filter = 'NS')
  );
