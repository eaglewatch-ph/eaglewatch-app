-- Rate limiting backing store and atomic counter RPC.
-- See docs/superpowers/specs/2026-05-28-rate-limiting-design.md §1 for
-- the sliding-window math and the no-rollback-on-deny decision.

create table public.rate_limit_buckets (
  bucket_key    text        not null,
  window_start  timestamptz not null,
  count         integer     not null default 0,
  primary key (bucket_key, window_start)
);

create index rate_limit_buckets_window_start_idx
  on public.rate_limit_buckets (window_start);

alter table public.rate_limit_buckets enable row level security;

-- service_role only; no anon/authenticated access.
revoke all on public.rate_limit_buckets from anon, authenticated;
grant all on public.rate_limit_buckets to service_role;

comment on table public.rate_limit_buckets is
  'Sliding-window rate-limit counter. Written exclusively by consume_rate_limit() RPC. Cleanup via pg_cron every 15min retaining 2 hours.';

create or replace function public.consume_rate_limit(
  p_bucket_key text,
  p_window_seconds int,
  p_limit int
)
returns table (
  allowed boolean,
  current_count int,
  retry_after_seconds int
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_window_start  timestamptz;
  v_prev_start    timestamptz;
  v_now           timestamptz := now();
  v_count         int;
  v_prev_count    int;
  v_weighted      numeric;
  v_elapsed       numeric;
begin
  v_window_start := to_timestamp(
    floor(extract(epoch from v_now) / p_window_seconds) * p_window_seconds
  );
  v_prev_start := v_window_start - make_interval(secs => p_window_seconds);

  insert into rate_limit_buckets (bucket_key, window_start, count)
  values (p_bucket_key, v_window_start, 1)
  on conflict (bucket_key, window_start)
    do update set count = rate_limit_buckets.count + 1
  returning count into v_count;

  select coalesce(count, 0) into v_prev_count
    from rate_limit_buckets
    where bucket_key = p_bucket_key
      and window_start = v_prev_start;

  v_elapsed := extract(epoch from v_now) - extract(epoch from v_window_start);
  v_weighted := v_count
    + v_prev_count * (1.0 - v_elapsed / p_window_seconds);

  if v_weighted > p_limit then
    -- No rollback. Denied attempts count against the bucket (intentional;
    -- removes concurrent-rollback race + creates exponential-cooldown effect).
    return query select
      false,
      ceil(v_weighted)::int,
      ceil(p_window_seconds - v_elapsed)::int;
  end if;

  return query select true, ceil(v_weighted)::int, 0;
end;
$$;

revoke all on function public.consume_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.consume_rate_limit(text, int, int) to service_role;

comment on function public.consume_rate_limit(text, int, int) is
  'Atomic sliding-window rate limiter. Returns (allowed, current_count, retry_after_seconds). Called by lib/rate-limit/check.ts. service_role only.';
