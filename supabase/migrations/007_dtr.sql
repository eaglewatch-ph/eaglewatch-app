-- -------------------------------------------------------
-- dtr_entries: one row per guard per day
-- Auto-populated by trigger on guard_soundoffs insert.
-- 'start' soundoff sets time_in; 'end' soundoff sets time_out + hours_worked.
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.dtr_entries (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id      uuid        NOT NULL REFERENCES public.guards(id),
  store_id      uuid        REFERENCES public.stores(id) ON DELETE SET NULL,
  work_date     date        NOT NULL,

  time_in       timestamptz,
  time_out      timestamptz,
  hours_worked  numeric(5,2),

  status        text        NOT NULL DEFAULT 'present'
                            CHECK (status IN ('present','absent','day_off','leave','holiday')),

  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  UNIQUE(guard_id, work_date)
);

ALTER TABLE public.dtr_entries ENABLE ROW LEVEL SECURITY;

-- Guards see own; SA/supervisor/admin see all
CREATE POLICY "dtr: select own or higher"
  ON public.dtr_entries FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.guards WHERE id = guard_id AND user_id = auth.uid())
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','supervisor','admin']::text[]
  );

-- Block direct user writes; only the SECURITY DEFINER trigger mutates this table
CREATE POLICY "dtr: block insert" ON public.dtr_entries FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY "dtr: block update" ON public.dtr_entries FOR UPDATE TO authenticated USING (false);

-- -------------------------------------------------------
-- Trigger: upsert dtr_entries when a guard_soundoff is inserted
-- -------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_soundoff()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_work_date   date;
  v_existing    public.dtr_entries%ROWTYPE;
BEGIN
  v_work_date := NEW.submitted_at::date;

  SELECT * INTO v_existing
  FROM public.dtr_entries
  WHERE guard_id = NEW.guard_id AND work_date = v_work_date;

  IF NEW.type = 'start' THEN
    -- Set time_in (create row or update existing with new time_in)
    INSERT INTO public.dtr_entries (
      guard_id, store_id, work_date, time_in, status
    ) VALUES (
      NEW.guard_id, NEW.store_id, v_work_date, NEW.submitted_at, 'present'
    )
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in    = EXCLUDED.time_in,
      store_id   = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      updated_at = now();
  ELSE
    -- 'end' soundoff: set time_out, compute hours if time_in exists
    INSERT INTO public.dtr_entries (
      guard_id, store_id, work_date, time_out, status,
      hours_worked
    ) VALUES (
      NEW.guard_id, NEW.store_id, v_work_date, NEW.submitted_at, 'present',
      NULL
    )
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out     = EXCLUDED.time_out,
      hours_worked = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(EXTRACT(EPOCH FROM (NEW.submitted_at - public.dtr_entries.time_in)) / 3600.0, 2)
        ELSE NULL
      END,
      updated_at   = now();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_upsert_dtr ON public.guard_soundoffs;

CREATE TRIGGER trg_upsert_dtr
  AFTER INSERT ON public.guard_soundoffs
  FOR EACH ROW EXECUTE FUNCTION public.upsert_dtr_from_soundoff();
