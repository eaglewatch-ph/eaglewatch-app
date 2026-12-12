-- 20260526100000_extend_admin_classifications.sql
-- Extend profiles.admin_classifications CHECK to include 'sa' + 'supervisor'.
-- Reason: V3 dashboard surfaces SA-related and Supervisor-related cards;
-- existing 6-classification enum doesn't have entries for these admin domains.

ALTER TABLE public.profiles
  DROP CONSTRAINT profiles_admin_classifications_valid;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_admin_classifications_valid
  CHECK (admin_classifications <@ ARRAY[
    'deployment', 'discipline', 'manhour', 'accounting',
    'materials', 'operations', 'sa', 'supervisor'
  ]::text[]);
