-- Cleanup job for rate_limit_buckets. Retains 2 hours; runs every 15 minutes.
-- Longest window in use is 1hr (spec §2.1), so 2hr buffer guarantees the
-- sliding-window prev-bucket lookup always finds rows that should exist.

create or replace function public.rate_limit_buckets_cleanup()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from rate_limit_buckets
    where window_start < now() - interval '2 hours';
end;
$$;

revoke all on function public.rate_limit_buckets_cleanup() from public, anon, authenticated;
grant execute on function public.rate_limit_buckets_cleanup() to service_role;

comment on function public.rate_limit_buckets_cleanup() is
  'Deletes rate_limit_buckets rows older than 2 hours. Scheduled via pg_cron every 15min.';

select cron.schedule(
  'rate_limit_buckets_cleanup',
  '*/15 * * * *',
  $$select public.rate_limit_buckets_cleanup()$$
);
