-- -------------------------------------------------------
-- sa_soundoffs  (Report 1: SA attendance)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sa_soundoffs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id         uuid        NOT NULL REFERENCES public.security_assistants(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  status        text        NOT NULL CHECK (status IN ('on_duty', 'day_off')),
  shift         text        NOT NULL CHECK (shift IN ('DS', 'NS')),
  type          text        NOT NULL CHECK (type IN ('start', 'end')),
  latitude      float8,
  longitude     float8,
  submitted_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.sa_soundoffs ENABLE ROW LEVEL SECURITY;

-- SA can insert their own
CREATE POLICY "sa_soundoffs: sa insert"
  ON public.sa_soundoffs FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

-- SA can view their own; admin/supervisor can view all
CREATE POLICY "sa_soundoffs: read own or admin"
  ON public.sa_soundoffs FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]
  );

-- -------------------------------------------------------
-- guard_soundoffs  (Report 5: Guard attendance)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_soundoffs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id      uuid        NOT NULL REFERENCES public.guards(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  store_id      uuid        REFERENCES public.stores(id) ON DELETE SET NULL,
  detachment_id uuid        REFERENCES public.detachments(id) ON DELETE SET NULL,
  shift         text        NOT NULL CHECK (shift IN ('DS', 'NS')),
  type          text        NOT NULL CHECK (type IN ('start', 'end')),
  photo_url     text,
  latitude      float8,
  longitude     float8,
  submitted_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.guard_soundoffs ENABLE ROW LEVEL SECURITY;

-- Guard can insert their own
CREATE POLICY "guard_soundoffs: guard insert"
  ON public.guard_soundoffs FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

-- Guard can view their own; admin/supervisor/SA can view all
CREATE POLICY "guard_soundoffs: read own or higher"
  ON public.guard_soundoffs FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor','sa']::text[]
  );
