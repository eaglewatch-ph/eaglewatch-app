-- supabase/migrations/20261225100000_sa_payroll_restamp_submit.sql
--
-- SA payroll Submit verifies its hours after settlement (#2342). submit_sa_payroll_dmc stores the totals the app
-- computed BEFORE the call; a record trashed or restored between that read and the RPC's commit leaves stale totals
-- (approval's re-check later refuses them and an admin sends the payroll back). After the submit commits the app
-- now re-reads the ledger once; if it differs it restamps the stored totals through restamp_sa_payroll_submit.
--
-- WHAT (additive, nothing replaced; submit_sa_payroll_dmc is UNCHANGED, so the old app keeps working):
--   1. public.submit_sa_payroll_dmc_tracked(<the same 7 args and names>) RETURNS jsonb. Calls submit_sa_payroll_dmc;
--      when that returns 'submitted' it reads the DMC's submitted_at IN THE SAME TRANSACTION (the submit holds the per-SA
--      advisory lock and the row's FOR UPDATE lock until commit, so this is the value it just wrote) and returns
--      {"status": <text>, "submitted_at": <timestamptz|null>}. submitted_at is the SUBMISSION-GENERATION TOKEN. Its
--      uniqueness rests on ONE transaction per RPC call: submitted_at = now() = the transaction start, PostgREST runs
--      each RPC in its own transaction, and a withdraw + resubmit is a later transaction, so it always writes a new one.
--      Distinct name on purpose: no overload, no PostgREST ambiguity.
--   2. public.restamp_sa_payroll_submit(p_dmc_id, p_expected_submitted_at, p_expected_fingerprint, 3 hours,
--      p_fingerprint, p_fingerprint_version) RETURNS text. Under the same per-SA advisory lock and a FOR UPDATE on the
--      DMC it updates totals + source_fingerprint + fingerprint_version ONLY (submitted_at, submitted_by, review_status
--      untouched) and returns 'restamped', but only when submitted_at = p_expected_submitted_at AND review_status =
--      'pending' AND approved_fingerprint IS NULL AND source_fingerprint = p_expected_fingerprint. Otherwise:
--      'not_found'; 'not_pending' (sent back, approved or withdrawn: submitted_at is NULL / status not pending);
--      'superseded' (submitted_at differs: a later submission of the same DMC); 'changed' (same submission, fingerprint
--      already different). Arg validation as submit (NULLs incl. the expected token, negatives, NaN -> 22023).
--   Both functions: SECURITY INVOKER, SET search_path = public, pg_temp, service_role only (the DMC column guard
--   20260930170000 lets service_role through; no signed-in session can change a DMC).
--
-- GUARANTEE (owner ruling 2026-11-20): BEST-EFFORT repair. If the app's verify read or the restamp fails, the stale
-- totals stay; approval's existing re-check refuses them ("inputs changed after submit") and an admin sends the payroll
-- back, exactly as before. No durable "needs re-check" marker. An open duty found at the verify read: the app does NOT
-- restamp (owner ruling 2026-11-20); the stale fingerprint stays, approval's re-check refuses until an admin sends the payroll
-- back, and the app raises a 'verify_open_duty' alert; there is no automatic send-back.
--
-- COVERED (writers that take the per-SA lock sa_payroll_sa:<sa_id> AND check the credited period: committed before Submit,
-- so visible to a read that starts after Submit's commit, or refused after it): SA guarded own-inspection Trash
-- (trash_own_sa_inspections_guarded, 20261218100000); dated owner det-inspection edits (20261218100000); sound-off
-- insert / edit / trash guards (20261010100200, 20261020100001); dated SP span edits (20261104120000).
-- NOT COVERED (unchanged from before; approval's re-check is the backstop):
--   - lock-free writers: admin / service-role writes incl. super-admin inspection Restore (reports-trash/actions.ts: a plain
--     service-role update the inspection trigger exempts), non-owner edits, sa_other_activities, sa_critical_incidents,
--     dtr_entries;
--   - sound-off Restore: its freeze trigger (20261020100001) checks settlement WITHOUT the advisory lock;
--   - SP legacy rows: a legacy SP insert returns before the lock and the guard's UPDATE branch does not settle-check
--     time_spent_mins on legacy rows;
--   - payroll-settings and payroll-period edits committed after the verify read starts or between the first read and
--     Submit (both reads use the period dates captured before Submit; approval re-reads the DMC's CURRENT dates);
--   - a sound-off posted inside the +-1 day pad but outside the period (guards refuse by credited day);
--   - a failed verify read or restamp (best-effort ruling above).
--
-- CORRECTION of the old comments in 20261218100000 (that file is not edited): its L199 ("commits first, is covered ...
-- A Submit that has already read the SA's rows when this Trash commits is NOT covered; tracked in issue #2342") and L237-238
-- describe the window as open for good. With this change a Trash that commits in that window is caught by the app's
-- post-submit verify read and the totals restamped (best-effort, see above); the lock ordering itself is unchanged.
--
-- Grants restated (lint:definer-grants); ends with NOTIFY pgrst (the new RPCs must be visible to PostgREST at once;
-- precedent 20261219100500_guard_phone_column_lock.sql). The app falls back to the plain RPC on PGRST202 / 42883.

CREATE OR REPLACE FUNCTION public.submit_sa_payroll_dmc_tracked(
  p_dmc_id              uuid,
  p_actor               uuid,
  p_mcdo_hours          numeric,
  p_operation_hours     numeric,
  p_admin_hours         numeric,
  p_fingerprint         text,
  p_fingerprint_version integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_at     timestamptz;
BEGIN
  v_status := public.submit_sa_payroll_dmc(
    p_dmc_id, p_actor, p_mcdo_hours, p_operation_hours, p_admin_hours, p_fingerprint, p_fingerprint_version
  );

  IF v_status = 'submitted' THEN
    SELECT d.submitted_at INTO v_at FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id;
  END IF;

  RETURN jsonb_build_object('status', v_status, 'submitted_at', v_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.restamp_sa_payroll_submit(
  p_dmc_id                uuid,
  p_expected_submitted_at timestamptz,
  p_expected_fingerprint  text,
  p_mcdo_hours            numeric,
  p_operation_hours       numeric,
  p_admin_hours           numeric,
  p_fingerprint           text,
  p_fingerprint_version   integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sa_id uuid;
  v_row   public.sa_payroll_dmcs%ROWTYPE;
BEGIN
  IF p_expected_submitted_at IS NULL OR p_expected_fingerprint IS NULL
     OR p_fingerprint IS NULL OR p_fingerprint_version IS NULL THEN
    RAISE EXCEPTION 'restamp_sa_payroll_submit: expected submission, fingerprints and version are required' USING ERRCODE = '22023';
  END IF;

  -- NaN is refused explicitly: 'NaN'::numeric < 0 is false, so the < 0 test alone lets it through.
  IF p_mcdo_hours IS NULL OR p_operation_hours IS NULL OR p_admin_hours IS NULL
     OR p_mcdo_hours < 0 OR p_operation_hours < 0 OR p_admin_hours < 0
     OR p_mcdo_hours = 'NaN'::numeric OR p_operation_hours = 'NaN'::numeric OR p_admin_hours = 'NaN'::numeric THEN
    RAISE EXCEPTION 'restamp_sa_payroll_submit: hours are required and cannot be negative or NaN' USING ERRCODE = '22023';
  END IF;

  SELECT d.sa_id INTO v_sa_id FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- Same per-SA serialization point as submit_sa_payroll_dmc and the PR 4a corrections.
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa_id::text));

  SELECT d.* INTO v_row FROM public.sa_payroll_dmcs d WHERE d.id = p_dmc_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- Sent back, approved, withdrawn (submitted_at NULL): not ours to touch.
  IF v_row.submitted_at IS NULL OR v_row.review_status <> 'pending' OR v_row.approved_fingerprint IS NOT NULL THEN
    RETURN 'not_pending';
  END IF;
  -- A later submission of the same DMC (withdraw + resubmit writes a new submitted_at).
  IF v_row.submitted_at <> p_expected_submitted_at THEN
    RETURN 'superseded';
  END IF;
  -- Same submission, but the stored fingerprint is no longer the one the caller saw.
  IF v_row.source_fingerprint IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN 'changed';
  END IF;

  UPDATE public.sa_payroll_dmcs
  SET total_mcdo_hours      = p_mcdo_hours,
      total_operation_hours = p_operation_hours,
      total_admin_hours     = p_admin_hours,
      source_fingerprint    = p_fingerprint,
      fingerprint_version   = p_fingerprint_version
  WHERE id = v_row.id;

  RETURN 'restamped';
END;
$$;

REVOKE ALL ON FUNCTION public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer) TO service_role;
REVOKE ALL ON FUNCTION public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer) TO service_role;

COMMENT ON FUNCTION public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer) IS
  'submit_sa_payroll_dmc plus the submission-generation token (the DMC submitted_at just written), as jsonb {status, submitted_at}. service_role only (#2342).';
COMMENT ON FUNCTION public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer) IS
  'Compare-and-set repair of a pending DMC''s stored totals + fingerprint after the post-submit verify read differs; refuses a later submission, a decided or withdrawn DMC, or a changed fingerprint. service_role only (#2342).';

NOTIFY pgrst, 'reload schema';
