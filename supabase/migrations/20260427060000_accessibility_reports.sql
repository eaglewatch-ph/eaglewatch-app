-- Periodic profile-update audit log. Each row is an immutable snapshot of
-- the seven fields at submission time. The "current" values still live on
-- the employees row; this table tracks who confirmed what and when.
CREATE TABLE IF NOT EXISTS public.accessibility_reports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by    uuid NOT NULL REFERENCES auth.users(id),
  submitted_at    timestamptz NOT NULL DEFAULT now(),

  contact_number          text,
  civil_status            text,
  address_line_1          text,
  address_line_2          text,
  city                    text,
  mode_of_transportation  text,
  travel_time             text,

  had_changes     boolean NOT NULL DEFAULT false,
  changed_fields  text[]  NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS accessibility_reports_employee_idx
  ON public.accessibility_reports (employee_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS accessibility_reports_submitted_by_idx
  ON public.accessibility_reports (submitted_by, submitted_at DESC);

ALTER TABLE public.accessibility_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "accessibility_reports: own select" ON public.accessibility_reports;
CREATE POLICY "accessibility_reports: own select"
  ON public.accessibility_reports FOR SELECT TO authenticated
  USING (submitted_by = auth.uid());

DROP POLICY IF EXISTS "accessibility_reports: admin select" ON public.accessibility_reports;
CREATE POLICY "accessibility_reports: admin select"
  ON public.accessibility_reports FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid())
      @> ARRAY['admin']::text[]
  );

DROP POLICY IF EXISTS "accessibility_reports: self insert" ON public.accessibility_reports;
CREATE POLICY "accessibility_reports: self insert"
  ON public.accessibility_reports FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

DROP POLICY IF EXISTS "accessibility_reports: submitter or admin update" ON public.accessibility_reports;
CREATE POLICY "accessibility_reports: submitter or admin update"
  ON public.accessibility_reports FOR UPDATE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid())
         @> ARRAY['admin']::text[]
  )
  WITH CHECK (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid())
         @> ARRAY['admin']::text[]
  );

DROP POLICY IF EXISTS "accessibility_reports: submitter or admin delete" ON public.accessibility_reports;
CREATE POLICY "accessibility_reports: submitter or admin delete"
  ON public.accessibility_reports FOR DELETE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid())
         @> ARRAY['admin']::text[]
  );
