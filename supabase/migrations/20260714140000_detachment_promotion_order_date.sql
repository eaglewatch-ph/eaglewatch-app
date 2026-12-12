-- Per-detachment default order date for the printable Promotion Order sheet.
-- When set, the detachment-scoped Promotion Order preview/PDF uses this date
-- instead of defaulting to today. NULL = fall back to today.
ALTER TABLE detachments
  ADD COLUMN IF NOT EXISTS promotion_order_date date;

COMMENT ON COLUMN detachments.promotion_order_date IS
  'Default order date shown on the printable Promotion Order sheet for this detachment; NULL falls back to today.';
