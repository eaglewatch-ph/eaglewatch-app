-- Add a human-readable detachment_id field (like DET-0001).
-- Backfill with sequential IDs for existing rows.

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS detachment_id text;

-- Backfill: DET-0001, DET-0002, ... in created_at order
WITH numbered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at) AS rn
  FROM public.detachments
  WHERE detachment_id IS NULL
)
UPDATE public.detachments d
SET detachment_id = 'DET-' || LPAD(numbered.rn::text, 4, '0')
FROM numbered
WHERE d.id = numbered.id;

CREATE UNIQUE INDEX IF NOT EXISTS detachments_detachment_id_unique
  ON public.detachments (detachment_id) WHERE detachment_id IS NOT NULL;
