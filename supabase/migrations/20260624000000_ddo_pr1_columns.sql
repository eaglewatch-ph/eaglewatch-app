-- Duty Detail Order PR1: per-detachment shift duration + optional AO firearm fields.

-- Per-detachment shift duration (hours), read by both the single-guard DDO and
-- (PR2) the bulk detachment DDO. Default 12; most posts are 12h, some 24h.
ALTER TABLE detachments
  ADD COLUMN IF NOT EXISTS ddo_shift_hours integer NOT NULL DEFAULT 12;

-- Optional firearm fields captured on the Assignment Order, rendered on the
-- single-guard DDO when filled (dashes otherwise). Nullable = unarmed post.
ALTER TABLE guard_movement_reports
  ADD COLUMN IF NOT EXISTS ao_firearm_kind         text,
  ADD COLUMN IF NOT EXISTS ao_firearm_make_cal     text,
  ADD COLUMN IF NOT EXISTS ao_firearm_serial       text,
  ADD COLUMN IF NOT EXISTS ao_firearm_lic_validity text;
