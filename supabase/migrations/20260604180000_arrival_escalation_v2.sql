-- Arrival escalation v2: rung-2 (supervisor) stamp + per-detachment tier timings.
-- rung-3 stamp (arrival_escalated_notified_at) + rung-1 (arrival_overdue_notified_at)
-- already exist. No GRANTs needed (existing tables, new nullable columns).
ALTER TABLE guard_movement_reports
  ADD COLUMN IF NOT EXISTS arrival_escalation_supervisor_at timestamptz;
ALTER TABLE detachments
  ADD COLUMN IF NOT EXISTS arrival_escalation_tier1_minutes integer,
  ADD COLUMN IF NOT EXISTS arrival_escalation_tier2_minutes integer;
