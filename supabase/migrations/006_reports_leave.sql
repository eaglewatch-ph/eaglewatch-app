-- -------------------------------------------------------
-- leave_applications  (Report 9)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.leave_applications (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id        uuid        NOT NULL REFERENCES public.guards(id),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),
  store_id        uuid        REFERENCES public.stores(id) ON DELETE SET NULL,

  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','reviewed','approved','rejected')),
  reviewer_id     uuid        REFERENCES auth.users(id),
  reviewer_notes  text,
  reviewed_at     timestamptz,

  leave_type      text        NOT NULL CHECK (leave_type IN ('emergency','sick')),
  leave_start     date        NOT NULL,
  leave_end       date        NOT NULL,
  reason          text,

  contact_person  text,
  contact_number  text,
  contact_address text,

  doctor_name     text,
  clinic_hospital text,
  diagnosis       text,

  fit_to_work     boolean     NOT NULL DEFAULT false,

  latitude        float8,
  longitude       float8,

  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.leave_applications ENABLE ROW LEVEL SECURITY;

CREATE POLICY "leave_applications: insert"
  ON public.leave_applications FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "leave_applications: read own or higher"
  ON public.leave_applications FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "leave_applications: supervisor admin update"
  ON public.leave_applications FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['supervisor','admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['supervisor','admin']::text[]);

-- -------------------------------------------------------
-- leave_3rd_day_status  (Report 10)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.leave_3rd_day_status (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id        uuid        NOT NULL REFERENCES public.guards(id),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),

  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','acknowledged')),
  reviewer_id     uuid        REFERENCES auth.users(id),
  reviewed_at     timestamptz,

  leave_type      text        NOT NULL CHECK (leave_type IN ('emergency','sick')),
  report_date     date        NOT NULL,
  condition_update text,
  expected_return date,

  latitude        float8,
  longitude       float8,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.leave_3rd_day_status ENABLE ROW LEVEL SECURITY;

CREATE POLICY "leave_3rd_day: insert"
  ON public.leave_3rd_day_status FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "leave_3rd_day: read own or higher"
  ON public.leave_3rd_day_status FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "leave_3rd_day: sa admin update"
  ON public.leave_3rd_day_status FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]);

-- -------------------------------------------------------
-- back_to_duty_requests  (Report 11)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.back_to_duty_requests (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id        uuid        NOT NULL REFERENCES public.guards(id),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),

  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','acknowledged')),
  reviewer_id     uuid        REFERENCES auth.users(id),
  reviewed_at     timestamptz,

  return_date     date        NOT NULL,
  clearance_note  text,
  fit_to_work     boolean     NOT NULL DEFAULT true,

  latitude        float8,
  longitude       float8,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.back_to_duty_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY "back_to_duty: insert"
  ON public.back_to_duty_requests FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "back_to_duty: read own or higher"
  ON public.back_to_duty_requests FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "back_to_duty: sa admin update"
  ON public.back_to_duty_requests FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]);

-- -------------------------------------------------------
-- beyond_12_hours  (Report 12)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.beyond_12_hours (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id        uuid        NOT NULL REFERENCES public.guards(id),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),
  store_id        uuid        REFERENCES public.stores(id) ON DELETE SET NULL,

  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','acknowledged')),
  reviewer_id     uuid        REFERENCES auth.users(id),
  reviewed_at     timestamptz,

  report_type     text        NOT NULL CHECK (report_type IN ('beyond_12_hours','unmanned_post')),
  incident_date   date        NOT NULL,
  start_time      time,
  end_time        time,
  reason          text,

  latitude        float8,
  longitude       float8,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.beyond_12_hours ENABLE ROW LEVEL SECURITY;

CREATE POLICY "beyond_12: insert"
  ON public.beyond_12_hours FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "beyond_12: read own or higher"
  ON public.beyond_12_hours FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "beyond_12: sa admin update"
  ON public.beyond_12_hours FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]);
