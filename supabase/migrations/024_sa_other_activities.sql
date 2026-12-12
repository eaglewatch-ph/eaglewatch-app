-- ================================================================
-- Migration 024: SA Other Activities
-- Captures non-inspection SA activities (CCTV review, store opening,
-- guard recruitment, errands, police coordination, client meetings,
-- critical-incident handling, etc.) so the SA Payroll weekly grid
-- can plot them into the correct hour cells.
-- ================================================================

CREATE TABLE IF NOT EXISTS public.sa_other_activities (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id           uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by    uuid NOT NULL REFERENCES auth.users(id),
  activity_date   date NOT NULL,
  category        text NOT NULL CHECK (category IN (
                    'critical_incident_handling',
                    'cctv_review',
                    'store_opening',
                    'guard_recruitment',
                    'errand',
                    'police_coordination',
                    'client_meeting',
                    'other'
                  )),
  time_in         time NOT NULL,
  time_out        time NOT NULL,
  detachment_id   uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  description     text,
  findings        text,
  photo_url       text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sa_other_sa_date
  ON public.sa_other_activities(sa_id, activity_date DESC);
CREATE INDEX IF NOT EXISTS idx_sa_other_det_date
  ON public.sa_other_activities(detachment_id, activity_date DESC);

ALTER TABLE public.sa_other_activities ENABLE ROW LEVEL SECURITY;

CREATE POLICY "sa_other: sa insert own" ON public.sa_other_activities
  FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "sa_other: read own or sa+" ON public.sa_other_activities
  FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "sa_other: sa update own" ON public.sa_other_activities
  FOR UPDATE TO authenticated
  USING (submitted_by = auth.uid())
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "sa_other: admin delete" ON public.sa_other_activities
  FOR DELETE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['admin'::text]
  );
