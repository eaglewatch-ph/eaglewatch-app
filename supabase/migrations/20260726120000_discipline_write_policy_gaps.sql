-- Close two dead-write RLS gaps found during the HR supervisor-gate audit.
--
-- `disciplinary_records` shipped with only INSERT + SELECT policies, and
-- `employee_memorandums` with only INSERT + SELECT + UPDATE. Under RLS a
-- command with no permissive policy is denied for EVERY authenticated role —
-- including admins — so two code paths in
-- app/dashboard/admin/human-resources/employees/[id]/discipline-information/actions.ts
-- have been silently failing in production:
--
--   1. issueDisciplineRecord uploads evidence, then UPDATEs the new row's
--      evidence_url. The UPDATE was denied, so discipline records created with
--      an evidence file ended up with evidence_url NULL — the file is in
--      storage but nothing links to it.
--   2. Both issueDisciplineRecord and uploadMemorandum DELETE the row they
--      just inserted when a later step (validation / file upload) fails. The
--      DELETE was denied, so every failed attempt left an orphan row behind.
--
-- Scope mirrors each table's existing INSERT policy rather than widening it:
--   * disciplinary_records INSERT admits admin OR supervisor, so UPDATE/DELETE
--     admit admins unrestricted and supervisors only on rows they issued
--     (issued_by = auth.uid()) — which is exactly what the attach/rollback
--     paths touch.
--   * employee_memorandums INSERT/UPDATE are admin-only, so DELETE is too.

-- disciplinary_records: UPDATE (evidence attach) ------------------------------
DROP POLICY IF EXISTS disciplinary_records_update ON public.disciplinary_records;
CREATE POLICY disciplinary_records_update
  ON public.disciplinary_records
  FOR UPDATE
  TO authenticated
  USING (
    (SELECT is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND (
          p.roles && ARRAY['admin'::text]
          OR (p.roles && ARRAY['supervisor'::text] AND disciplinary_records.issued_by = (SELECT auth.uid()))
        )
    )
  )
  WITH CHECK (
    (SELECT is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND (
          p.roles && ARRAY['admin'::text]
          OR (p.roles && ARRAY['supervisor'::text] AND disciplinary_records.issued_by = (SELECT auth.uid()))
        )
    )
  );

-- disciplinary_records: DELETE (failed-insert rollback) -----------------------
DROP POLICY IF EXISTS disciplinary_records_delete ON public.disciplinary_records;
CREATE POLICY disciplinary_records_delete
  ON public.disciplinary_records
  FOR DELETE
  TO authenticated
  USING (
    (SELECT is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND (
          p.roles && ARRAY['admin'::text]
          OR (p.roles && ARRAY['supervisor'::text] AND disciplinary_records.issued_by = (SELECT auth.uid()))
        )
    )
  );

-- employee_memorandums: DELETE (failed-upload rollback) ----------------------
DROP POLICY IF EXISTS employee_memorandums_delete ON public.employee_memorandums;
CREATE POLICY employee_memorandums_delete
  ON public.employee_memorandums
  FOR DELETE
  TO authenticated
  USING (
    (SELECT is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin'::text]
    )
  );

-- Both tables predate the 2026-10-30 GRANT default change, but restate the
-- grants so the migration is self-contained if replayed on a fresh database.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.disciplinary_records TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_memorandums TO authenticated;
GRANT ALL ON public.disciplinary_records TO service_role;
GRANT ALL ON public.employee_memorandums TO service_role;
