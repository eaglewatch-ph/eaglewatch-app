-- Manhour PR3: supervisor due-process for Crosscheck.
-- Adds the supervisor-response fields the I1 merge already preserves, scoped
-- supervisor read access to the biometric tables, a column-restricted update
-- grant for the response fields, and the configurable response SLA.

-- 1. Response columns (the I1 merge in reconcile-dar.ts already preserves id +
--    these fields on update; PR2 left them absent — add them now).
ALTER TABLE public.biometric_violations
  ADD COLUMN IF NOT EXISTS supervisor_response       text,
  ADD COLUMN IF NOT EXISTS supervisor_responded_at   timestamptz,
  ADD COLUMN IF NOT EXISTS supervisor_responded_by   uuid REFERENCES auth.users(id);

-- 2. Supervisor SELECT scoped to covered detachments (mirrors dar_entries policy).
--    Applied to violations + the two comparison tables so the drilldown works.
CREATE POLICY biometric_violations_supervisor_read
  ON public.biometric_violations FOR SELECT TO authenticated
  USING (EXISTS (
      SELECT 1 FROM detachment_supervisors ds JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = biometric_violations.detachment_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ) OR EXISTS (
      SELECT 1 FROM dar_supervisor_coverage cov JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = biometric_violations.detachment_id
        AND biometric_violations.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND cov.revoked_at IS NULL
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ));

CREATE POLICY biometric_scan_events_supervisor_read
  ON public.biometric_scan_events FOR SELECT TO authenticated
  USING (EXISTS (
      SELECT 1 FROM detachment_supervisors ds JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = biometric_scan_events.detachment_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ) OR EXISTS (
      SELECT 1 FROM dar_supervisor_coverage cov JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = biometric_scan_events.detachment_id
        AND biometric_scan_events.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND cov.revoked_at IS NULL
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ));

CREATE POLICY biometric_import_batches_supervisor_read
  ON public.biometric_import_batches FOR SELECT TO authenticated
  USING (EXISTS (
      SELECT 1 FROM detachment_supervisors ds JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = biometric_import_batches.detachment_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ));

-- 3. Supervisor UPDATE scoped to covered detachments (rows) — column restriction
--    is enforced by the column GRANT below + the server action whitelist.
CREATE POLICY biometric_violations_supervisor_respond
  ON public.biometric_violations FOR UPDATE TO authenticated
  USING (EXISTS (
      SELECT 1 FROM detachment_supervisors ds JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = biometric_violations.detachment_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ) OR EXISTS (
      SELECT 1 FROM dar_supervisor_coverage cov JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = biometric_violations.detachment_id
        AND biometric_violations.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND cov.revoked_at IS NULL
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ));

-- Column-restricted write: supervisors may only set the response fields.
GRANT UPDATE (supervisor_response, supervisor_responded_at, supervisor_responded_by)
  ON public.biometric_violations TO authenticated;

-- 4. Configurable response SLA (hours). Default 72h.
INSERT INTO public.app_settings (key, value)
VALUES ('crosscheck_supervisor_response_sla_hours', '72')
ON CONFLICT (key) DO NOTHING;
