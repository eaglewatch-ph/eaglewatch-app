-- ================================================================
-- Migration 025: SA Payroll DMCs + cell overrides
-- One row per SA per payroll period captures review state + bucket totals.
-- Cell overrides track SA-edited cells in the weekly grid (audit trail).
-- ================================================================

CREATE TABLE IF NOT EXISTS public.sa_payroll_dmcs (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id                  uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  payroll_period_id      uuid NOT NULL REFERENCES public.payroll_periods(id) ON DELETE CASCADE,
  review_status          text NOT NULL DEFAULT 'pending'
                         CHECK (review_status IN ('pending','approved','denied')),
  reviewer_id            uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at            timestamptz,
  reviewer_notes         text,
  total_mcdo_hours       numeric(5,2) NOT NULL DEFAULT 0,
  total_operation_hours  numeric(5,2) NOT NULL DEFAULT 0,
  total_admin_hours      numeric(5,2) NOT NULL DEFAULT 0,
  submitted_at           timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sa_id, payroll_period_id)
);

CREATE INDEX IF NOT EXISTS idx_sa_payroll_sa_period
  ON public.sa_payroll_dmcs(sa_id, payroll_period_id);
CREATE INDEX IF NOT EXISTS idx_sa_payroll_status
  ON public.sa_payroll_dmcs(review_status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.sa_payroll_cell_overrides (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payroll_dmc_id  uuid NOT NULL REFERENCES public.sa_payroll_dmcs(id) ON DELETE CASCADE,
  cell_date       date NOT NULL,
  cell_hour_start time NOT NULL,
  cell_hour_end   time NOT NULL,
  original_value  text,
  override_value  text NOT NULL,
  reason          text NOT NULL,
  edited_by       uuid NOT NULL REFERENCES auth.users(id),
  edited_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sa_payroll_override_dmc
  ON public.sa_payroll_cell_overrides(payroll_dmc_id, cell_date, cell_hour_start);

ALTER TABLE public.sa_payroll_dmcs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_payroll_cell_overrides ENABLE ROW LEVEL SECURITY;

-- sa_payroll_dmcs --------------------------------------------------

CREATE POLICY "sa_dmc: read own or sa+" ON public.sa_payroll_dmcs
  FOR SELECT TO authenticated
  USING (
    sa_id IN (SELECT id FROM public.employees WHERE user_id = auth.uid())
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "sa_dmc: sa insert own" ON public.sa_payroll_dmcs
  FOR INSERT TO authenticated
  WITH CHECK (
    sa_id IN (SELECT id FROM public.employees WHERE user_id = auth.uid())
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['supervisor'::text, 'admin'::text]
  );

CREATE POLICY "sa_dmc: sa update own / admin any" ON public.sa_payroll_dmcs
  FOR UPDATE TO authenticated
  USING (
    sa_id IN (SELECT id FROM public.employees WHERE user_id = auth.uid())
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['supervisor'::text, 'admin'::text]
  )
  WITH CHECK (
    sa_id IN (SELECT id FROM public.employees WHERE user_id = auth.uid())
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['supervisor'::text, 'admin'::text]
  );

-- sa_payroll_cell_overrides ---------------------------------------

CREATE POLICY "sa_dmc_override: read own or sa+" ON public.sa_payroll_cell_overrides
  FOR SELECT TO authenticated
  USING (
    payroll_dmc_id IN (
      SELECT id FROM public.sa_payroll_dmcs
      WHERE sa_id IN (SELECT id FROM public.employees WHERE user_id = auth.uid())
    )
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "sa_dmc_override: sa insert own" ON public.sa_payroll_cell_overrides
  FOR INSERT TO authenticated
  WITH CHECK (
    edited_by = auth.uid()
    AND payroll_dmc_id IN (
      SELECT id FROM public.sa_payroll_dmcs
      WHERE sa_id IN (SELECT id FROM public.employees WHERE user_id = auth.uid())
         OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
            && ARRAY['supervisor'::text, 'admin'::text]
    )
  );
