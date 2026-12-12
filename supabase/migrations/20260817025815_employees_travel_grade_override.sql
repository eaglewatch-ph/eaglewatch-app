-- Travel Grades (Accessibility) PR1 — admin-accepted travel grade override.
--
-- Four columns on public.employees carrying an admin's "Accept computed"
-- decision. `travel_grade_admin_context` is a fingerprint of the inputs the
-- decision was made against (detachment + home address); the loader ignores
-- the override when the fingerprint no longer matches, so a guard who moves
-- detachment or changes address auto-expires their accepted grade instead of
-- carrying a stale one forever.
--
-- Computed grades are derived live from coordinates on every page load and are
-- deliberately NOT cached in the database.

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS travel_grade_admin         text,
  ADD COLUMN IF NOT EXISTS travel_grade_admin_at      timestamptz,
  ADD COLUMN IF NOT EXISTS travel_grade_admin_by      uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS travel_grade_admin_context text;

ALTER TABLE public.employees
  DROP CONSTRAINT IF EXISTS employees_travel_grade_admin_check;

ALTER TABLE public.employees
  ADD CONSTRAINT employees_travel_grade_admin_check
  CHECK (travel_grade_admin IS NULL OR travel_grade_admin IN ('A','B','C','D','E','F'));

COMMENT ON COLUMN public.employees.travel_grade_admin IS
  'Admin-accepted one-way travel grade (A-F). Wins over claimed/computed while travel_grade_admin_context still matches.';
COMMENT ON COLUMN public.employees.travel_grade_admin_context IS
  'Fingerprint "<detachment_id>:<fnv1a(street|barangay|city)>" the acceptance was made against. Mismatch = override expired.';

-- Partial index: the loader filters on the override only for the small subset
-- that has one, and the Accept action re-reads a single row by id.
CREATE INDEX IF NOT EXISTS employees_travel_grade_admin_idx
  ON public.employees (travel_grade_admin)
  WHERE travel_grade_admin IS NOT NULL;

-- GRANT boilerplate. No-op here (public.employees already carries these grants),
-- included so the migration stays correct if the table's grants are ever reset.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employees TO authenticated;
GRANT ALL ON public.employees TO service_role;
