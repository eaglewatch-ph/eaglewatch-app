-- Footlocker Makati had no client_id; per user, it's part of Planet Sports.
UPDATE public.detachments
SET client_id = (SELECT id FROM public.clients WHERE name = 'Planet Sports')
WHERE name = 'Footlocker Makati' AND client_id IS NULL;

-- Per-client detachment-type inspection table for Planet Sports (mirrors the
-- SP per-client split). Schema cloned from sa_inspections_det; both tables
-- stay identical for now and may diverge as the PS form evolves separately.
CREATE TABLE public.sa_inspections_planet_sports_det (LIKE public.sa_inspections_det INCLUDING ALL);

ALTER TABLE public.sa_inspections_planet_sports_det
  ADD CONSTRAINT sa_inspections_planet_sports_det_detachment_id_fkey
    FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE SET NULL,
  ADD CONSTRAINT sa_inspections_planet_sports_det_sa_id_fkey
    FOREIGN KEY (sa_id) REFERENCES public.employees(id),
  ADD CONSTRAINT sa_inspections_planet_sports_det_submitted_by_fkey
    FOREIGN KEY (submitted_by) REFERENCES auth.users(id);

-- Migrate every det inspection whose detachment is under Planet Sports.
-- After the Footlocker Makati fix above, this catches 7 PS Metro Tacloban
-- + 2 Footlocker Makati = 9 rows.
INSERT INTO public.sa_inspections_planet_sports_det
SELECT * FROM public.sa_inspections_det
WHERE detachment_id IN (
  SELECT d.id FROM public.detachments d
  JOIN public.clients c ON c.id = d.client_id
  WHERE c.name = 'Planet Sports'
);

DELETE FROM public.sa_inspections_det
WHERE detachment_id IN (
  SELECT d.id FROM public.detachments d
  JOIN public.clients c ON c.id = d.client_id
  WHERE c.name = 'Planet Sports'
);

-- RLS — same 3 policies as sa_inspections_det.
ALTER TABLE public.sa_inspections_planet_sports_det ENABLE ROW LEVEL SECURITY;

CREATE POLICY "sa_inspections_planet_sports_det: admin update"
  ON public.sa_inspections_planet_sports_det
  FOR UPDATE TO public
  USING ((SELECT roles FROM profiles WHERE id = auth.uid()) @> ARRAY['admin'::text])
  WITH CHECK ((SELECT roles FROM profiles WHERE id = auth.uid()) @> ARRAY['admin'::text]);

CREATE POLICY "sa_inspections_planet_sports_det: read own or higher"
  ON public.sa_inspections_planet_sports_det
  FOR SELECT TO public
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM profiles WHERE id = auth.uid())
       && ARRAY['admin'::text, 'supervisor'::text]
  );

CREATE POLICY "sa_inspections_planet_sports_det: sa insert"
  ON public.sa_inspections_planet_sports_det
  FOR INSERT TO public
  WITH CHECK (submitted_by = auth.uid());
