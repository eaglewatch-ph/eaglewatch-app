-- Allow `hr` as a department and align the DB CHECK constraints with the
-- curated assignable department set (deployment, discipline, manhour,
-- accounting, materials, operations, hr).
--
-- The old constraints only allowed the legacy 8 (…, sa, supervisor) and had no
-- `hr`, so saving an HR admin failed with
-- profiles_admin_classifications_valid. SA & Supervisor are roles (not
-- assignable departments); their restriction rows were already removed in
-- 20260622143000, so dropping them from the allowed set violates nothing.

ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_admin_classifications_valid;
ALTER TABLE profiles ADD CONSTRAINT profiles_admin_classifications_valid
  CHECK (admin_classifications <@ ARRAY[
    'deployment','discipline','manhour','accounting','materials','operations','hr'
  ]::text[]);

-- manager_classifications is kept in sync with admin_classifications, so hold it
-- to the same set. (Previously unconstrained.)
ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_manager_classifications_valid;
ALTER TABLE profiles ADD CONSTRAINT profiles_manager_classifications_valid
  CHECK (manager_classifications <@ ARRAY[
    'deployment','discipline','manhour','accounting','materials','operations','hr'
  ]::text[]);

ALTER TABLE admin_section_restrictions DROP CONSTRAINT IF EXISTS admin_section_restrictions_classification_check;
ALTER TABLE admin_section_restrictions ADD CONSTRAINT admin_section_restrictions_classification_check
  CHECK (classification = ANY (ARRAY[
    'deployment','discipline','manhour','accounting','materials','operations','hr'
  ]::text[]));
