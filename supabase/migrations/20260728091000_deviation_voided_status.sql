-- A fifth review status for rows the SYSTEM withdrew, as distinct from rows a
-- human denied. Introduced because correcting the prescribed-hours baseline
-- (defect D3) leaves 2,034 pending rows describing a divergence that never
-- happened; marking those 'denied' would permanently destroy the meaning of the
-- Denied tab and of any denial-rate metric.
--
-- Nothing transitions INTO 'voided' from the UI — only a repair migration
-- writes it, and it leaves reviewer_id / reviewed_at NULL so a system
-- withdrawal can never be read as a human decision.
--
-- Applied to all three deviation tables so the vocabulary stays uniform, even
-- though only duty_extensions and undertime_reports carry voided rows today.

ALTER TABLE public.duty_extensions   DROP CONSTRAINT duty_extensions_review_status_check;
ALTER TABLE public.duty_extensions   ADD  CONSTRAINT duty_extensions_review_status_check
  CHECK (review_status = ANY (ARRAY['pending','approved','denied','audited_approved','voided']));

ALTER TABLE public.undertime_reports DROP CONSTRAINT undertime_reports_review_status_check;
ALTER TABLE public.undertime_reports ADD  CONSTRAINT undertime_reports_review_status_check
  CHECK (review_status = ANY (ARRAY['pending','approved','denied','audited_approved','voided']));

ALTER TABLE public.unmanned_post_reviews DROP CONSTRAINT unmanned_post_reviews_review_status_check;
ALTER TABLE public.unmanned_post_reviews ADD  CONSTRAINT unmanned_post_reviews_review_status_check
  CHECK (review_status = ANY (ARRAY['pending','approved','denied','audited_approved','voided']));
