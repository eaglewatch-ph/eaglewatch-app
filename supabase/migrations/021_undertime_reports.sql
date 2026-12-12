-- ================================================================
-- Migration 021: Undertime Reports
-- Mirror of duty_extensions (migration 016) for guards who rendered
-- FEWER hours than prescribed. Guard submits an "Undertime Report"
-- during end-of-duty soundoff; SA/admin reviews (pending/approved/denied).
-- ================================================================

CREATE TABLE IF NOT EXISTS public.undertime_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id         uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by     uuid NOT NULL REFERENCES auth.users(id),
  store_id         uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  detachment_id    uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  soundoff_id      uuid REFERENCES public.guard_soundoffs(id) ON DELETE SET NULL,
  work_date        date NOT NULL,
  prescribed_hours numeric(5,2) NOT NULL,
  actual_hours     numeric(5,2) NOT NULL,
  shortage_hours   numeric(5,2) NOT NULL,
  reason           text,
  relief_arrived   boolean NOT NULL DEFAULT false,
  review_status    text NOT NULL DEFAULT 'pending'
                   CHECK (review_status IN ('pending', 'approved', 'denied')),
  reviewer_id      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at      timestamptz,
  reviewer_notes   text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_undertime_guard_date ON public.undertime_reports(guard_id, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_undertime_status     ON public.undertime_reports(review_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_undertime_store      ON public.undertime_reports(store_id, work_date DESC);

ALTER TABLE public.undertime_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "undertime: guard insert" ON public.undertime_reports
  FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "undertime: read own or higher" ON public.undertime_reports
  FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "undertime: sa admin update" ON public.undertime_reports
  FOR UPDATE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  )
  WITH CHECK (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );
