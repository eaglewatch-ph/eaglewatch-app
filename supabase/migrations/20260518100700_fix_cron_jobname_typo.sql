-- Renames cron job from typoed "managerialize" → "materialize"

SELECT cron.unschedule('guard-requests-managerialize')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'guard-requests-managerialize');

SELECT cron.schedule(
  'guard-requests-materialize',
  '0 16 * * *',
  $$ SELECT public.cron_materialize_due_requests(); $$
);
