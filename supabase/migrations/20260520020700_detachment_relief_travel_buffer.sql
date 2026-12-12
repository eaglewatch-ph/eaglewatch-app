-- 20260520_020700_detachment_relief_travel_buffer.sql
-- Per-detachment buffer for the 3-tier relief-late computation (on-time within buffer,
-- slightly late 0-30m past, severely late 30m+).

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS relief_travel_buffer_minutes int NOT NULL DEFAULT 60;

ALTER TABLE public.detachments
  ADD CONSTRAINT detachments_relief_travel_buffer_positive_chk
  CHECK (relief_travel_buffer_minutes >= 0);
