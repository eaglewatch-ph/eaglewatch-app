-- -------------------------------------------------------
-- sa_critical_incidents  (Report 4)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sa_critical_incidents (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id             uuid        NOT NULL REFERENCES public.security_assistants(id),
  submitted_by      uuid        NOT NULL REFERENCES auth.users(id),
  store_id          uuid        REFERENCES public.stores(id) ON DELETE SET NULL,

  review_status     text        NOT NULL DEFAULT 'pending'
                                CHECK (review_status IN ('pending','reviewed','approved')),
  reviewer_id       uuid        REFERENCES auth.users(id),
  reviewer_notes    text,
  reviewed_at       timestamptz,
  approved_by       uuid        REFERENCES auth.users(id),
  approved_at       timestamptz,

  -- Incident details
  risk_category     text        NOT NULL
                                CHECK (risk_category IN ('blue','red','orange','green')),
  incident_date     timestamptz NOT NULL,

  -- 5 W's
  who_text          text,
  what_text         text,
  when_text         text,
  where_text        text,
  why_text          text,

  -- Follow-up
  actions_taken     text,
  agency_notified   boolean     NOT NULL DEFAULT false,
  guard_controllable boolean    NOT NULL DEFAULT false,

  -- Photos (Supabase Storage paths)
  photo_urls        text[]      NOT NULL DEFAULT '{}',

  -- Email recipients captured at submit time
  email_recipients  text,

  -- GPS
  latitude          float8,
  longitude         float8,

  created_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.sa_critical_incidents ENABLE ROW LEVEL SECURITY;

CREATE POLICY "sa_critical_incidents: sa insert"
  ON public.sa_critical_incidents FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "sa_critical_incidents: read own or higher"
  ON public.sa_critical_incidents FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]
  );

CREATE POLICY "sa_critical_incidents: admin update"
  ON public.sa_critical_incidents FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- guard_uirs  (Report 6: Guard Unusual Incident Report)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_uirs (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id          uuid        NOT NULL REFERENCES public.guards(id),
  submitted_by      uuid        NOT NULL REFERENCES auth.users(id),
  store_id          uuid        REFERENCES public.stores(id) ON DELETE SET NULL,

  review_status     text        NOT NULL DEFAULT 'pending'
                                CHECK (review_status IN ('pending','reviewed','approved')),
  reviewer_id       uuid        REFERENCES auth.users(id),
  reviewer_notes    text,
  reviewed_at       timestamptz,

  -- Incident
  incident_date     timestamptz NOT NULL,
  incident_type     text,
  description       text,
  actions_taken     text,

  -- Photo
  photo_url         text,

  -- GPS
  latitude          float8,
  longitude         float8,

  created_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.guard_uirs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "guard_uirs: guard insert"
  ON public.guard_uirs FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "guard_uirs: read own or higher"
  ON public.guard_uirs FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

CREATE POLICY "guard_uirs: sa admin update"
  ON public.guard_uirs FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]);
