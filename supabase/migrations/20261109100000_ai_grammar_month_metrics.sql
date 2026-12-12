-- supabase/migrations/20261109100000_ai_grammar_month_metrics.sql
--
-- AI grammar: per report type / stage / path usage metrics for a window, for
-- the Settings -> AI tab ("Usage this month (PHT)"): calls, ok vs failed
-- calls, spend, and live-path latency percentiles. One aggregate in SQL (the
-- runs table can pass PostgREST's 1,000-row cap). Additive only: no change to
-- any existing function or table; service_role only, like
-- ai_grammar_month_usage.
--
--   path      'batch' when batch_id is not null (overnight batch), else 'live'.
--   failed    outcome in (error, refused, truncated); 'pending' is counted in
--             neither ok_calls nor failed_calls (it is still in `calls`).
--   latency   ONLY live rows (batch_id is null) with outcome 'ok' and
--             latency_ms > 0 — batch rows record latency 0 and failed calls
--             are not what a user waits for. Percentiles are rounded ints;
--             latency_n is the sample size (the UI gates on it). Batch groups
--             therefore return latency_n = 0 and NULL percentiles.
--
-- ROLLBACK:
--   drop function public.ai_grammar_month_metrics(timestamptz, timestamptz);

create or replace function public.ai_grammar_month_metrics(p_from timestamptz, p_to timestamptz)
returns table (
  kind text, stage text, path text,
  calls bigint, ok_calls bigint, failed_calls bigint, cost_usd numeric,
  latency_n bigint, latency_p50_ms int, latency_p90_ms int
)
language sql
stable
set search_path = ''
as $fn$
  select r.kind,
         r.stage,
         case when r.batch_id is null then 'live' else 'batch' end,
         count(*)::bigint,
         (count(*) filter (where r.outcome = 'ok'))::bigint,
         (count(*) filter (where r.outcome in ('error', 'refused', 'truncated')))::bigint,
         coalesce(sum(r.cost_usd), 0)::numeric,
         (count(*) filter (where r.batch_id is null and r.outcome = 'ok' and r.latency_ms > 0))::bigint,
         (round(percentile_cont(0.5) within group (order by r.latency_ms)
            filter (where r.batch_id is null and r.outcome = 'ok' and r.latency_ms > 0)))::int,
         (round(percentile_cont(0.9) within group (order by r.latency_ms)
            filter (where r.batch_id is null and r.outcome = 'ok' and r.latency_ms > 0)))::int
    from public.ai_grammar_runs r
   where r.created_at >= p_from and r.created_at < p_to
   group by r.kind, r.stage, (r.batch_id is null)
$fn$;
revoke execute on function public.ai_grammar_month_metrics(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.ai_grammar_month_metrics(timestamptz, timestamptz) to service_role;
