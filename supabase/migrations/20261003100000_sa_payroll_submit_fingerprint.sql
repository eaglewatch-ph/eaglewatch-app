-- supabase/migrations/20261003100000_sa_payroll_submit_fingerprint.sql
--
-- SA payroll PR 1: Submit records a fingerprint of every ledger input, and no
-- approval may happen on inputs that changed since (checked in the app at every
-- approve path — lib/sa-payroll/approval-check.ts). Owner decision 2026-09-30:
-- check at the decision point, not at every write (write-time serialization
-- rejected: lock inversion with ordinary writers, dtr_entries keyed by ~11k
-- guards, service-role Trash/cleanup bypassing any JWT guard).
--
-- 1. Columns: source_fingerprint / fingerprint_version / submitted_by (Submit),
--    approved_fingerprint (Approve; NULL whenever not approved).
-- 2. The PR S guard (20260930170000) admits a session INSERT only for a blank
--    draft; the blank-draft test is extended to the new columns (UPDATE already
--    compares the whole row, so new columns are covered there by construction).
--    CREATE OR REPLACE replaces proconfig wholesale — SECURITY INVOKER and
--    search_path are restated.
-- 3. submit_sa_payroll_dmc: the ONLY way a DMC becomes submitted. Called by the
--    Submit server action through the service role AFTER its ownership check,
--    strict ledger and open-duty refusal — an SA can never supply its own totals
--    or fingerprint. Takes the per-SA advisory lock (shared with the PR 4a
--    corrections RPCs; ordinary writers never take it, so it cannot deadlock with
--    them), then refuses a second submit and a submit while ANY twin row of the
--    same SA + window (payroll_periods twins, same dates) is submitted or decided.

-- BEGIN PR1
ALTER TABLE public.sa_payroll_dmcs
  ADD COLUMN IF NOT EXISTS source_fingerprint   text,
  ADD COLUMN IF NOT EXISTS fingerprint_version  integer,
  ADD COLUMN IF NOT EXISTS submitted_by         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_fingerprint text;

CREATE OR REPLACE FUNCTION public.enforce_sa_payroll_dmc_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.review_status = 'pending'
    AND NEW.submitted_at   IS NULL
    AND NEW.reviewer_id    IS NULL
    AND NEW.reviewed_at    IS NULL
    AND NEW.reviewer_notes IS NULL
    AND NEW.total_mcdo_hours      = 0
    AND NEW.total_operation_hours = 0
    AND NEW.total_admin_hours     = 0
    AND NEW.source_fingerprint   IS NULL
    AND NEW.fingerprint_version  IS NULL
    AND NEW.submitted_by         IS NULL
    AND NEW.approved_fingerprint IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Only a blank payroll DMC can be started here; submission and review happen in the app.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Payroll DMCs can only be changed through the app (Submit, or an admin review); direct edits are not allowed.'
    USING ERRCODE = '42501';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_payroll_dmc_columns() FROM PUBLIC, anon, authenticated;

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
-- END PR1
