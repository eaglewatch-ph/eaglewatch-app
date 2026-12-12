-- Manhour PR3 — security hardening of the supervisor write path (final-review C1).
--
-- The prior migration's `GRANT UPDATE (supervisor_response, ...)` is a NO-OP: `authenticated`
-- already holds table-wide UPDATE via the project default ACL, so the column grant adds a
-- subset of an already-held privilege rather than restricting it. Combined with an UPDATE
-- RLS policy that has no column restriction, a covered supervisor could PATCH status /
-- resolved_action / ias_id / reviewer_* directly via PostgREST and self-dispose their own
-- audited violations — defeating the due-process gate.
--
-- Fix: a BEFORE UPDATE trigger that restricts NON-admin (supervisor) writes to the
-- supervisor_response* columns only. This is non-breaking (unlike a blanket REVOKE):
--   * service_role (the reconcile engine) and postgres/migration roles bypass entirely;
--   * admin users (admin disposition via the user client) bypass;
--   * authenticated non-admins (supervisors) may change ONLY the 3 response columns,
--     and supervisor_responded_by is forced to the caller (no attribution spoofing).

CREATE OR REPLACE FUNCTION public.enforce_biometric_violation_supervisor_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- service_role / postgres / migration roles bypass (current_user is the PostgREST/JWT role).
  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  -- Admins may change any column.
  IF EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.roles && ARRAY['admin']::text[]) THEN
    RETURN NEW;
  END IF;
  -- Supervisors (the only other role the UPDATE policy admits): only the response fields may change.
  IF NEW.status            IS DISTINCT FROM OLD.status
  OR NEW.resolved_action   IS DISTINCT FROM OLD.resolved_action
  OR NEW.reviewer_id       IS DISTINCT FROM OLD.reviewer_id
  OR NEW.reviewed_at       IS DISTINCT FROM OLD.reviewed_at
  OR NEW.reviewer_notes    IS DISTINCT FROM OLD.reviewer_notes
  OR NEW.ias_id            IS DISTINCT FROM OLD.ias_id
  OR NEW.violation_type    IS DISTINCT FROM OLD.violation_type
  OR NEW.violation_data    IS DISTINCT FROM OLD.violation_data
  OR NEW.detachment_id     IS DISTINCT FROM OLD.detachment_id
  OR NEW.guard_id          IS DISTINCT FROM OLD.guard_id
  OR NEW.work_date         IS DISTINCT FROM OLD.work_date
  OR NEW.shift             IS DISTINCT FROM OLD.shift
  OR NEW.import_batch_id   IS DISTINCT FROM OLD.import_batch_id
  OR NEW.source_event_id   IS DISTINCT FROM OLD.source_event_id
  OR NEW.created_at        IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Supervisors may only set the supervisor_response fields on biometric_violations.';
  END IF;
  -- Force attribution to the calling user.
  NEW.supervisor_responded_by := auth.uid();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_biometric_violations_supervisor_columns ON public.biometric_violations;
CREATE TRIGGER trg_biometric_violations_supervisor_columns
  BEFORE UPDATE ON public.biometric_violations
  FOR EACH ROW EXECUTE FUNCTION public.enforce_biometric_violation_supervisor_columns();

-- I3: a covering supervisor (active dar_supervisor_coverage) must also be able to read the
-- batch row, or groupIntoAudits drops the whole audit. Add the coverage branch (the prior
-- migration's import_batches policy only had the detachment_supervisors branch).
DROP POLICY IF EXISTS biometric_import_batches_supervisor_read ON public.biometric_import_batches;
CREATE POLICY biometric_import_batches_supervisor_read
  ON public.biometric_import_batches FOR SELECT TO authenticated
  USING (EXISTS (
      SELECT 1 FROM detachment_supervisors ds JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = biometric_import_batches.detachment_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ) OR EXISTS (
      SELECT 1 FROM dar_supervisor_coverage cov JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = biometric_import_batches.detachment_id
        AND cov.revoked_at IS NULL
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
    ));
