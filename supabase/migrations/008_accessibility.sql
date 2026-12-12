CREATE TABLE IF NOT EXISTS public.sa_accessibility_reports (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id               uuid        NOT NULL REFERENCES public.security_assistants(id),
  submitted_by        uuid        NOT NULL REFERENCES auth.users(id),
  store_id            uuid        REFERENCES public.stores(id) ON DELETE SET NULL,
  report_type         text        NOT NULL CHECK (report_type IN ('single_post','detachment')),

  review_status       text        NOT NULL DEFAULT 'pending'
                                  CHECK (review_status IN ('pending','reviewed','approved')),
  reviewer_id         uuid        REFERENCES auth.users(id),
  reviewer_notes      text,
  reviewed_at         timestamptz,

  ramp_present        boolean     NOT NULL DEFAULT false,
  ramp_compliant      boolean     NOT NULL DEFAULT false,
  parking_present     boolean     NOT NULL DEFAULT false,
  parking_compliant   boolean     NOT NULL DEFAULT false,
  restroom_present    boolean     NOT NULL DEFAULT false,
  restroom_compliant  boolean     NOT NULL DEFAULT false,
  signage_present     boolean     NOT NULL DEFAULT false,
  signage_compliant   boolean     NOT NULL DEFAULT false,
  elevator_present    boolean     NOT NULL DEFAULT false,
  elevator_compliant  boolean     NOT NULL DEFAULT false,

  overall_rating      integer     CHECK (overall_rating BETWEEN 1 AND 10),
  observations        text,
  recommendations     text,

  photo_url           text,

  latitude            float8,
  longitude           float8,
  created_at          timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.sa_accessibility_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "accessibility: sa insert"
  ON public.sa_accessibility_reports FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "accessibility: read own or higher"
  ON public.sa_accessibility_reports FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['supervisor','admin']::text[]
  );

CREATE POLICY "accessibility: admin update"
  ON public.sa_accessibility_reports FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
