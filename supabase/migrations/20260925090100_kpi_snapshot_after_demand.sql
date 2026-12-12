-- 20260925090100_kpi_snapshot_after_demand.sql
-- Reschedule the snapshot_kpis_daily pg_cron job from 23:55 to 23:58 PHT so
-- it reads demand_snapshots AFTER compute_demand_snapshot's insert commits,
-- not while it's mid-transaction.
--
-- Both jobs are scheduled at the SAME minute (55 15 * * * = 23:55 PHT):
--   demand-daily-snapshot: SELECT public.compute_demand_snapshot(...)
--   snapshot_kpis_daily:   select snapshot_kpis_for_today()
-- and pg_cron does not order same-minute jobs against each other.
-- snapshot_kpis_for_today() computes idof_coverage_pct as
-- 100 * sum(on_duty_count) / sum(regular_ds_count + regular_ns_count) FROM
-- demand_snapshots WHERE snapshot_date = today — a query against a table
-- compute_demand_snapshot is, on a bad night, still writing. Measured on
-- prod 2026-09-23 (cron.job_run_details, UTC): kpi job started 15:55:00.0399,
-- demand job started 15:55:00.0386 and didn't finish until 15:55:00.617 — the
-- KPI read landed inside the demand job's still-open transaction, saw zero
-- rows for today, and idof_coverage_pct's CASE branch (sum(...) > 0) fell
-- through to NULL. This isn't a one-off: idof_coverage_pct has been NULL for
-- every night since 2026-06-12 (148 consecutive days as of 2026-09-24; only
-- 12 non-NULL rows exist total, the last dated 2026-06-11) — the AdminDashboard
-- IDOF Coverage sparkline (app/dashboard/admin/AdminDashboard.tsx ~L345,
-- ~L356) has been rendering empty for over three months.
--
-- THE FIX moves ONLY snapshot_kpis_daily to 58 15 * * * (23:58 PHT) — three
-- minutes after demand-daily-snapshot's 55, comfortably clear of its ~0.6s
-- runtime. demand-daily-snapshot is NOT touched (still 55 15 * * *).
-- snapshot_kpis_for_today() derives its own date independently —
-- `v_today := (now() at time zone 'Asia/Manila')::date` — read read-only off
-- prod (rpsofnajoxtapqclvfyp) on 2026-09-24 to confirm before picking 58:
-- 23:58 PHT is still the same Manila calendar date as 23:55 PHT (both are
-- before the midnight rollover), so moving the run 3 minutes later cannot
-- push it onto tomorrow's date. Nothing else in the function depends on the
-- specific minute of the 15:xx UTC hour it runs in.
--
-- FORWARD-ONLY ON PURPOSE — NOT backfilling the 148 NULL idof_coverage_pct
-- rows here. snapshot_kpis_for_date(d) (the date-parameterized sister RPC,
-- 20260530120000) COULD be called once per missing day, but it would
-- overwrite that day's ENTIRE kpi_daily_snapshots row, and several of its
-- other six KPIs are only partly date-scoped:
--   idof_coverage_pct              — demand_snapshots WHERE snapshot_date=d: safe.
--   soundoff_compliance_pct_mcdo_ps — dtr_entries/guard_soundoffs scoped by
--                                     work_date/submitted_at=d: safe.
--   dar_compliance_pct (numerator) — dar_entries WHERE work_date=d: safe.
--   sa_stores_overdue_count        — last inspection <= d, overdue vs d-14: safe.
--   manhour_deviation_wk_hrs       — dtr_entries actuals ARE week-scoped to d,
--                                     but the "authorized" side reads
--                                     detachments.status/ds_count/ns_count as
--                                     of TODAY, not as of week-containing-d.
--   dar_compliance_pct (denominator) — "enrolled" reads detachments
--                                     .is_dar_enabled/.status as of TODAY.
--   open_guard_requests_count      — guard_requests.status IN
--                                     ('pending','flagged'), not date-scoped
--                                     AT ALL: always today's open count.
--   active_workforce_count         — employees.status, not date-scoped AT
--                                     ALL: always today's headcount.
-- A backfill run today would stamp TODAY's detachment roster/DAR enrollment,
-- open guard-request count and active workforce count onto each of the 148
-- historical days alongside a correct (date-scoped) idof_coverage_pct — a
-- mix of real-then and real-now numbers in one row. That's an owner call,
-- not this migration's: it only fixes tonight onward.
--
-- Idempotent, same guard/pattern as
-- supabase/migrations/20260611120000_reschedule_demand_daily_snapshot.sql:
-- no-ops when pg_cron isn't installed (local/CI), unschedules first if the
-- job already exists under this name.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'snapshot_kpis_daily') THEN
      PERFORM cron.unschedule('snapshot_kpis_daily');
    END IF;
    PERFORM cron.schedule(
      'snapshot_kpis_daily',
      '58 15 * * *',
      $cmd$ select snapshot_kpis_for_today() $cmd$
    );
  END IF;
END $$;

-- ── Postcondition (accumulate, raise once) ──────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_kpi_schedule text;
  v_demand_schedule text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    SELECT schedule INTO v_kpi_schedule FROM cron.job WHERE jobname = 'snapshot_kpis_daily';
    IF v_kpi_schedule IS DISTINCT FROM '58 15 * * *' THEN
      problems := problems || format('snapshot_kpis_daily schedule is %s, expected 58 15 * * *', coalesce(v_kpi_schedule, 'NULL (job missing)'));
    END IF;

    SELECT schedule INTO v_demand_schedule FROM cron.job WHERE jobname = 'demand-daily-snapshot';
    IF v_demand_schedule IS DISTINCT FROM '55 15 * * *' THEN
      problems := problems || format('demand-daily-snapshot schedule is %s, expected unchanged 55 15 * * *', coalesce(v_demand_schedule, 'NULL (job missing)'));
    END IF;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20260925090100: % postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
