-- Per-batch override for the nightly auto-close of payroll periods
-- (app/api/cron/payroll-period-auto-close; rule in lib/payroll/period-auto-close.ts).
-- NULL = use the Settings default (app_settings payroll_period_auto_close_grace_days, 5 when unset).
-- No new table, policy or grant: the column inherits payroll_batches' existing RLS (admin write,
-- authenticated read) and table grants.
ALTER TABLE public.payroll_batches
  ADD COLUMN IF NOT EXISTS period_close_grace_days integer;

ALTER TABLE public.payroll_batches
  DROP CONSTRAINT IF EXISTS payroll_batches_period_close_grace_days_check;
ALTER TABLE public.payroll_batches
  ADD CONSTRAINT payroll_batches_period_close_grace_days_check
  CHECK (period_close_grace_days IS NULL OR period_close_grace_days BETWEEN 0 AND 60);

COMMENT ON COLUMN public.payroll_batches.period_close_grace_days IS
  'Whole days after a period''s end_date before the nightly job closes it (0-60). NULL = the Settings default.';

-- The nightly close of ONE payroll period (lib/payroll/period-auto-close-run.ts), in one transaction:
--   * a compare-and-swap on the facts the scan judged: still open, same end_date, same batch, AND the same grace configuration
--     (the batch's period_close_grace_days and the raw Settings value payroll_period_auto_close_grace_days, compared as stored,
--     no re-parse). A period an admin edited (end_date moved, moved to another batch), a grace override or default changed since
--     the scan, or a period closed/reopened meanwhile is NOT closed and the call answers 'changed' (the next night's scan judges
--     it again with its current facts);
--   * the payroll.period.close audit row (system actor, automatic, grace_days, end_date) commits with the close, so a closed
--     period can never be left without its entry. No other statement runs, so the audit row of a close that happened is the
--     only one written.
-- SECURITY INVOKER like its sibling public.auto_close_ended_detachment: the only caller is the service-role cron, which already
-- holds UPDATE on payroll_periods and INSERT on audit_log. search_path pinned (h33); EXECUTE revoked from PUBLIC, anon and
-- authenticated and granted to service_role only (h28). Returns 'closed' | 'changed'.
CREATE OR REPLACE FUNCTION public.auto_close_payroll_period(
  p_id uuid, p_expected_end date, p_expected_batch uuid, p_grace_days integer,
  p_expected_batch_grace integer, p_expected_default_raw text
)
RETURNS text
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows int;
BEGIN
  IF p_id IS NULL OR p_expected_end IS NULL OR p_grace_days IS NULL THEN
    RETURN 'changed';
  END IF;
  UPDATE public.payroll_periods pp
     SET status = 'closed'
   WHERE pp.id = p_id
     AND pp.status = 'open'
     AND pp.end_date = p_expected_end
     AND pp.batch_id IS NOT DISTINCT FROM p_expected_batch
     AND (SELECT b.period_close_grace_days FROM public.payroll_batches b WHERE b.id = pp.batch_id)
         IS NOT DISTINCT FROM p_expected_batch_grace
     AND (SELECT s.value FROM public.app_settings s WHERE s.key = 'payroll_period_auto_close_grace_days')
         IS NOT DISTINCT FROM p_expected_default_raw;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN 'changed';
  END IF;
  INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  VALUES (
    '00000000-0000-0000-0000-0000000005a5', 'system@eaglewatch.internal', 'system',
    'payroll.period.close', 'payroll_period', p_id::text, NULL, NULL,
    jsonb_build_object('automatic', true, 'grace_days', p_grace_days, 'end_date', p_expected_end)
  );
  RETURN 'closed';
END
$$;

REVOKE ALL ON FUNCTION public.auto_close_payroll_period(uuid, date, uuid, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auto_close_payroll_period(uuid, date, uuid, integer, integer, text) TO service_role;
