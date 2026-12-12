-- Reconcile `employees.position` with the detachment-roster vocabulary, and
-- repair the rows whose stored position disagrees with their employee_type.
--
-- Background. The 2026-09-15 backfill
-- (20260915130000_backfill_employee_position_employment_type.sql) filled every
-- blank position, keyed off employee_type. That was right for guards but blunt
-- for supervisors: all 226 of them got the generic 'Supervisor', even though
-- 199 hold a SPECIFIC title on a detachment roster. This migration restores
-- that accuracy now that both tables speak one vocabulary.
--
-- The two vocabularies, before this PR:
--   detachment_supervisors.position -> the `Position` union in
--     lib/allowance/types.ts (also the DB CHECK on
--     training_curriculum_assignments): Detachment Commander / Assistant
--     Detachment Commander / Supervisor / Supervisor Reliever / Safety Marshal
--     / CCTV / Security Assistant.
--   employees.position -> a near-copy that wrote 'Asst. Detachment Commander',
--     had no 'Supervisor Reliever' at all, and no office titles.
-- `Position` is now canonical on both sides, so the roster title IS the
-- employee position and the mapping below is a straight copy.
--
-- Everything here is SET-BASED (no hardcoded ids, no "expected exactly N"
-- assertion), so a CI replay from zero matches nothing and no-ops. That is why
-- there is no replay guard: there is no assertion that could fire off-prod.

-- ---------------------------------------------------------------------------
-- Reversible: snapshot every row this migration can touch, before touching it.
-- ---------------------------------------------------------------------------
-- table-grant-ok: employees_position_reconcile_20260916 — a rollback snapshot in
-- the `backups` schema, read only by an operator restoring the change. No
-- client code touches it and PostgREST must not expose a roster copy.
CREATE TABLE IF NOT EXISTS backups.employees_position_reconcile_20260916 AS
SELECT e.id, e.full_name, e.guard_code, e.employee_type, e.position, e.employment_type
FROM public.employees e
WHERE e.id IN (SELECT employee_id FROM public.detachment_supervisors WHERE employee_id IS NOT NULL)
   OR e.position IN ('Detachment Head', 'Asst. Detachment Commander')
   OR (e.employee_type = 'office' AND e.employment_type IS DISTINCT FROM 'office_employee');

-- ---------------------------------------------------------------------------
-- 1. Retire the two spellings that exist in no vocabulary.
--    'Asst. Detachment Commander' currently has 0 rows in production -- it was
--    only ever in the dropdown -- but a row could have been written between
--    then and this migration, so it is collapsed rather than assumed absent.
--    'Detachment Head' is one legacy row (a demo supervisor).
-- ---------------------------------------------------------------------------
UPDATE public.employees
SET position = 'Assistant Detachment Commander'
WHERE position = 'Asst. Detachment Commander';

UPDATE public.employees
SET position = 'Detachment Commander'
WHERE position = 'Detachment Head';

-- ---------------------------------------------------------------------------
-- 2. Give every detachment-roster member their real title.
--
--    Scope: only rows whose position is blank or GENERIC ('Security Guard' /
--    'Supervisor'). A position an admin already set to a specific title is
--    never overwritten -- this repairs the backfill's flattening, it does not
--    re-assert authority over the column.
--
--    A person covering several sites can hold several titles (one does today:
--    Detachment Commander at one site, Security Assistant at another). The
--    highest rank in the canonical command hierarchy wins, mirroring
--    pickSupervisoryTitle() in lib/employees.ts and POSITION_ORDER in
--    lib/allowance/types.ts. Keep the two orderings in step.
-- ---------------------------------------------------------------------------
WITH ranked AS (
  SELECT DISTINCT ON (ds.employee_id)
         ds.employee_id,
         ds.position
  FROM public.detachment_supervisors ds
  WHERE ds.employee_id IS NOT NULL
    AND ds.position IS NOT NULL
    AND btrim(ds.position) <> ''
  ORDER BY ds.employee_id,
           CASE ds.position
             WHEN 'Detachment Commander'           THEN 0
             WHEN 'Assistant Detachment Commander' THEN 1
             WHEN 'Supervisor'                     THEN 2
             WHEN 'Supervisor Reliever'            THEN 3
             WHEN 'Safety Marshal'                 THEN 4
             WHEN 'CCTV'                           THEN 5
             WHEN 'Security Assistant'             THEN 6
             ELSE 99
           END,
           ds.position
)
UPDATE public.employees e
SET position = r.position
FROM ranked r
WHERE e.id = r.employee_id
  AND (e.position IS NULL OR btrim(e.position) = ''
       OR e.position IN ('Security Guard', 'Supervisor'))
  AND e.position IS DISTINCT FROM r.position;

-- ---------------------------------------------------------------------------
-- 3. Re-derive employee_type from the (now correct) position.
--
--    This is the whole point of the exercise: the app recomputes employee_type
--    from position on every save, so a row whose two columns disagree is a
--    silent reclassification waiting to happen. Doing it here means the DB
--    already holds what the next save would compute -- opening a profile
--    changes nothing.
--
--    Mirrors POSITION_TO_TYPE in lib/employees.ts. Support roles (Safety
--    Marshal / CCTV) map to 'guard' by design: they are guard-level staff who
--    hold a named post, and they stay assignable to a detachment by JOB TITLE
--    (see lib/detachments/assignable-employees.ts), not by employee_type.
-- ---------------------------------------------------------------------------
UPDATE public.employees e
SET employee_type = t.expected
FROM (
  SELECT id,
         CASE position
           WHEN 'Security Guard'                 THEN 'guard'
           WHEN 'Reliever'                       THEN 'guard'
           WHEN 'Safety Marshal'                 THEN 'guard'
           WHEN 'CCTV'                           THEN 'guard'
           WHEN 'Detachment Commander'           THEN 'supervisor'
           WHEN 'Assistant Detachment Commander' THEN 'supervisor'
           WHEN 'Supervisor'                     THEN 'supervisor'
           WHEN 'Supervisor Reliever'            THEN 'supervisor'
           WHEN 'Security Assistant'             THEN 'sa'
           WHEN 'Administrator'                  THEN 'office'
           WHEN 'Department Manager'             THEN 'office'
           WHEN 'Super Admin'                    THEN 'office'
           WHEN 'Perf Test Fixture'              THEN 'office'
         END AS expected
  FROM public.employees
) t
WHERE e.id = t.id
  AND t.expected IS NOT NULL
  AND e.employee_type IS DISTINCT FROM t.expected;

-- ---------------------------------------------------------------------------
-- 4. Office personnel are office employees.
--    The 2026-09-15 backfill keyed employment_type off employee_type and got
--    this right for every row it touched -- but it only touched BLANK values,
--    so an office row that already carried 'field_employee' kept it. One does
--    (the Super Admin account).
-- ---------------------------------------------------------------------------
UPDATE public.employees
SET employment_type = 'office_employee'
WHERE employee_type = 'office'
  AND employment_type IS DISTINCT FROM 'office_employee';

DO $$
DECLARE v_generic int; v_mismatch int;
BEGIN
  SELECT count(*) INTO v_generic
  FROM public.employees e
  JOIN public.detachment_supervisors ds ON ds.employee_id = e.id
  WHERE e.position IN ('Security Guard', 'Supervisor')
    AND ds.position NOT IN ('Security Guard', 'Supervisor');

  SELECT count(*) INTO v_mismatch
  FROM public.employees
  WHERE position IN ('Asst. Detachment Commander', 'Detachment Head');

  RAISE NOTICE 'reconcile_employee_positions: % roster members still generic, % legacy spellings left',
    v_generic, v_mismatch;
END $$;
