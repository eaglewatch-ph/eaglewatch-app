-- Add position field to detachment_supervisors junction (e.g. "Detachment Head", "Asst.")
ALTER TABLE public.detachment_supervisors
  ADD COLUMN IF NOT EXISTS position text;
