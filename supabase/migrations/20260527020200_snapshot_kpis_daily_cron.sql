-- pg_cron schedule: run snapshot_kpis_for_today() at 23:55 PHT (15:55 UTC) every day.
-- Failures surface in the existing Cron Health card via cron.job_run_details.
--
-- See docs/superpowers/specs/2026-05-27-v3-phase3-wedge-ab-design.md §3.4

do $$
begin
  perform cron.unschedule('snapshot_kpis_daily');
exception when others then
  null;
end $$;

select cron.schedule(
  'snapshot_kpis_daily',
  '55 15 * * *',
  $$select snapshot_kpis_for_today()$$
);
