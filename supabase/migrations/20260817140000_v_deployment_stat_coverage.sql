-- Aggregate coverage per (metric_key, source) for the Statistics page's Data
-- Coverage panel.
--
-- WHY A VIEW: PostgREST cannot GROUP BY, so the panel would otherwise have to
-- read every row and count in TypeScript — today ~8.9k rows over 9 paged
-- round trips, growing by roughly 50 rows a day. This turns that into one
-- request returning ~40 rows, and keeps growing at zero cost.
--
-- security_invoker=true so the view runs as the CALLING user and the base
-- table's RLS still applies (a default SECURITY DEFINER view would bypass it
-- and trips the Supabase linter). anon has no business reading ops stats.
CREATE OR REPLACE VIEW public.v_deployment_stat_coverage
WITH (security_invoker = true) AS
  SELECT
    metric_key,
    source,
    count(DISTINCT day)::bigint AS days,
    count(*)::bigint            AS rows_total,
    min(day)                    AS min_day,
    max(day)                    AS max_day
  FROM public.deployment_stat_daily
  GROUP BY metric_key, source;

COMMENT ON VIEW public.v_deployment_stat_coverage IS
  'Per-metric, per-source coverage summary of deployment_stat_daily (distinct days + first/last day). Feeds the Data Coverage panel on /dashboard/admin/deployment/statistics.';

REVOKE ALL ON public.v_deployment_stat_coverage FROM anon;
GRANT SELECT ON public.v_deployment_stat_coverage TO authenticated;
GRANT SELECT ON public.v_deployment_stat_coverage TO service_role;
