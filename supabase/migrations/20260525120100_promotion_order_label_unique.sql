-- supabase/migrations/20260525120100_promotion_order_label_unique.sql
--
-- Promotion Order labels (the human reference number printed on the PO
-- PDF, e.g. "PO-2025-0042") should be globally unique per agency — they
-- index the legal document set. Today the column allows duplicates by
-- accident; with no constraint, two supervisors could be issued the same
-- PO number via independent admin sessions.
--
-- Live snapshot (2026-05-25): zero duplicates in detachment_supervisors
-- across all rows with a non-null, non-empty promotion_order_label.
-- The unique index can be added without a data migration.
--
-- Index is PARTIAL (excludes NULL and empty string) because the column
-- legitimately stays blank for rows that don't yet have a PO printed.

CREATE UNIQUE INDEX IF NOT EXISTS idx_detachment_supervisors_po_label_unique
  ON public.detachment_supervisors (promotion_order_label)
  WHERE promotion_order_label IS NOT NULL
    AND promotion_order_label <> '';

COMMENT ON INDEX public.idx_detachment_supervisors_po_label_unique IS
  'Enforce unique Promotion Order reference numbers across all detachment_supervisors rows. Partial — NULL and empty allowed.';
