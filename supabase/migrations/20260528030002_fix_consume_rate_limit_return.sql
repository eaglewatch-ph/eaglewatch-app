-- Hotfix #2 for the consume_rate_limit RPC.
-- Bug: PL/pgSQL `return query` accumulates rows in the result set rather
-- than returning. The deny branch issued one row, then fell through to the
-- allow branch and issued a second row — callers saw two rows per call,
-- one with allowed=false (correct) and one with allowed=true (wrong).
--
-- Fix: `return;` after the deny branch's `return query` to exit early.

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
    return;
  end if;

  return query select true, ceil(v_weighted)::int, 0;
end;
$$;
