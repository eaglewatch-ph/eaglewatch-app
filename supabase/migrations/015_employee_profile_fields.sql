-- 015: Add employee profile fields + related tables
-- Already applied to Supabase on 2026-04-16.

-- Additional employee columns
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS build text,
  ADD COLUMN IF NOT EXISTS personality text,
  ADD COLUMN IF NOT EXISTS writing text,
  ADD COLUMN IF NOT EXISTS temporary_residence text,
  ADD COLUMN IF NOT EXISTS frequency_of_seeing_wife text,
  ADD COLUMN IF NOT EXISTS father_name text,
  ADD COLUMN IF NOT EXISTS father_occupation text,
  ADD COLUMN IF NOT EXISTS mother_name text,
  ADD COLUMN IF NOT EXISTS mother_occupation text,
  ADD COLUMN IF NOT EXISTS sss_number text,
  ADD COLUMN IF NOT EXISTS bir_tin text,
  ADD COLUMN IF NOT EXISTS philhealth_prn text,
  ADD COLUMN IF NOT EXISTS hdmf_id text,
  ADD COLUMN IF NOT EXISTS atm_bank_name text,
  ADD COLUMN IF NOT EXISTS atm_number text,
  ADD COLUMN IF NOT EXISTS atm_card_number text,
  ADD COLUMN IF NOT EXISTS start_date date,
  ADD COLUMN IF NOT EXISTS end_date date,
  ADD COLUMN IF NOT EXISTS net_worth numeric(12,2),
  ADD COLUMN IF NOT EXISTS with_atm boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS latest_uniform_release date,
  ADD COLUMN IF NOT EXISTS latest_vitamins_release date,
  ADD COLUMN IF NOT EXISTS distance_from_home text,
  ADD COLUMN IF NOT EXISTS pre_orientation_score text,
  ADD COLUMN IF NOT EXISTS supervisor_appraisal_score text,
  ADD COLUMN IF NOT EXISTS regularization_date date;

-- Dependents
CREATE TABLE IF NOT EXISTS public.employee_dependents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  name text NOT NULL,
  relation text,
  birth_date date,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.employee_dependents ENABLE ROW LEVEL SECURITY;
CREATE POLICY "employee_dependents: authenticated read" ON public.employee_dependents FOR SELECT TO authenticated USING (true);
CREATE POLICY "employee_dependents: admin write" ON public.employee_dependents FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Contacts
CREATE TABLE IF NOT EXISTS public.employee_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  contact_type text NOT NULL DEFAULT 'Mobile Number',
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.employee_contacts ENABLE ROW LEVEL SECURITY;
CREATE POLICY "employee_contacts: authenticated read" ON public.employee_contacts FOR SELECT TO authenticated USING (true);
CREATE POLICY "employee_contacts: admin write" ON public.employee_contacts FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Alternative Addresses
CREATE TABLE IF NOT EXISTS public.employee_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  address text NOT NULL,
  is_confirmed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.employee_addresses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "employee_addresses: authenticated read" ON public.employee_addresses FOR SELECT TO authenticated USING (true);
CREATE POLICY "employee_addresses: admin write" ON public.employee_addresses FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
