-- 20260521_000100_deviation_audit_override.sql
-- Extends review_status to allow 'audited_approved' on all 3 deviation tables
-- and adds audit-trail columns. Preserves original reviewer_notes/at/by — the
-- audit override populates separate audit_notes/at/by columns. Additive only:
-- existing 'pending'/'approved'/'denied' values remain valid.

BEGIN;

-- duty_extensions
ALTER TABLE duty_extensions DROP CONSTRAINT IF EXISTS duty_extensions_review_status_check;
ALTER TABLE duty_extensions ADD CONSTRAINT duty_extensions_review_status_check
  CHECK (review_status IN ('pending', 'approved', 'denied', 'audited_approved'));
ALTER TABLE duty_extensions
  ADD COLUMN IF NOT EXISTS audit_notes        text NULL,
  ADD COLUMN IF NOT EXISTS audited_at         timestamptz NULL,
  ADD COLUMN IF NOT EXISTS audited_by_user_id uuid REFERENCES profiles(id) NULL;

-- undertime_reports
ALTER TABLE undertime_reports DROP CONSTRAINT IF EXISTS undertime_reports_review_status_check;
ALTER TABLE undertime_reports ADD CONSTRAINT undertime_reports_review_status_check
  CHECK (review_status IN ('pending', 'approved', 'denied', 'audited_approved'));
ALTER TABLE undertime_reports
  ADD COLUMN IF NOT EXISTS audit_notes        text NULL,
  ADD COLUMN IF NOT EXISTS audited_at         timestamptz NULL,
  ADD COLUMN IF NOT EXISTS audited_by_user_id uuid REFERENCES profiles(id) NULL;

-- unmanned_post_reviews
ALTER TABLE unmanned_post_reviews DROP CONSTRAINT IF EXISTS unmanned_post_reviews_review_status_check;
ALTER TABLE unmanned_post_reviews ADD CONSTRAINT unmanned_post_reviews_review_status_check
  CHECK (review_status IN ('pending', 'approved', 'denied', 'audited_approved'));
ALTER TABLE unmanned_post_reviews
  ADD COLUMN IF NOT EXISTS audit_notes        text NULL,
  ADD COLUMN IF NOT EXISTS audited_at         timestamptz NULL,
  ADD COLUMN IF NOT EXISTS audited_by_user_id uuid REFERENCES profiles(id) NULL;

-- Indexes for per-stream pending-count / oldest-pending / approved-this-week queries
CREATE INDEX IF NOT EXISTS duty_extensions_review_status_idx       ON duty_extensions(review_status);
CREATE INDEX IF NOT EXISTS undertime_reports_review_status_idx     ON undertime_reports(review_status);
CREATE INDEX IF NOT EXISTS unmanned_post_reviews_review_status_idx ON unmanned_post_reviews(review_status);

COMMIT;
