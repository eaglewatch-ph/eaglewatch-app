-- supabase/migrations/20260527_010400_drop_default_dar_layout.sql
-- HourlyGridLayout removed; layout choice is now determined ergonomically
-- by viewport (mobile cards vs desktop matrix). No need to persist per-detachment.

ALTER TABLE public.detachments DROP COLUMN IF EXISTS default_dar_layout;
