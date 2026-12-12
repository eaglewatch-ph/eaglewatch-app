-- supabase/migrations/20260702130010_sa_payroll_ledger_settings.sql
-- SA Payroll Duty Ledger — settings seeds (PR 1 of the sa-payroll-ledger
-- program). Seed-only: ON CONFLICT DO NOTHING never clobbers admin edits.
--   sa_payroll_regular_duty_hours    regular duty length; beyond = OT (h)
--   sa_payroll_point_event_credit_mins  active-time credit for timestamp-only
--                                       events (DET inspections, incidents)
--   sa_payroll_idle_min_gap_mins     only gaps >= this count as idle (0 = off)

INSERT INTO public.app_settings (key, value) VALUES
  ('sa_payroll_regular_duty_hours', '12'),
  ('sa_payroll_point_event_credit_mins', '60'),
  ('sa_payroll_idle_min_gap_mins', '0')
ON CONFLICT (key) DO NOTHING;
