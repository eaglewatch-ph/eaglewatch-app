-- supabase/migrations/20260604155427_employee_background_investigations.sql
--
-- Pre-employment / periodic background investigation record for a guard:
-- clearances, drug test, neighborhood check, character references, findings.

CREATE TABLE IF NOT EXISTS public.employee_background_investigations (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id            uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  nbi_clearance_date     date,
  nbi_clearance_number   text,
  nbi_expiry_date        date,
  police_clearance_date  date,
  police_clearance_number text,
  barangay_clearance_date date,
  drug_test_date         date,
  drug_test_result       text,
  neighborhood_check_done boolean NOT NULL DEFAULT false,
  neighborhood_findings  text,
  character_references    jsonb NOT NULL DEFAULT '[]'::jsonb,
  conducted_by           text,
  overall_status         text NOT NULL DEFAULT 'pending'
                           CHECK (overall_status IN ('pending','in_progress','cleared','flagged')),
  findings_summary       text,
  completed_at           date,
  attachment_url         text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  created_by             uuid REFERENCES profiles(id),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS employee_background_investigations_employee_id_idx
  ON public.employee_background_investigations(employee_id, created_at DESC);

ALTER TABLE public.employee_background_investigations ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_background_investigations TO authenticated;
GRANT ALL ON public.employee_background_investigations TO service_role;

-- is_active_user() AND-ed into every policy to match the hardened HR-file
-- subsystem (PR #160 status-gating). Writes are admin-only (mirrors
-- employee_memorandums); supervisors + accounting may read. This table holds
-- the most sensitive PII in the set (clearances, drug-test results).
CREATE POLICY ebi_select ON public.employee_background_investigations
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin','supervisor','accounting']::text[])));
CREATE POLICY ebi_insert ON public.employee_background_investigations
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
              WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin']::text[])));
CREATE POLICY ebi_update ON public.employee_background_investigations
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));
CREATE POLICY ebi_delete ON public.employee_background_investigations
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

CREATE OR REPLACE FUNCTION public.employee_background_investigations_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS employee_background_investigations_touch_updated_at_trg
  ON public.employee_background_investigations;
CREATE TRIGGER employee_background_investigations_touch_updated_at_trg
  BEFORE UPDATE ON public.employee_background_investigations
  FOR EACH ROW EXECUTE FUNCTION public.employee_background_investigations_touch_updated_at();
