-- 20260521000200_detachment_supervisor_allowance.sql
-- The new source of truth for supervisor allowance. Phase 5 will migrate this
-- to effective-dated ranges (R8); for now, one row per (detachment, supervisor)
-- holds the *current* allowance.

CREATE TABLE public.detachment_supervisor_allowance (
  detachment_id      uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  employee_id        uuid NOT NULL REFERENCES public.employees(id)   ON DELETE CASCADE,
  client_subsidized  text,
  agency_subsidized  text,
  count_override     int,
  standard_override  text,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid REFERENCES auth.users(id),
  PRIMARY KEY (detachment_id, employee_id)
);

COMMENT ON TABLE public.detachment_supervisor_allowance IS
  'Per-supervisor allowance on a specific detachment. Standard is derived live from IDOF headcount via lib/allowance/compute. Only client_subsidized + agency_subsidized are stored; everything else is derived.';

CREATE INDEX idx_dsa_employee ON public.detachment_supervisor_allowance (employee_id);

ALTER TABLE public.detachment_supervisor_allowance ENABLE ROW LEVEL SECURITY;

CREATE POLICY "dsa: authenticated read"
  ON public.detachment_supervisor_allowance FOR SELECT TO authenticated USING (true);

CREATE POLICY "dsa: admin write"
  ON public.detachment_supervisor_allowance FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text]);
