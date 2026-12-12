-- scripts/sql/backfill_kpi_snapshots.sql
--
-- One-shot script: backfill kpi_daily_snapshots for the past 30 days by
-- calling snapshot_kpis_for_date(d) for each date in
-- (today - 30 days) .. (today - 1 day). The cron RPC handles today itself
-- at 23:55 PHT.
--
-- Idempotent: snapshot_kpis_for_date UPSERTs on (kpi_key, day) — the real
-- kpi_daily_snapshots primary key — so re-running this script is safe.
--
-- Run via mcp__plugin_supabase_supabase__execute_sql on the prod project
-- once after the snapshot_kpis_for_date_rpc migration applies. Re-running is
-- safe (each date is UPSERTed; no duplicate rows accrue).
--
-- Caveats baked into snapshot_kpis_for_date (see spec §3.4.3):
--  - active_workforce_count: flat tail (current value for all historical
--    dates). TODO: reverse-derive from guard_movement_reports.
--  - idof_coverage_pct: current operational denominator across history
--    (no detachment-status audit table exists).

do $$
declare
  d date;
begin
  for d in
    select generate_series(
      (current_date - interval '30 days')::date,
      (current_date - interval '1 day')::date,
      '1 day'::interval
    )::date
  loop
    perform snapshot_kpis_for_date(d);
  end loop;
end $$;
