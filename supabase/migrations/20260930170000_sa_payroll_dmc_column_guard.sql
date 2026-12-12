-- SA payroll: no signed-in session may change a payroll DMC directly.
--
-- WHY. Every SA account carries the `supervisor` role (computeRolesForEmployeeType
-- in lib/roles.ts → ['guard','supervisor','sa']), and the live policies on
-- sa_payroll_dmcs restrict WHICH ROW, never WHICH COLUMNS, with supervisor in the
-- elevated arm. So any SA session could, straight through PostgREST (and through
-- the Approval queue, whose gate also admitted supervisors), approve its own or
-- another SA's DMC, rewrite hours, or stamp submitted_at — confirmed on prod
-- 2026-09-30, before any DMC had been reviewed. Owner decision 2026-09-30: only
-- admins with SA-payroll edit access decide, never on their own DMC.
--
-- WHY SERVER-ONLY. That rule needs the admin tier, the reports-admin
-- classification (admin_section_restrictions, evaluated in app code) and the
-- caller's own employee record. Rather than re-implement classification in SQL,
-- every change to an existing DMC now goes through a server action that checks
-- all three and writes with the service role; the database simply refuses every
-- `authenticated` UPDATE. A session may still INSERT a blank draft
-- (ensureSaPayrollDmc) — RLS decides whose.
--
-- PATTERN. Branch on request.jwt.claims->>'role' (as 20260530010200 does), never
-- current_user. Only `authenticated` is restricted; service_role and no-JWT
-- callers (postgres / migrations) pass. SECURITY INVOKER: the function reads no
-- table, so it needs no elevated rights. Whole-row comparison: a column added
-- later is protected by default, and a no-op UPDATE stays harmless.

CREATE OR REPLACE FUNCTION public.enforce_sa_payroll_dmc_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.review_status = 'pending'
    AND NEW.submitted_at   IS NULL
    AND NEW.reviewer_id    IS NULL
    AND NEW.reviewed_at    IS NULL
    AND NEW.reviewer_notes IS NULL
    AND NEW.total_mcdo_hours      = 0
    AND NEW.total_operation_hours = 0
    AND NEW.total_admin_hours     = 0 THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Only a blank payroll DMC can be started here; submission and review happen in the app.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Payroll DMCs can only be changed through the app (Submit, or an admin review); direct edits are not allowed.'
    USING ERRCODE = '42501';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_payroll_dmc_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sa_payroll_dmcs_column_guard ON public.sa_payroll_dmcs;
CREATE TRIGGER trg_sa_payroll_dmcs_column_guard
  BEFORE INSERT OR UPDATE ON public.sa_payroll_dmcs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_payroll_dmc_columns();
