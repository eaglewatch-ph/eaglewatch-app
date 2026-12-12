-- Add new Basic Info fields to detachments
ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS address_1         text,
  ADD COLUMN IF NOT EXISTS address_2         text,
  ADD COLUMN IF NOT EXISTS photo_url         text,
  ADD COLUMN IF NOT EXISTS contact_number    text,
  ADD COLUMN IF NOT EXISTS shift_cutoff_time time,
  ADD COLUMN IF NOT EXISTS start_date        date,
  ADD COLUMN IF NOT EXISTS end_date          date,
  ADD COLUMN IF NOT EXISTS map_embed_url     text;

-- Junction table: detachment ↔ assigned supervisor/SA (many-to-many)
CREATE TABLE IF NOT EXISTS public.detachment_supervisors (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid        NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  employee_id   uuid        NOT NULL REFERENCES public.employees(id)   ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE(detachment_id, employee_id)
);

ALTER TABLE public.detachment_supervisors ENABLE ROW LEVEL SECURITY;

CREATE POLICY "detachment_supervisors: authenticated read"
  ON public.detachment_supervisors FOR SELECT TO authenticated USING (true);

CREATE POLICY "detachment_supervisors: admin write"
  ON public.detachment_supervisors FOR ALL TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
