-- ================================================================
-- Migration 026: SA Payroll — admin delete policy
-- Lets admins delete an SA payroll DMC (overrides cascade via FK).
-- ================================================================

CREATE POLICY "sa_dmc: admin delete" ON public.sa_payroll_dmcs
  FOR DELETE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['admin'::text]
  );
