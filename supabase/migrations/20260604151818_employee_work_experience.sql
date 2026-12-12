-- supabase/migrations/20260604151818_employee_work_experience.sql
--
-- Prior/external employment history for a guard (jobs held before or outside
-- Eagle Watch). Distinct from employee_employment_episodes (internal tenure).
-- Admin-managed HR-file data; supervisors + accounting may read.

CREATE TABLE IF NOT EXISTS public.employee_work_experience (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id         uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  employer_name       text NOT NULL,
  position_title      text,
  location            text,
  start_date          date,
  end_date            date,
  is_security_related boolean NOT NULL DEFAULT false,
  reason_for_leaving  text,
  responsibilities    text,
  attachment_url      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid REFERENCES profiles(id),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS employee_work_experience_employee_id_idx
  ON public.employee_work_experience(employee_id, start_date DESC);

ALTER TABLE public.employee_work_experience ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_work_experience TO authenticated;
GRANT ALL ON public.employee_work_experience TO service_role;

-- is_active_user() AND-ed into every policy to match the hardened HR-file
-- subsystem (PR #160 status-gating): an inactive-but-valid-JWT account is
-- denied at the DB. Writes are admin-only (mirrors employee_memorandums).
CREATE POLICY employee_work_experience_select ON public.employee_work_experience
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin','supervisor','accounting']::text[])));

CREATE POLICY employee_work_experience_insert ON public.employee_work_experience
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
              WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY employee_work_experience_update ON public.employee_work_experience
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY employee_work_experience_delete ON public.employee_work_experience
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

CREATE OR REPLACE FUNCTION public.employee_work_experience_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS employee_work_experience_touch_updated_at_trg
  ON public.employee_work_experience;
CREATE TRIGGER employee_work_experience_touch_updated_at_trg
  BEFORE UPDATE ON public.employee_work_experience
  FOR EACH ROW EXECUTE FUNCTION public.employee_work_experience_touch_updated_at();
