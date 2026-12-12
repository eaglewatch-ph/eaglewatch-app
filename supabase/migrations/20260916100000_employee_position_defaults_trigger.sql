-- Fill `position` / `employment_type` on INSERT when the caller leaves them blank.
--
-- Why a trigger and not a patch at each insert site: there are four live insert
-- paths (the reseed RPC `_reseed_employees_run`, the admin create form, and the
-- two office-staff auto-provision call sites) and the one that matters most --
-- the weekly guards-profiling roster import -- runs INSIDE a 38 KB plpgsql
-- function. `CREATE OR REPLACE` on that function to add two columns means
-- restating the whole body, and a restatement that forgets a `SET` silently
-- drops it (that function carries search_path AND statement_timeout=600s).
-- A BEFORE INSERT trigger fixes every path at once, including paths that do not
-- exist yet, at a fraction of the risk. Same shape as the existing
-- `trg_employees_sync_full_name` canonical-name trigger on this table.
--
-- The default is keyed off `employee_type`, NOT a blanket 'Security Guard'.
-- Position is load-bearing for role -- employee-form-parse.ts recomputes
-- `employee_type` from it on every save via employeeTypeFromPosition -- so
-- stamping 'Security Guard' onto a row inserted as a supervisor would
-- manufacture exactly the mismatch this PR exists to remove: the person would
-- be silently demoted to guard the first time anyone opened their profile.
-- These are the same defaults the 2026-09-15 backfill applied to the existing
-- roster, so a row inserted tomorrow lands where a row inserted yesterday did.
--
-- Office rows are deliberately left alone on `position`: both office insert
-- paths (buildOfficeStaffInsert and its mirrored backfill script) always supply
-- a real title (Administrator / Department Manager / Super Admin), and there is
-- no sensible generic office default to invent.
--
-- Only blank values are touched. A caller that supplies either field keeps it.

CREATE OR REPLACE FUNCTION public.employee_default_position_and_employment_type()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.position IS NULL OR btrim(NEW.position) = '' THEN
    NEW.position := CASE NEW.employee_type
                      WHEN 'guard'      THEN 'Security Guard'
                      WHEN 'supervisor' THEN 'Supervisor'
                      WHEN 'sa'         THEN 'Security Assistant'
                      ELSE NULL          -- 'office': callers always supply one
                    END;
  END IF;

  IF NEW.employment_type IS NULL OR btrim(NEW.employment_type) = '' THEN
    NEW.employment_type := CASE WHEN NEW.employee_type = 'office'
                                THEN 'office_employee'
                                ELSE 'field_employee' END;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.employee_default_position_and_employment_type() IS
  'BEFORE INSERT on employees: fills a blank position/employment_type from employee_type, so no insert path (notably the weekly roster-import RPC) can create a record that fails the employee form''s required-field check or gets misclassified by employeeTypeFromPosition''s fallback on the next save.';

DROP TRIGGER IF EXISTS trg_employees_default_position ON public.employees;
CREATE TRIGGER trg_employees_default_position
  BEFORE INSERT ON public.employees
  FOR EACH ROW
  EXECUTE FUNCTION public.employee_default_position_and_employment_type();
