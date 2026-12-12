-- Weekly retention sweep for the admin-read access log. Trims rows older
-- than 6 months. Runs Sundays at 02:00 PHT (Saturday 18:00 UTC) so it
-- doesn't compete with the daily materialization cron.

SELECT cron.unschedule('guard-request-access-log-retention')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'guard-request-access-log-retention');

SELECT cron.schedule(
  'guard-request-access-log-retention',
  '0 18 * * 6',  -- Saturdays 18:00 UTC = Sundays 02:00 PHT
  $$ DELETE FROM public.guard_request_access_log WHERE viewed_at < now() - interval '6 months' $$
);
