-- consume_rate_limit: a refused call no longer counts, and the retry time it names is one that really works (#2635).
--
-- What was wrong. The limiter decides on a weighted count
--     weighted = count_this_window + count_last_window * (1 - elapsed / window)
-- but when it refused a call it (1) kept the refused call in the stored count, and (2) told the caller to come back
-- at the END of the current window. Those two do not fit together: a caller who waited exactly the named time landed
-- a second or two into the next window, where this window's (full, refusal included) count is now "last window" and
-- still weighs almost 100%, so it was refused again and told to wait another full window. A row held back by the
-- limiter could therefore sit for two hours instead of one.
--
-- What changes (only the refused path; an allowed call is exactly as before):
--   1. A refused call takes its own increment back, so a burst of refused retries cannot lengthen the block.
--   2. retry_after_seconds is the first whole second after which ONE more call would be allowed by the same weighted
--      formula, assuming nobody else calls in the meantime (c = this window's count without the refused call,
--      p = last window's count, L = limit, w = window length, e = seconds elapsed in this window):
--        a) later in THIS window, when p > 0 and L - c - 1 > 0: the weighted count falls as e grows, and
--           (c + 1) + p * (1 - t / w) <= L from t = w * (1 - (L - c - 1) / p), so retry = ceil(t - e);
--        b) otherwise in the NEXT window, where this window's count c becomes "last window":
--           1 + c * (1 - t' / w) <= L from t' = max(0, w * (1 - (L - 1) / c)) (c > 0; 0 when c = 0),
--           so retry = ceil((w - e) + t'). With L = 1 and c > 0 that reaches t' = w, the window after next, where
--           nothing is carried over: that is correct, a limit of 1 cannot pass any earlier.
--      The answer is always at least 1. It is re-checked against the formula and bumped one second if rounding left it
--      a hair short. A limit of 0 or less can never pass, so it keeps naming the end of the window as before.
--
-- Unchanged: signature, return columns, SECURITY DEFINER, search_path (create or replace keeps the existing
-- service_role-only EXECUTE grant from 20260907100000; the revoke/grant is restated at the end only because
-- lint:definer-grants requires it in every file that defines a SECURITY DEFINER function, and the pgTAP test asserts it).
-- No plan_cache_mode pin exists on this function to carry forward.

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
  v_other         int;      -- this window's count without the refused call (c)
  v_t             numeric;  -- seconds into the window (or the next one) from which one more call passes
  v_retry         int;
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
    -- a refused call does not count: take its own increment back
    update rate_limit_buckets
       set count = count - 1
     where bucket_key = p_bucket_key and window_start = v_window_start;
    v_other := v_count - 1;

    if p_limit <= 0 then
      -- can never pass: name the window end, as before
      v_retry := ceil(p_window_seconds - v_elapsed)::int;
    elsif v_prev_count > 0 and p_limit - v_other - 1 > 0 then
      -- (a) later in this window, as last window's weight drains away
      v_t := p_window_seconds * (1 - (p_limit - v_other - 1)::numeric / v_prev_count);
      v_retry := greatest(1, ceil(v_t - v_elapsed))::int;
      if v_elapsed + v_retry < p_window_seconds
         and (v_other + 1) + v_prev_count * (1.0 - (v_elapsed + v_retry) / p_window_seconds) > p_limit then
        v_retry := v_retry + 1;
      end if;
    else
      -- (b) in the next window, where this window's count is the weighted "last window"
      v_t := case when v_other > 0
                  then greatest(0, p_window_seconds * (1 - (p_limit - 1)::numeric / v_other))
                  else 0 end;
      v_retry := greatest(1, ceil((p_window_seconds - v_elapsed) + v_t))::int;
      if v_other > 0
         and v_elapsed + v_retry - p_window_seconds < p_window_seconds
         and 1 + v_other * (1.0 - (v_elapsed + v_retry - p_window_seconds) / p_window_seconds) > p_limit then
        v_retry := v_retry + 1;
      end if;
    end if;

    return query select
      false,
      ceil(v_weighted)::int,
      v_retry;
    return;
  end if;

  return query select true, ceil(v_weighted)::int, 0;
end;
$$;

revoke execute on function public.consume_rate_limit(text, integer, integer) from public, anon, authenticated;
grant  execute on function public.consume_rate_limit(text, integer, integer) to service_role;
