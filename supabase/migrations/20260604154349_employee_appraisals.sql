-- supabase/migrations/20260604154349_employee_appraisals.sql
--
-- Periodic performance appraisals for a guard. Admin-managed; supervisors +
-- accounting may read. criteria_scores is a free-form {dimension: 1..5} map.

CREATE TABLE IF NOT EXISTS public.employee_appraisals (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id          uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  period_start         date NOT NULL,
  period_end           date NOT NULL,
  appraiser_id         uuid REFERENCES profiles(id),
  appraiser_name       text,
  overall_rating       numeric(3,2),
  criteria_scores      jsonb NOT NULL DEFAULT '{}'::jsonb,
  strengths            text,
  areas_for_improvement text,
  recommendation       text CHECK (recommendation IS NULL OR recommendation IN ('retain','promote','retrain','separate')),
  attachment_url       text,
  acknowledged_at      date,
  created_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid REFERENCES profiles(id),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS employee_appraisals_employee_id_idx
  ON public.employee_appraisals(employee_id, period_end DESC);

ALTER TABLE public.employee_appraisals ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_appraisals TO authenticated;
GRANT ALL ON public.employee_appraisals TO service_role;

-- is_active_user() AND-ed into every policy to match the hardened HR-file
-- subsystem (PR #160 status-gating). Writes are admin-only (mirrors
-- employee_memorandums); supervisors + accounting may read.
CREATE POLICY employee_appraisals_select ON public.employee_appraisals
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin','supervisor','accounting']::text[])));
CREATE POLICY employee_appraisals_insert ON public.employee_appraisals
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
              WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin']::text[])));
CREATE POLICY employee_appraisals_update ON public.employee_appraisals
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));
CREATE POLICY employee_appraisals_delete ON public.employee_appraisals
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

CREATE OR REPLACE FUNCTION public.employee_appraisals_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS employee_appraisals_touch_updated_at_trg ON public.employee_appraisals;
CREATE TRIGGER employee_appraisals_touch_updated_at_trg
  BEFORE UPDATE ON public.employee_appraisals
  FOR EACH ROW EXECUTE FUNCTION public.employee_appraisals_touch_updated_at();
