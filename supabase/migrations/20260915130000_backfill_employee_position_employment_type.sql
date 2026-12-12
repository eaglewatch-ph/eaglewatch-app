-- Backfill the two employee fields that are blank on nearly the whole roster:
-- `employment_type` (11,307 / 11,345 null) and `position` (11,295 / 11,345 null).
--
-- Both fields are `required` on the employee form, so every existing record
-- with a blank one fails validation the moment anyone opens and saves it --
-- and because the fields sit on a tab that may be collapsed, the failure is
-- invisible. Backfilling them with the correct operational default clears
-- that for the entire roster.
--
-- Defaults (owner decision 2026-09-15):
--   employment_type -> 'field_employee', EXCEPT admin personnel
--                      (employee_type = 'office') which get 'office_employee'.
--   position        -> keyed off employee_type, NOT a blanket 'Security Guard':
--                        guard      -> 'Security Guard'
--                        supervisor -> 'Supervisor'
--                        sa         -> 'Security Assistant'
--                      A blanket 'Security Guard' would be wrong for the 226
--                      supervisors (194 of them actively assigned to a
--                      detachment) and 6 SAs in the blank set, and actively
--                      harmful: employee-form-parse.ts always recomputes
--                      `employee_type` from Position on save
--                      (employeeTypeFromPosition), so those 232 people would
--                      be silently demoted to plain guards the next time an
--                      admin saved their profile.
--
-- Only NULL / empty values are touched -- every row that already carries a
-- value keeps it. No replay guard needed: this is not prod-keyed (no hardcoded
-- ids, no "expected exactly N" assertion), so a CI replay from zero simply
-- matches 0 rows and no-ops.

-- Reversible: snapshot the two columns for every row we are about to change.
-- table-grant-ok: employees_position_enrollment_backup_20260915 — a rollback
-- snapshot in the `backups` schema. It is read only by an operator restoring
-- the change (service_role / SQL console); no client code touches it and
-- PostgREST must not expose a full copy of the roster.
CREATE TABLE IF NOT EXISTS backups.employees_position_enrollment_backup_20260915 AS
SELECT id, full_name, guard_code, employee_type, position, employment_type
FROM public.employees
WHERE position IS NULL OR btrim(position) = ''
   OR employment_type IS NULL OR btrim(employment_type) = '';

UPDATE public.employees
SET employment_type = CASE WHEN employee_type = 'office'
                           THEN 'office_employee'
                           ELSE 'field_employee' END
WHERE employment_type IS NULL OR btrim(employment_type) = '';

UPDATE public.employees
SET position = CASE employee_type
                 WHEN 'guard'      THEN 'Security Guard'
                 WHEN 'supervisor' THEN 'Supervisor'
                 WHEN 'sa'         THEN 'Security Assistant'
               END
WHERE (position IS NULL OR btrim(position) = '')
  AND employee_type IN ('guard', 'supervisor', 'sa');
