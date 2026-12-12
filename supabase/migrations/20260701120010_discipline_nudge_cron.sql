-- 20260701120010_discipline_nudge_cron.sql
-- PR3b: let the daily auto-nudge cron write system rows to discipline_case_nudges
-- and distinguish human nudges from cron auto-nudges + escalations.
--   * nudged_by nullable  → cron system rows (nudged_by IS NULL → SYSTEM_NUDGER_LABEL)
--   * kind column          → drives per-case cadence idempotency (auto_nudge / escalation)
--   * app_settings seeds    → auto-nudge OFF by default; both thresholds default 3
-- Builds on 20260629120100_discipline_case_nudges.sql.

ALTER TABLE public.discipline_case_nudges ALTER COLUMN nudged_by DROP NOT NULL;

ALTER TABLE public.discipline_case_nudges
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'nudge'
  CHECK (kind IN ('nudge', 'auto_nudge', 'escalation'));

-- Per-case, per-kind latest lookups (the cadence guards + display).
CREATE INDEX IF NOT EXISTS discipline_case_nudges_ias_kind_idx
  ON public.discipline_case_nudges (ias_record_id, kind, nudged_at DESC);

-- Auto-nudge config. Defaults: OFF (owner flips it on), 3 days filed → auto-nudge,
-- 3 days after auto-nudge → escalate. app_settings.key is the PK (ON CONFLICT key).
INSERT INTO public.app_settings (key, value) VALUES
  ('discipline_autonudge_enabled', 'false'),
  ('discipline_autonudge_days', '3'),
  ('discipline_escalation_days', '3')
ON CONFLICT (key) DO NOTHING;
