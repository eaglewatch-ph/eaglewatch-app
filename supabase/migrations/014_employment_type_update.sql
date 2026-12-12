-- 014: Revise employment_type from 4 options to 2: office_employee / field_employee
-- Already applied to Supabase on 2026-04-16.

ALTER TABLE public.employees DROP CONSTRAINT IF EXISTS employees_employment_type_check;
ALTER TABLE public.employees ADD CONSTRAINT employees_employment_type_check
  CHECK (employment_type IN ('office_employee', 'field_employee'));

UPDATE public.employees SET employment_type = NULL
WHERE employment_type NOT IN ('office_employee', 'field_employee') AND employment_type IS NOT NULL;
