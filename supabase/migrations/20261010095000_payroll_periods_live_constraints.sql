-- supabase/migrations/20261010095000_payroll_periods_live_constraints.sql
--
-- Replay parity: give payroll_periods the constraints it has on live.
-- WHY. payroll_periods is an out-of-band table; 000_bootstrap_out_of_band.sql
-- recreates it with NO constraints (payroll_batches only exists from 009 on).
-- PostgREST discovers embeds from foreign keys, so on any from-zero replay
-- (local stack, CI e2e) `payroll_periods ... payroll_batches(...)` fails with
-- PGRST200 and every readSaPeriods caller reads nothing (SA payroll windows,
-- the sound-off Fix button, Open duties).
-- Definitions captured from EWI live (pg_constraint) on 2026-10-12:
--   payroll_periods_batch_id_fkey             FOREIGN KEY (batch_id) REFERENCES payroll_batches(id) ON DELETE CASCADE
--   payroll_periods_batch_id_period_code_key  UNIQUE (batch_id, period_code)
--   payroll_periods_status_check              CHECK (status IN ('open','closed'))
-- Each one is added only when absent by name, so on prod this is a no-op.
-- No migration seeds payroll_periods, so on a replay the table is empty here.

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.payroll_periods'::regclass
      AND conname = 'payroll_periods_batch_id_fkey'
  ) THEN
    ALTER TABLE public.payroll_periods
      ADD CONSTRAINT payroll_periods_batch_id_fkey
      FOREIGN KEY (batch_id) REFERENCES public.payroll_batches(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.payroll_periods'::regclass
      AND conname = 'payroll_periods_batch_id_period_code_key'
  ) THEN
    ALTER TABLE public.payroll_periods
      ADD CONSTRAINT payroll_periods_batch_id_period_code_key UNIQUE (batch_id, period_code);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.payroll_periods'::regclass
      AND conname = 'payroll_periods_status_check'
  ) THEN
    ALTER TABLE public.payroll_periods
      ADD CONSTRAINT payroll_periods_status_check CHECK (status = ANY (ARRAY['open'::text, 'closed'::text]));
  END IF;
END $$;

-- PostgREST caches relationships; reload so the new FK is visible to embeds.
NOTIFY pgrst, 'reload schema';
