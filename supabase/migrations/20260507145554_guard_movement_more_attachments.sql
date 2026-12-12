-- Add attachment URL columns to guard_movement_reports for movement types
-- that previously had no file-upload field. Following the existing
-- vl_proof_ticket_url / pl_marriage_cert_url / ml_birth_cert_url naming.

ALTER TABLE guard_movement_reports
  ADD COLUMN IF NOT EXISTS tl_attachment_url     text, -- Training Leave
  ADD COLUMN IF NOT EXISTS el_attachment_url     text, -- Emergency Leave (EL Screening)
  ADD COLUMN IF NOT EXISTS sl_attachment_url     text, -- Sick Leave (SL Screening)
  ADD COLUMN IF NOT EXISTS ui_explanation_url    text, -- Under Investigation — Explanation
  ADD COLUMN IF NOT EXISTS ui_ias_url            text, -- Under Investigation — IAS
  ADD COLUMN IF NOT EXISTS ui_others_url         text, -- Under Investigation — Others
  ADD COLUMN IF NOT EXISTS awol_attachment_url   text, -- AWOL Verified
  ADD COLUMN IF NOT EXISTS rbtd_attachment_url   text; -- Request Back to Duty (Initial/Policy Screening)
