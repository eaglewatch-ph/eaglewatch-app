ALTER TABLE public.guard_uirs
  ADD COLUMN IF NOT EXISTS detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL;

ALTER TABLE public.sa_critical_incidents
  ADD COLUMN IF NOT EXISTS detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS guard_uirs_detachment_id_idx
  ON public.guard_uirs (detachment_id);
CREATE INDEX IF NOT EXISTS sa_critical_incidents_detachment_id_idx
  ON public.sa_critical_incidents (detachment_id);
