-- supabase/migrations/20260525100000_profiles_admin_classifications.sql
--
-- Adds per-user admin classifications to the profiles table. A user may
-- hold zero or more of the 6 valid classifications. Non-admin users keep
-- the default empty array — harmless since classification checks only
-- fire for admin family members.

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS admin_classifications text[] NOT NULL DEFAULT '{}';

ALTER TABLE profiles
  ADD CONSTRAINT profiles_admin_classifications_valid
  CHECK (
    admin_classifications <@
    ARRAY['deployment','discipline','manhour','accounting','materials','operations']::text[]
  );
