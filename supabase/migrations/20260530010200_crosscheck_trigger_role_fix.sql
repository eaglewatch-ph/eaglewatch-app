-- Manhour PR3 — fix the supervisor-column-guard trigger (caught by a simulated-session smoke).
--
-- The prior trigger function branched on `current_user`, but it is SECURITY DEFINER, so
-- `current_user` reports the DEFINER (postgres) — not the caller — and the guard bypassed
-- for EVERY caller (a supervisor could still PATCH status/resolved_action/ias_id). Branch on
-- the JWT `role` claim instead: only genuine `authenticated` end-users are restricted;
-- `service_role` (the reconcile engine) and no-JWT callers (postgres/migrations) bypass.

CREATE OR REPLACE FUNCTION public.enforce_biometric_violation_supervisor_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  -- Bypass for service_role (reconcile) and no-JWT roles (postgres / migrations).
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  -- Admins may change any column.
  IF EXISTS (SELECT 1 FROM profiles p WHERE p.id = auth.uid() AND p.roles && ARRAY['admin']::text[]) THEN
    RETURN NEW;
  END IF;
  -- Supervisors: only the response fields may change.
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
