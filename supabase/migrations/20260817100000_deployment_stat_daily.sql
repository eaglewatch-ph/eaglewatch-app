-- Deployment Statistics: one long-format row per (day, metric, dim, source).
-- Replaces the manually-encoded "Daily Report Computation" Google Sheet.
-- Sources: 'sheet' = one-time Jan–Apr backfill from the sheet CSV;
--          'app'   = nightly compute_deployment_stats() rollup;
--          'manual'= admin manual entry for metrics the app can't derive (PR3).
-- `source` is part of the PK so sheet and app values for the same day can
-- coexist — the May–Aug validation view plots them against each other.
-- Spec: docs/brainstorms/2026-08-17-deployment-statistics-design.md

CREATE TABLE public.deployment_stat_daily (
  day        date        NOT NULL,
  metric_key text        NOT NULL,
  dim        text        NOT NULL DEFAULT '',
  value      numeric     NOT NULL,
  source     text        NOT NULL CHECK (source IN ('sheet', 'app', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, metric_key, dim, source)
);

-- The page's read shape: a metric (all dims) over a date range.
CREATE INDEX idx_deployment_stat_daily_metric_day
  ON public.deployment_stat_daily (metric_key, day);

COMMENT ON TABLE public.deployment_stat_daily IS
  'Daily org-wide deployment statistics (long format). Written by compute_deployment_stats() nightly, the sheet backfill migration, and (PR3) manual entry. Read by /dashboard/admin/deployment/statistics.';

ALTER TABLE public.deployment_stat_daily ENABLE ROW LEVEL SECURITY;

-- Reads: any signed-in staff account (page itself is RBAC-gated at the route).
-- Writes: service role / SECURITY DEFINER functions only — no authenticated
-- INSERT/UPDATE/DELETE policy on purpose.
CREATE POLICY deployment_stat_daily_read
  ON public.deployment_stat_daily FOR SELECT
  TO authenticated
  USING (true);

GRANT SELECT ON public.deployment_stat_daily TO authenticated;
GRANT ALL ON public.deployment_stat_daily TO service_role;
