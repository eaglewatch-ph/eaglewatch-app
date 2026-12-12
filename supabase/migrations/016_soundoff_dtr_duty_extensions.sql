-- ================================================================
-- Migration 016: Guard Sound-off & DTR Enhancements
-- ================================================================

-- 1. guard_soundoffs: make shift nullable (day_off needs no shift)
ALTER TABLE public.guard_soundoffs
  ALTER COLUMN shift DROP NOT NULL;

-- 2. guard_soundoffs: expand type constraint to include day_off
ALTER TABLE public.guard_soundoffs
  DROP CONSTRAINT guard_soundoffs_type_check;
ALTER TABLE public.guard_soundoffs
  ADD CONSTRAINT guard_soundoffs_type_check
    CHECK (type IN ('start', 'end', 'day_off'));

-- 3. guard_soundoffs: add hours_rendered column
ALTER TABLE public.guard_soundoffs
  ADD COLUMN IF NOT EXISTS hours_rendered numeric(5,2);

-- 4. dtr_entries: add new tracking columns
ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS hours_rendered numeric(5,2),
  ADD COLUMN IF NOT EXISTS is_extension   boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS confirmed_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS confirmed_at   timestamptz;

-- 5. dtr_entries: replace block-all-updates with SA-confirm policy
DROP POLICY IF EXISTS "dtr: block update" ON public.dtr_entries;
CREATE POLICY "dtr: sa confirm update" ON public.dtr_entries
  FOR UPDATE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  )
  WITH CHECK (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

-- 6. Create duty_extensions table
CREATE TABLE IF NOT EXISTS public.duty_extensions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id         uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by     uuid NOT NULL REFERENCES auth.users(id),
  store_id         uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  detachment_id    uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  soundoff_id      uuid REFERENCES public.guard_soundoffs(id) ON DELETE SET NULL,
  work_date        date NOT NULL,
  prescribed_hours numeric(5,2) NOT NULL,
  actual_hours     numeric(5,2) NOT NULL,
  extension_hours  numeric(5,2) NOT NULL,
  reason           text,
  relief_arrived   boolean NOT NULL DEFAULT false,
  review_status    text NOT NULL DEFAULT 'pending'
                   CHECK (review_status IN ('pending', 'approved', 'denied')),
  reviewer_id      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at      timestamptz,
  reviewer_notes   text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_duty_ext_guard_date ON public.duty_extensions(guard_id, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_duty_ext_status     ON public.duty_extensions(review_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_duty_ext_store      ON public.duty_extensions(store_id, work_date DESC);

ALTER TABLE public.duty_extensions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "duty_ext: guard insert" ON public.duty_extensions
  FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "duty_ext: read own or higher" ON public.duty_extensions
  FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
       && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

CREATE POLICY "duty_ext: sa admin update" ON public.duty_extensions
  FOR UPDATE TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  )
  WITH CHECK (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
    && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]
  );

-- 7. Update DTR trigger to handle day_off type and hours_rendered
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_work_date date;
BEGIN
  v_work_date := NEW.submitted_at::date;

  IF NEW.type = 'start' THEN
    INSERT INTO public.dtr_entries (guard_id, store_id, work_date, time_in, status)
    VALUES (NEW.guard_id, NEW.store_id, v_work_date, NEW.submitted_at, 'present')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in      = EXCLUDED.time_in,
      store_id     = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      confirmed_by = NULL,
      confirmed_at = NULL,
      updated_at   = now();

  ELSIF NEW.type = 'end' THEN
    INSERT INTO public.dtr_entries (
      guard_id, store_id, work_date, time_out, status,
      hours_worked, hours_rendered, is_extension
    )
    VALUES (
      NEW.guard_id, NEW.store_id, v_work_date, NEW.submitted_at, 'present',
      NULL, NEW.hours_rendered, false
    )
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = NEW.submitted_at,
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(
          EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2
        )
        ELSE NULL
      END,
      hours_rendered = NEW.hours_rendered,
      is_extension  = CASE
        WHEN NEW.hours_rendered IS NOT NULL
          AND public.dtr_entries.time_in IS NOT NULL
        THEN NEW.hours_rendered > (
          ROUND(
            EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2
          ) + 0.5
        )
        ELSE false
      END,
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF NEW.type = 'day_off' THEN
    INSERT INTO public.dtr_entries (guard_id, store_id, work_date, status, hours_worked)
    VALUES (NEW.guard_id, NEW.store_id, v_work_date, 'day_off', 0)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status        = 'day_off',
      time_in       = NULL,
      time_out      = NULL,
      hours_worked  = 0,
      hours_rendered = NULL,
      is_extension  = false,
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();
  END IF;

  RETURN NEW;
END;
$$;
