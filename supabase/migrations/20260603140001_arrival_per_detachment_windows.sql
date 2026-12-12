-- Per-detachment Arrival Sound-off window overrides (medium batch #8).
-- NULL = inherit the global App-Settings default (else built-in 120 / 30).
-- Additive nullable columns on an existing table → inherit table grants
-- (no new GRANT needed). See docs/superpowers/specs/2026-06-03-arrival-soundoff-medium-batch-design.md §3.

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS arrival_grace_minutes    integer,
  ADD COLUMN IF NOT EXISTS arrival_reminder_minutes integer;

COMMENT ON COLUMN public.detachments.arrival_grace_minutes IS
  'Arrival Sound-off: minutes after shift start before overdue. NULL = global default.';
COMMENT ON COLUMN public.detachments.arrival_reminder_minutes IS
  'Arrival Sound-off: minutes before deadline to nudge the guard. NULL = global default.';
