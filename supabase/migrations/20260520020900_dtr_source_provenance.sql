-- 20260520_020900_dtr_source_provenance.sql
-- Track which subsystem populated a dtr_entries row.
-- Backfill existing rows to 'soundoff' (they all came from the soundoff trigger).

ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'soundoff'
    CHECK (source IN ('soundoff','dar','reconciled','manual'));

-- Explicit backfill (DEFAULT handles new rows; this is defensive for older
-- rows in case the DEFAULT applies inconsistently across replicas).
UPDATE public.dtr_entries SET source = 'soundoff' WHERE source IS NULL;
