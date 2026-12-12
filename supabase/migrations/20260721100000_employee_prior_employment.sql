-- 20260721100000_employee_prior_employment.sql
-- Structured prior-employment (outside Eagle Watch) per guard, so experience
-- can optionally include time served elsewhere. PR1 creates the table (empty);
-- CRUD lands in PR2, bulk import (if source data exists) in PR5.
-- Read: authenticated admins. Writes go through server actions gated by
-- requireSectionEdit('human-resources') + logAuditEvent (PR2), so RLS write is admin-only.

CREATE TABLE IF NOT EXISTS public.employee_prior_employment (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id      uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  employer_name    text NOT NULL,
  position         text,
  start_date       date,
  end_date         date,
  is_security_role boolean NOT NULL DEFAULT true,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT prior_employment_dates_sane
    CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS employee_prior_employment_employee_idx
  ON public.employee_prior_employment (employee_id);

ALTER TABLE public.employee_prior_employment ENABLE ROW LEVEL SECURITY;

-- Read: admins only.
CREATE POLICY employee_prior_employment_read ON public.employee_prior_employment
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']
    )
  );

-- Write (insert/update/delete): admins only. Server actions add the section-edit gate.
CREATE POLICY employee_prior_employment_write ON public.employee_prior_employment
  FOR ALL TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin'])
  );

-- Per CLAUDE.md 2026-10-30 GRANT default change: new public tables need explicit GRANTs.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_prior_employment TO authenticated;
GRANT ALL ON public.employee_prior_employment TO service_role;
-- No anon GRANT: admin-only data.
