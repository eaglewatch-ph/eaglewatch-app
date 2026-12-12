-- supabase/migrations/20261107110000_sa_submit_date_backstop.sql
--
-- SA payroll submit follow-up (#1666): DB backstop for "an SA cannot submit their own
-- period before its last day (PHT)". The app gate (submitOpensOn) already refuses it;
-- this makes the RPC refuse the same shape if a caller ever reaches it another way.
--
-- submit_sa_payroll_dmc is replaced with the IDENTICAL signature and the live body
-- (20261005150000, md5(prosrc) d6b9f977cae9e4fa4b3c6fbfac672d0c) byte for byte, plus one
-- block after the twin_submitted check and before the UPDATE: when the period's end is
-- after today in Manila AND p_actor is the SA's own login (employees.user_id OR
-- linked_user_ids), return 'too_early' and write nothing. An admin acting on someone
-- else's behalf has no link to that SA, so is exempt; the RPC is not the authority on who
-- may submit, the action is. Known disagreement (accepted): an admin whose login is linked
-- on a second SA row counts as "self" here for that SA.
--
-- No signature change: no overload, no grant reset, no deploy order. Old code receiving
-- 'too_early' shows the generic retry (the app gate fires first anyway); new code against
-- the old body never sees it. SECURITY INVOKER and SET search_path are unchanged; grants
-- restated (same result as today: service_role only).

CREATE OR REPLACE FUNCTION public.submit_sa_payroll_dmc(
  p_dmc_id              uuid,
  p_actor               uuid,
  p_mcdo_hours          numeric,
  p_operation_hours     numeric,
  p_admin_hours         numeric,
  p_fingerprint         text,
  p_fingerprint_version integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sa_id uuid;
  v_row   public.sa_payroll_dmcs%ROWTYPE;
  v_start date;
  v_end   date;
BEGIN
  IF p_actor IS NULL OR p_fingerprint IS NULL OR p_fingerprint_version IS NULL THEN
    RAISE EXCEPTION 'submit_sa_payroll_dmc: actor and fingerprint are required' USING ERRCODE = '22023';
  END IF;

  -- NaN is refused explicitly: 'NaN'::numeric < 0 is false, so the < 0 test alone lets it through.
  IF p_mcdo_hours IS NULL OR p_operation_hours IS NULL OR p_admin_hours IS NULL
     OR p_mcdo_hours < 0 OR p_operation_hours < 0 OR p_admin_hours < 0
     OR p_mcdo_hours = 'NaN'::numeric OR p_operation_hours = 'NaN'::numeric OR p_admin_hours = 'NaN'::numeric THEN
    RAISE EXCEPTION 'submit_sa_payroll_dmc: hours are required and cannot be negative or NaN' USING ERRCODE = '22023';
  END IF;

  SELECT d.sa_id INTO v_sa_id FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- Per-SA serialization point (shared with PR 4a corrections).
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa_id::text));

  SELECT d.* INTO v_row FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_row.submitted_at IS NOT NULL OR v_row.review_status <> 'pending' THEN
    RETURN 'already_submitted';
  END IF;

  SELECT p.start_date, p.end_date INTO v_start, v_end
  FROM public.payroll_periods p WHERE p.id = v_row.payroll_period_id;
  IF NOT FOUND THEN
    RETURN 'no_period';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sa_payroll_dmcs t
    JOIN public.payroll_periods tp ON tp.id = t.payroll_period_id
    WHERE t.sa_id = v_row.sa_id
      AND t.id <> v_row.id
      AND tp.start_date = v_start
      AND tp.end_date = v_end
      AND (t.submitted_at IS NOT NULL OR t.review_status <> 'pending')
  ) THEN
    RETURN 'twin_submitted';
  END IF;

  -- Backstop for the app's rule (lib/sa-payroll/submit-outcome.ts submitOpensOn): the SA's own login cannot settle a period before its last day (PHT). An admin on someone else's behalf is exempt. "Own" is the test sa_soundoff_write_actor uses: user_id OR linked_user_ids. The RPC is not the authority on who may submit (the action is); it only refuses this one shape. now() is the transaction start, like submitted_at below: a lock wait can only make it older (stricter by seconds), never let an early submit through.
  IF v_end > timezone('Asia/Manila', now())::date
     AND EXISTS (SELECT 1 FROM public.employees e
                 WHERE e.id = v_row.sa_id AND (e.user_id = p_actor OR p_actor = ANY (e.linked_user_ids))) THEN
    RETURN 'too_early';
  END IF;

  UPDATE public.sa_payroll_dmcs
  SET review_status         = 'pending',
      submitted_at          = now(),
      submitted_by          = p_actor,
      total_mcdo_hours      = p_mcdo_hours,
      total_operation_hours = p_operation_hours,
      total_admin_hours     = p_admin_hours,
      source_fingerprint    = p_fingerprint,
      fingerprint_version   = p_fingerprint_version,
      approved_fingerprint  = NULL
  WHERE id = v_row.id;

  RETURN 'submitted';
END;
$$;

REVOKE ALL ON FUNCTION public.submit_sa_payroll_dmc(uuid, uuid, numeric, numeric, numeric, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_sa_payroll_dmc(uuid, uuid, numeric, numeric, numeric, text, integer) TO service_role;
