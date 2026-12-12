-- Supervisor Profile: per-supervisor fields for license / screening /
-- allowance / training shown on the Employee detail page's
-- "Supervisor Profile" tab (employee_type='supervisor' only).
--
-- 1:1 with employees via employee_id PK. We reuse the existing
-- employees.license_expiry_date for "Date of Expiry" rather than
-- duplicating it here.
--
-- Allowance fields are TEXT so a single field can hold either a peso
-- amount (formatted on display) or the literal string "Pro-Rated" used
-- on the Promotion Order sheet for reliever positions. Numeric parsing
-- happens at the render boundary, not the storage boundary.

CREATE TABLE IF NOT EXISTS public.supervisor_profiles (
  employee_id uuid PRIMARY KEY
    REFERENCES public.employees(id) ON DELETE CASCADE,

  license_type text,

  -- Screening
  screening_start_date date,
  screening_date date,
  promotion_order_date date,
  screening_remarks text,

  -- Current Allowance (peso amount or "Pro-Rated")
  allowance_from_client text,
  allowance_from_agency text,
  allowance_current text,
  allowance_night_differential text,
  allowance_new_proposal text,
  allowance_for_additional text,

  -- Supervisor Training (date completed; NULL = not yet)
  training_ewi_d1_date date,
  training_ewi_d2_date date,
  training_bscc_date date,
  training_csp_date date,

  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);

ALTER TABLE public.supervisor_profiles ENABLE ROW LEVEL SECURITY;

-- Match detachment_supervisors policy shape: any authenticated user can
-- read, only admins can write.
CREATE POLICY "supervisor_profiles: authenticated read"
  ON public.supervisor_profiles FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "supervisor_profiles: admin write"
  ON public.supervisor_profiles FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
