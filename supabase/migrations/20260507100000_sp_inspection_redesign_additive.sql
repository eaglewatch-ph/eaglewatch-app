-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- McDo SP inspection redesign — additive columns + RPC. All new columns nullable
-- so existing form code keeps working until the form rewrite ships.
ALTER TABLE public.sa_inspections_sp
  ADD COLUMN IF NOT EXISTS guard_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS time_since_last_activity_mins integer,
  ADD COLUMN IF NOT EXISTS travel_time text,
  ADD COLUMN IF NOT EXISTS time_spent_inside text,
  ADD COLUMN IF NOT EXISTS uniform_hygiene_deviations jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS travel_paths_completed_count integer,
  ADD COLUMN IF NOT EXISTS health_declaration_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS opening_closing_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS logbook_rating integer CHECK (logbook_rating BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS generator_set_ok boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cctv_defective_count integer,
  ADD COLUMN IF NOT EXISTS dvr_defective_count integer,
  ADD COLUMN IF NOT EXISTS drive_thru_present boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS drive_thru_checked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS rm_mic_name text,
  ADD COLUMN IF NOT EXISTS rm_mic_contact text,
  ADD COLUMN IF NOT EXISTS attendance_rating integer CHECK (attendance_rating BETWEEN 1 AND 5);

CREATE INDEX IF NOT EXISTS idx_sa_inspections_sp_store_submitted
  ON public.sa_inspections_sp(store_id, submitted_at DESC);

CREATE OR REPLACE FUNCTION public.last_inspection_at_detachment(p_detachment_id uuid)
RETURNS TABLE(last_inspection_at timestamptz, last_inspection_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT submitted_at, id FROM public.sa_inspections_sp
  WHERE store_id = p_detachment_id ORDER BY submitted_at DESC LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.last_inspection_at_detachment(uuid) TO authenticated;
