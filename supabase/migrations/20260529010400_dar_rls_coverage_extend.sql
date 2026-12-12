-- PR 3, Task 5: extend RLS on dar_entries / dar_handover_notes /
-- dar_relief_coverage to allow covering supervisors (via dar_supervisor_coverage)
-- to read AND write during their coverage window.
--
-- Live state before this migration (per pg_policies):
--   <table>_select_scoped (SELECT) — admin OR primary supervisor
--   <table>_write_admin (ALL)      — admin only
--
-- PR 3 needs supervisors and covering supervisors to INSERT/UPDATE so they can
-- file DAR from the new DC portal route. We:
--   (a) ALTER the SELECT policies in place to OR in a coverage EXISTS branch
--       — atomic, no transient window where the policy is absent.
--   (b) CREATE new INSERT and UPDATE policies that allow primary supervisor +
--       covering supervisor. Per Postgres, multiple policies are OR'd, so the
--       existing admin-ALL policy still covers admin writes.
--   (c) DELETE stays admin-only intentionally (PR 1's design).

BEGIN;

-- (a) Widen SELECT to include coverage.

ALTER POLICY dar_entries_select_scoped ON dar_entries
USING (
  ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) @> ARRAY['admin'::text])
  OR EXISTS (
    SELECT 1 FROM detachment_supervisors ds
    JOIN employees e ON e.id = ds.employee_id
    WHERE ds.detachment_id = dar_entries.detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_supervisor_coverage cov
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE cov.detachment_id = dar_entries.detachment_id
      AND dar_entries.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

ALTER POLICY dar_handover_notes_select_scoped ON dar_handover_notes
USING (
  ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) @> ARRAY['admin'::text])
  OR EXISTS (
    SELECT 1 FROM detachment_supervisors ds
    JOIN employees e ON e.id = ds.employee_id
    WHERE ds.detachment_id = dar_handover_notes.detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_supervisor_coverage cov
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE cov.detachment_id = dar_handover_notes.detachment_id
      AND dar_handover_notes.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

-- dar_relief_coverage has no detachment_id / work_date columns; scope is via
-- dar_entry_id → dar_entries(detachment_id, work_date). Mirror the existing
-- select policy's join, then OR in the coverage branch using the same join.
ALTER POLICY dar_relief_coverage_select_scoped ON dar_relief_coverage
USING (
  ((SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid())) @> ARRAY['admin'::text])
  OR EXISTS (
    SELECT 1 FROM dar_entries de
    JOIN detachment_supervisors ds ON ds.detachment_id = de.detachment_id
    JOIN employees e ON e.id = ds.employee_id
    WHERE de.id = dar_relief_coverage.dar_entry_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_entries de
    JOIN dar_supervisor_coverage cov ON cov.detachment_id = de.detachment_id
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE de.id = dar_relief_coverage.dar_entry_id
      AND de.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

-- (b) Add supervisor + coverage INSERT/UPDATE policies. Existing
-- <table>_write_admin (ALL) policy covers admin INSERT/UPDATE/DELETE; these new
-- policies are OR'd in for non-admin supervisors.

CREATE POLICY dar_entries_insert_supervisor_or_coverage ON dar_entries FOR INSERT TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM detachment_supervisors ds
    JOIN employees e ON e.id = ds.employee_id
    WHERE ds.detachment_id = dar_entries.detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_supervisor_coverage cov
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE cov.detachment_id = dar_entries.detachment_id
      AND dar_entries.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

CREATE POLICY dar_entries_update_supervisor_or_coverage ON dar_entries FOR UPDATE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM detachment_supervisors ds
    JOIN employees e ON e.id = ds.employee_id
    WHERE ds.detachment_id = dar_entries.detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_supervisor_coverage cov
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE cov.detachment_id = dar_entries.detachment_id
      AND dar_entries.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

CREATE POLICY dar_handover_notes_insert_supervisor_or_coverage ON dar_handover_notes FOR INSERT TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM detachment_supervisors ds
    JOIN employees e ON e.id = ds.employee_id
    WHERE ds.detachment_id = dar_handover_notes.detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_supervisor_coverage cov
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE cov.detachment_id = dar_handover_notes.detachment_id
      AND dar_handover_notes.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

CREATE POLICY dar_handover_notes_update_supervisor_or_coverage ON dar_handover_notes FOR UPDATE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM detachment_supervisors ds
    JOIN employees e ON e.id = ds.employee_id
    WHERE ds.detachment_id = dar_handover_notes.detachment_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_supervisor_coverage cov
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE cov.detachment_id = dar_handover_notes.detachment_id
      AND dar_handover_notes.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

CREATE POLICY dar_relief_coverage_insert_supervisor_or_coverage ON dar_relief_coverage FOR INSERT TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM dar_entries de
    JOIN detachment_supervisors ds ON ds.detachment_id = de.detachment_id
    JOIN employees e ON e.id = ds.employee_id
    WHERE de.id = dar_relief_coverage.dar_entry_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_entries de
    JOIN dar_supervisor_coverage cov ON cov.detachment_id = de.detachment_id
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE de.id = dar_relief_coverage.dar_entry_id
      AND de.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

CREATE POLICY dar_relief_coverage_update_supervisor_or_coverage ON dar_relief_coverage FOR UPDATE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM dar_entries de
    JOIN detachment_supervisors ds ON ds.detachment_id = de.detachment_id
    JOIN employees e ON e.id = ds.employee_id
    WHERE de.id = dar_relief_coverage.dar_entry_id
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
  OR EXISTS (
    SELECT 1 FROM dar_entries de
    JOIN dar_supervisor_coverage cov ON cov.detachment_id = de.detachment_id
    JOIN employees e ON e.id = cov.covering_employee_id
    WHERE de.id = dar_relief_coverage.dar_entry_id
      AND de.work_date BETWEEN cov.covering_from AND cov.covering_until
      AND cov.revoked_at IS NULL
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
  )
);

COMMIT;
