-- Task 34 / Phase 6: drop the legacy supervisor_profiles.allowance_*
-- columns. After Phase 4 (May 2026) UI no longer writes to them; after
-- Phase 5 the new detachment_supervisor_allowance table is the only
-- source of truth, with effective_from/effective_to history.
--
-- Pre-flight (already verified):
--   - No code references write to these columns (only one defensive read
--     filter in SupervisorProfileAuditTimeline.tsx, which gracefully
--     handles their absence)
--   - No views, triggers, or functions reference them
--   - The supervisor_profile_audit table captures old_row + new_row as
--     to_jsonb(NEW/OLD), so dropping the columns doesn't affect existing
--     audit rows — the JSON blobs keep their snapshot of the dropped
--     fields verbatim
--
-- Reversible: each column was nullable text or numeric, so re-adding
-- them (if ever needed) is a single ALTER TABLE ADD COLUMN. We do NOT
-- backfill the old values from audit_log because the new effective-dated
-- table has been the authoritative source since Phase 4.

ALTER TABLE public.supervisor_profiles
  DROP COLUMN IF EXISTS allowance_from_client,
  DROP COLUMN IF EXISTS allowance_from_agency,
  DROP COLUMN IF EXISTS allowance_current,
  DROP COLUMN IF EXISTS allowance_night_differential,
  DROP COLUMN IF EXISTS allowance_new_proposal,
  DROP COLUMN IF EXISTS allowance_for_additional;
