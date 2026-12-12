-- 20260827190000_awol_offramp_security_definer.sql
-- Make the AWOL auto-off-ramp trigger actually able to close the case.
--
-- THE BUG
-- public.awol_auto_offramp() was created SECURITY INVOKER, so its
--   UPDATE public.awol_cases SET closed_at = now(), ...
-- ran under the caller's RLS. awol_cases has RLS enabled with exactly ONE policy
-- (awol_cases_read — SELECT, to authenticated); there is no UPDATE policy, so for
-- the `authenticated` role the UPDATE matched zero rows and returned no error.
--
-- Every human-driven status change reaches this trigger as `authenticated`:
-- submitMovement (lib/movements/submit.ts) writes employees.status with the
-- cookie-bound server client, not the service-role client. So the off-ramp only
-- ever worked when the status change came from a service-role path (the crons),
-- and silently no-opped for every admin action. 66 cases were left open for
-- guards who had already left the AWOL pipeline (2026-06-06 .. 2026-08-25).
--
-- THE FIX
-- SECURITY DEFINER. The function is owned by `postgres` (rolbypassrls), so the
-- case-closing UPDATE — and the awol_sync_notice_sequence trigger it cascades
-- into — now run with the same authority the crons already had. The existing
-- search_path pin is kept (mandatory on a definer function), the body is
-- unchanged, and EXECUTE stays revoked from public/anon/authenticated: this is a
-- trigger function, reachable only via awol_auto_offramp_trg on employees, whose
-- own UPDATE is already gated by the `employees: admin_update` policy.
--
-- Deliberately NOT done: adding an UPDATE policy on awol_cases. That would hand
-- every authenticated admin a direct hand-edit path to case rows, which the
-- application layer intentionally does not have — all app writes to awol_cases go
-- through createAdminClient(). The trigger is a system invariant, so it gets
-- system authority; the table stays read-only to sessions.

CREATE OR REPLACE FUNCTION public.awol_auto_offramp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_case_id uuid;
  v_outcome text;
  v_movement_id uuid;
BEGIN
  -- Only act on real status changes.
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;

  -- Exclusion set: transitions INTO the AWOL pipeline must NOT close the case
  -- (otherwise confirming AWOL / advancing a notice self-closes it).
  IF NEW.status IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent') THEN
    RETURN NEW;
  END IF;

  SELECT id INTO v_case_id FROM public.awol_cases
   WHERE employee_id = NEW.id AND closed_at IS NULL
   LIMIT 1;
  IF v_case_id IS NULL THEN RETURN NEW; END IF;

  v_outcome := CASE WHEN NEW.status IN ('on_duty','borrowed') THEN 'returned' ELSE 'cleared' END;

  -- The movement that drove this status change = the most-recent non-AWOL-pipeline
  -- movement for this guard, created within the same window as this status update.
  SELECT id INTO v_movement_id
    FROM public.guard_movement_reports
   WHERE guard_id = NEW.id
     AND created_at >= now() - interval '1 hour'
     AND movement_type NOT IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent')
   ORDER BY created_at DESC
   LIMIT 1;

  UPDATE public.awol_cases
     SET closed_at = now(), outcome = v_outcome, closing_movement_id = v_movement_id
   WHERE id = v_case_id;

  -- sequence mirror resets to 0 via the awol_sync_notice_sequence trigger on the case update.
  RETURN NEW;
END; $$;

REVOKE EXECUTE ON FUNCTION public.awol_auto_offramp() FROM public, anon, authenticated;
