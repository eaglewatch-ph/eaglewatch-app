-- screening_criteria: per client-default OR per detachment-override screening rules.
-- Resolution (app-side): detachment row overrides client row, field-by-field.
-- Pattern mirrors 20260604155427_employee_background_investigations.sql (RLS + GRANTs).

CREATE TABLE IF NOT EXISTS public.screening_criteria (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid REFERENCES public.clients(id)     ON DELETE CASCADE,
  detachment_id uuid REFERENCES public.detachments(id) ON DELETE CASCADE,
  min_age       integer      CHECK (min_age IS NULL OR min_age BETWEEN 0 AND 100),
  max_age       integer      CHECK (max_age IS NULL OR max_age BETWEEN 0 AND 100),
  min_height_cm numeric(5,2) CHECK (min_height_cm IS NULL OR (min_height_cm > 0 AND min_height_cm <= 300)),
  min_education text,
  extra         jsonb        NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz  NOT NULL DEFAULT now(),
  updated_at    timestamptz  NOT NULL DEFAULT now(),
  -- exactly one scope owner
  CONSTRAINT screening_criteria_one_scope CHECK ((client_id IS NULL) <> (detachment_id IS NULL)),
  -- min must not exceed max when both present
  CONSTRAINT screening_criteria_age_order CHECK (min_age IS NULL OR max_age IS NULL OR min_age <= max_age)
);

-- at most one row per client and per detachment
CREATE UNIQUE INDEX IF NOT EXISTS screening_criteria_client_uniq
  ON public.screening_criteria(client_id) WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS screening_criteria_detachment_uniq
  ON public.screening_criteria(detachment_id) WHERE detachment_id IS NOT NULL;

ALTER TABLE public.screening_criteria ENABLE ROW LEVEL SECURITY;

-- post-2026-10-30 GRANT rule
GRANT SELECT, INSERT, UPDATE, DELETE ON public.screening_criteria TO authenticated;
GRANT ALL ON public.screening_criteria TO service_role;

-- read: any active user (Placement Finder / Fit engine consumers across HR)
CREATE POLICY screening_criteria_select ON public.screening_criteria
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()));

-- write: admins only
CREATE POLICY screening_criteria_insert ON public.screening_criteria
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY screening_criteria_update ON public.screening_criteria
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY screening_criteria_delete ON public.screening_criteria
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));
