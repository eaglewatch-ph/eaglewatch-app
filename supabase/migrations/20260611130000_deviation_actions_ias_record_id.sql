-- Link a flagged deviation to the IAS form filed from it. NULL = still awaiting filing.
ALTER TABLE public.deviation_actions
  ADD COLUMN IF NOT EXISTS ias_record_id uuid REFERENCES public.ias_records(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS deviation_actions_ias_record_id_idx
  ON public.deviation_actions (ias_record_id);
