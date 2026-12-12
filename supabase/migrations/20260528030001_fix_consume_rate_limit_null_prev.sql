-- Hotfix for the consume_rate_limit RPC shipped in 20260528_030000.
-- Bug: when no prior window exists, `select ... into v_prev_count` left
-- v_prev_count as NULL (PL/pgSQL SELECT INTO with no rows = uninitialized).
-- That made v_weighted := v_count + null * x → null, and the returned
-- current_count came back as null with allowed = true (because null > N
-- evaluates to null, and the IF coerced null to false → fell into the
-- allowed branch with a null count).
--
-- Fix: coerce v_prev_count to 0 via a subquery + coalesce instead of
-- SELECT INTO. Same RPC signature; no app-side changes needed.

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

  -- Defensive against zero rows: coalesce inside a scalar subquery so
  -- v_prev_count is always a non-null integer.
  v_prev_count := coalesce(
    (select count from rate_limit_buckets
       where bucket_key = p_bucket_key and window_start = v_prev_start),
    0
  );

  v_elapsed := extract(epoch from v_now) - extract(epoch from v_window_start);
  v_weighted := v_count
    + v_prev_count * (1.0 - v_elapsed / p_window_seconds);

  if v_weighted > p_limit then
    return query select
      false,
      ceil(v_weighted)::int,
      ceil(p_window_seconds - v_elapsed)::int;
  end if;

  return query select true, ceil(v_weighted)::int, 0;
end;
$$;
