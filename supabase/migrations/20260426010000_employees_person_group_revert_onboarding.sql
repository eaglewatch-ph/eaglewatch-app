-- Add person_group_id for grouping re-hires (same person, multiple guard codes)
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS person_group_id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE INDEX IF NOT EXISTS employees_person_group_id_idx ON public.employees (person_group_id);

-- Revert onboarding additions on profiles
ALTER TABLE public.profiles
  DROP COLUMN IF EXISTS first_name,
  DROP COLUMN IF EXISTS last_name,
  DROP COLUMN IF EXISTS contact_number,
  DROP COLUMN IF EXISTS guard_code_input;

DROP FUNCTION IF EXISTS public.submit_onboarding(text, text, text, text);
DROP INDEX IF EXISTS profiles_last_name_lower_idx;
