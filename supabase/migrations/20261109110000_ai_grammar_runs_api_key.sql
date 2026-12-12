-- supabase/migrations/20261109110000_ai_grammar_runs_api_key.sql
--
-- DEPLOY ORDER - READ FIRST: apply this migration on prod BEFORE merging / deploying the
-- code that goes with it. The code writes ai_grammar_runs.api_key (reservation, batch
-- submit, finalizeRun, batch collect); on a database without the column every live
-- grammar check fails (the UPDATE errors, finalizeRun throws, the run stays 'pending'
-- and its reservation is never released). Verify the column exists on prod, then merge.
--
-- AI grammar: record WHICH Anthropic API key (so which Anthropic account) each
-- call used, and report spend per key in ai_grammar_month_metrics, so Settings
-- -> AI can show what each account is being billed.
--
-- Two pieces:
--
--  1. ai_grammar_runs.api_key  'main' (ANTHROPIC_API_KEY) | 'uir' (ANTHROPIC_API_KEY_UIR).
--     Nullable, additive, no default, NO backfill: existing prod rows are left
--     untouched. NEW CODE ALWAYS WRITES IT: right after the run is reserved (live and
--     filing reservations, and the overnight batch's rows when it is submitted), again
--     when the run is finalised (the key of the client that actually made the call; the
--     batch collector overwrites with the key that found the batch), and on still-pending
--     batch rows before they are ended as missing. A NULL key therefore only exists on
--     legacy rows (written before this column) and in the instant between a reservation
--     and its follow-up write.
--
--  2. ai_grammar_month_metrics(p_from, p_to) gains an `api_key` column and an
--     extra group-by on an EFFECTIVE key:
--       coalesce(r.api_key, case
--                  when r.created_at < '2026-11-09 02:20:00+00' then 'main'   -- before the 10:20 PHT key-switch deploy everything billed main
--                  when r.kind = 'uir'                           then 'uir'    -- after it, a UIR row with no recorded key used the UIR key
--                  else 'main' end)
--     That date/kind inference is for LEGACY rows (api_key null) only.
--     LATENCY IS REPORT-WIDE, NOT PER KEY: latency_n / latency_p50_ms / latency_p90_ms are
--     computed per (kind, stage, path) over ALL keys together (percentiles cannot be merged
--     afterwards) and joined onto every api_key row of that group, so each api_key row of a
--     group carries the SAME latency values; callers must use them once per group, never sum
--     them. Calls, ok/failed counts and spend stay per api_key.
--     The function is applied on prod (20261109100000) but no deployed code
--     calls it yet, so changing its return type (DROP + CREATE) is safe. DROP
--     resets grants, so the exact revoke/grant pair is re-issued below.
--     Everything else (path, failed, latency inclusion rules) is unchanged.
--
-- ROLLBACK (both pieces, in this order):
--   drop function public.ai_grammar_month_metrics(timestamptz, timestamptz);
--   -- then re-run the CREATE FUNCTION + revoke/grant from 20261109100000_ai_grammar_month_metrics.sql
--   alter table public.ai_grammar_runs drop constraint if exists ai_grammar_runs_api_key_check;
--   alter table public.ai_grammar_runs drop column if exists api_key;

alter table public.ai_grammar_runs
  add column if not exists api_key text constraint ai_grammar_runs_api_key_check check (api_key is null or api_key in ('main', 'uir'));

drop function if exists public.ai_grammar_month_metrics(timestamptz, timestamptz);

create function public.ai_grammar_month_metrics(p_from timestamptz, p_to timestamptz)
returns table (
  kind text, stage text, path text, api_key text,
  calls bigint, ok_calls bigint, failed_calls bigint, cost_usd numeric,
  latency_n bigint, latency_p50_ms int, latency_p90_ms int
)
language sql
stable
set search_path = ''
as $fn$
  with eff as (
    select r.kind, r.stage, (r.batch_id is null) as is_live, r.outcome, r.cost_usd, r.latency_ms,
           coalesce(r.api_key,
                    case when r.created_at < timestamptz '2026-11-09 02:20:00+00' then 'main'
                         when r.kind = 'uir' then 'uir'
                         else 'main' end) as eff_key
      from public.ai_grammar_runs r
     where r.created_at >= p_from and r.created_at < p_to
  ),
  -- report-wide latency per kind/stage/path, independent of the key (live + ok + measured only)
  lat as (
    select e.kind, e.stage, e.is_live,
           count(*)::bigint as n,
           (round(percentile_cont(0.5) within group (order by e.latency_ms)))::int as p50,
           (round(percentile_cont(0.9) within group (order by e.latency_ms)))::int as p90
      from eff e
     where e.is_live and e.outcome = 'ok' and e.latency_ms > 0
     group by e.kind, e.stage, e.is_live
  )
  select e.kind,
         e.stage,
         case when e.is_live then 'live' else 'batch' end,
         e.eff_key,
         count(*)::bigint,
         (count(*) filter (where e.outcome = 'ok'))::bigint,
         (count(*) filter (where e.outcome in ('error', 'refused', 'truncated')))::bigint,
         coalesce(sum(e.cost_usd), 0)::numeric,
         coalesce(l.n, 0)::bigint,
         l.p50,
         l.p90
    from eff e
    left join lat l on l.kind = e.kind and l.stage = e.stage and l.is_live = e.is_live
   group by e.kind, e.stage, e.is_live, e.eff_key, l.n, l.p50, l.p90
$fn$;
revoke execute on function public.ai_grammar_month_metrics(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.ai_grammar_month_metrics(timestamptz, timestamptz) to service_role;
