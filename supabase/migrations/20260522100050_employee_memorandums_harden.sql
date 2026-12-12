-- supabase/migrations/20260522100050_employee_memorandums_harden.sql
--
-- Same-day hardening of the employee_memorandums table:
--
--   I1: Adds WITH CHECK to the UPDATE policy so admins cannot rewrite
--       employee_id / issued_by on existing rows. Mirrors the
--       USING/WITH CHECK pairing used elsewhere (e.g. sa_soundoffs,
--       perf_sweep_consolidate_permissive_policies).
--
--   I2: Installs a BEFORE UPDATE touch trigger to keep updated_at fresh
--       without relying on the server action layer to set it. Mirrors
--       the idof_entries / detachment_posts / dar_relief_coverage /
--       dar_handover_notes touch-trigger pattern from PR #24.

-- I1: add WITH CHECK to the UPDATE policy
ALTER POLICY employee_memorandums_update ON employee_memorandums
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );

-- I2: touch trigger to keep updated_at fresh
CREATE OR REPLACE FUNCTION public.employee_memorandums_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS employee_memorandums_touch_updated_at_trg
  ON public.employee_memorandums;

CREATE TRIGGER employee_memorandums_touch_updated_at_trg
  BEFORE UPDATE ON public.employee_memorandums
  FOR EACH ROW EXECUTE FUNCTION public.employee_memorandums_touch_updated_at();
