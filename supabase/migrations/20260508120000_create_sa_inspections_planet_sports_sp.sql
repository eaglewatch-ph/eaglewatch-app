-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Per-client inspection table for Planet Sports (covers PS + Foot Locker +
-- Converse + New Balance + etc. — all under client "Planet Sports").
-- Schema is cloned from sa_inspections_sp; both tables stay identical for
-- now and may diverge over time as the PS form evolves separately.

CREATE TABLE public.sa_inspections_planet_sports_sp (LIKE public.sa_inspections_sp INCLUDING ALL);

-- LIKE INCLUDING ALL doesn't include foreign keys; re-create them.
ALTER TABLE public.sa_inspections_planet_sports_sp
  ADD CONSTRAINT sa_inspections_planet_sports_sp_guard_id_fkey
    FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE SET NULL,
  ADD CONSTRAINT sa_inspections_planet_sports_sp_sa_id_fkey
    FOREIGN KEY (sa_id) REFERENCES public.employees(id),
  ADD CONSTRAINT sa_inspections_planet_sports_sp_store_id_fkey
    FOREIGN KEY (store_id) REFERENCES public.detachments(id) ON DELETE SET NULL;

-- Score trigger is generic (NEW.* only); reusable as-is.
CREATE TRIGGER trg_compute_inspection_score
  BEFORE INSERT OR UPDATE ON public.sa_inspections_planet_sports_sp
  FOR EACH ROW EXECUTE FUNCTION public.compute_inspection_score();

-- Ref trigger needs a PS-specific function so the sequence is per-table
-- (otherwise PS rows would interleave with McDo seq numbers and collide).
-- Format: INS-PS-YYYY-NNN.
CREATE OR REPLACE FUNCTION public.set_planet_sports_inspection_ref()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  yr  text;
  seq int;
BEGIN
  IF NEW.inspection_ref IS NOT NULL THEN
    RETURN NEW;
  END IF;
  yr := to_char(NOW() AT TIME ZONE 'Asia/Manila', 'YYYY');
  SELECT COALESCE(MAX(
    CAST(NULLIF(split_part(inspection_ref, '-', 4), '') AS int)
  ), 0) + 1
  INTO seq
  FROM public.sa_inspections_planet_sports_sp
  WHERE inspection_ref LIKE 'INS-PS-' || yr || '-%';
  NEW.inspection_ref := 'INS-PS-' || yr || '-' || LPAD(seq::text, 3, '0');
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_set_inspection_ref
  BEFORE INSERT ON public.sa_inspections_planet_sports_sp
  FOR EACH ROW EXECUTE FUNCTION public.set_planet_sports_inspection_ref();

-- Migrate the 83 PS rows from sa_inspections_sp into the new table,
-- then delete them from the McDo table.
INSERT INTO public.sa_inspections_planet_sports_sp
SELECT * FROM public.sa_inspections_sp
WHERE store_id IN (
  SELECT d.id FROM public.detachments d
  JOIN public.clients c ON c.id = d.client_id
  WHERE c.name = 'Planet Sports'
);

DELETE FROM public.sa_inspections_sp
WHERE store_id IN (
  SELECT d.id FROM public.detachments d
  JOIN public.clients c ON c.id = d.client_id
  WHERE c.name = 'Planet Sports'
);

-- RLS — same 3 policies as sa_inspections_sp.
ALTER TABLE public.sa_inspections_planet_sports_sp ENABLE ROW LEVEL SECURITY;

CREATE POLICY "sa_inspections_planet_sports_sp: admin update"
  ON public.sa_inspections_planet_sports_sp
  FOR UPDATE TO public
  USING ((SELECT roles FROM profiles WHERE id = auth.uid()) @> ARRAY['admin'::text])
  WITH CHECK ((SELECT roles FROM profiles WHERE id = auth.uid()) @> ARRAY['admin'::text]);

CREATE POLICY "sa_inspections_planet_sports_sp: read own or higher"
  ON public.sa_inspections_planet_sports_sp
  FOR SELECT TO public
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM profiles WHERE id = auth.uid())
       && ARRAY['admin'::text, 'supervisor'::text]
  );

CREATE POLICY "sa_inspections_planet_sports_sp: sa insert"
  ON public.sa_inspections_planet_sports_sp
  FOR INSERT TO public
  WITH CHECK (submitted_by = auth.uid());

-- Per-table last-inspection RPC — mirrors last_inspection_at_detachment
-- but reads from the PS table.
CREATE OR REPLACE FUNCTION public.last_inspection_at_planet_sports_detachment(p_detachment_id uuid)
RETURNS TABLE(last_inspection_at timestamptz, last_inspection_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT submitted_at, id FROM public.sa_inspections_planet_sports_sp
  WHERE store_id = p_detachment_id ORDER BY submitted_at DESC LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.last_inspection_at_planet_sports_detachment(uuid) TO authenticated;
