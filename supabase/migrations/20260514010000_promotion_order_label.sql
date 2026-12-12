-- Finer-grained position label per supervisor assignment, used on the
-- Promotion Order sheet. The existing `position` column keeps the
-- 4-role system used by scope/routing (Detachment Commander, ADC,
-- Supervisor Reliever, Security Assistant) — this column overrides
-- the display label on the printable PDF only.
--
-- Examples: "T1-DS", "T2-DS", "Retail-DS", "T1-NS", "T2-NS",
-- "Retail-NS", "ADC/T2", "ADC/Retail", "CCTV", "CCTV Reliever",
-- "SIC Reliever". NULL falls back to a mapping of the position column.

ALTER TABLE public.detachment_supervisors
  ADD COLUMN IF NOT EXISTS promotion_order_label text;
