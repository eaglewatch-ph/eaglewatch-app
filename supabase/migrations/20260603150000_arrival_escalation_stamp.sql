-- Arrival Sound-off escalation idempotency stamp (medium batch #10).
-- Set once when the still-overdue escalation alert fires; prevents re-fire.
-- Additive nullable column on an existing table → no new GRANT needed.

ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS arrival_escalated_notified_at timestamptz;

COMMENT ON COLUMN public.guard_movement_reports.arrival_escalated_notified_at IS
  'Arrival Sound-off: when the still-overdue escalation alert fired (idempotency).';
