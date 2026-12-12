-- -------------------------------------------------------
-- 035: dmc_added_guards
-- Allows SAs/supervisors/admins to inject a guard into a DMC
-- for a specific (detachment, period) when the guard never sound-off'd.
-- The row is membership-only; actual DTR cells still flow through
-- dtr_entries + the existing edit-cell flow.
-- -------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.dmc_added_guards (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid        NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  guard_id       uuid        NOT NULL REFERENCES public.employees(id)   ON DELETE CASCADE,
  period_start   date        NOT NULL,
  period_end     date        NOT NULL,
  added_by       uuid        NOT NULL REFERENCES auth.users(id),
  added_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, guard_id, period_start, period_end)
);

CREATE INDEX IF NOT EXISTS idx_dmc_added_guards_period
  ON public.dmc_added_guards (period_start, period_end, detachment_id);

ALTER TABLE public.dmc_added_guards ENABLE ROW LEVEL SECURITY;

CREATE POLICY "dmc_added_guards: sa supervisor admin read"
  ON public.dmc_added_guards FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "dmc_added_guards: sa supervisor admin insert"
  ON public.dmc_added_guards FOR INSERT TO authenticated
  WITH CHECK (
    added_by = auth.uid()
    AND (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "dmc_added_guards: sa supervisor admin delete"
  ON public.dmc_added_guards FOR DELETE TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );
