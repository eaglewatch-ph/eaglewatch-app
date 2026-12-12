-- ================================================================
-- Migration 023: Unmanned Post Reviews
-- Approve/deny workflow for (detachment, date, shift) unmanned-post gaps.
-- Gaps themselves are computed live from idof_entries vs dtr_entries;
-- this table only stores the review outcome keyed by the same triple.
-- ================================================================

CREATE TABLE IF NOT EXISTS public.unmanned_post_reviews (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  work_date      date NOT NULL,
  shift          text NOT NULL CHECK (shift IN ('DS','NS')),
  review_status  text NOT NULL DEFAULT 'pending'
                 CHECK (review_status IN ('pending', 'approved', 'denied')),
  reviewer_id    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at    timestamptz,
  reviewer_notes text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, work_date, shift)
);

CREATE INDEX IF NOT EXISTS idx_unmanned_reviews_det_date
  ON public.unmanned_post_reviews(detachment_id, work_date DESC);

ALTER TABLE public.unmanned_post_reviews ENABLE ROW LEVEL SECURITY;

CREATE POLICY "unmanned_reviews: read sa+" ON public.unmanned_post_reviews
  FOR SELECT TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "unmanned_reviews: insert sa+" ON public.unmanned_post_reviews
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "unmanned_reviews: update sa+" ON public.unmanned_post_reviews
  FOR UPDATE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  )
  WITH CHECK (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );
