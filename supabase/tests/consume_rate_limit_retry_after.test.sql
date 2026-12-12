-- Proof for 20270107100400_consume_rate_limit_true_retry_after.sql (#2635), run by `supabase test db`.
--
-- Under test: public.consume_rate_limit(bucket_key, window_seconds, limit) (SECURITY DEFINER, service_role-only EXECUTE).
-- Failures this file catches:
--   * a REFUSED call is still added to the stored count, so retries that keep being refused lengthen their own block;
--   * the retry_after_seconds it names is not a time at which one more call is allowed (the issue's burst: the named
--     deadline lands a second into the next window, where the full window still weighs ~100%, and is refused again), or it
--     is far later than needed (waits a window longer than the weighted formula requires);
--   * an allowed call changed;
--   * EXECUTE leaking to anon / authenticated / PUBLIC.
-- The wall clock cannot move inside a transaction, so "the caller honours the named delay" is judged by an independent
-- oracle (would_pass) that re-evaluates the weighted formula at elapsed + delay, rolling the window over when needed:
-- the named delay must pass, and one second less must not.
--
-- Synthetic keys only ('pgtap-rl-*'); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

-- seconds elapsed inside the current window of length w (the same arithmetic the function uses)
create function pg_temp.el(w int) returns numeric language sql as $f$
  select extract(epoch from now()) - floor(extract(epoch from now()) / w) * w
$f$;
-- start of the current window of length w
create function pg_temp.ws(w int) returns timestamptz language sql as $f$
  select to_timestamp(floor(extract(epoch from now()) / w) * w)
$f$;
-- ORACLE: would ONE more call be allowed r seconds from now, if nobody else calls? c = this window's count (refused call
-- not counted), p = last window's count. Past the window end this window's count becomes the weighted "last window".
create function pg_temp.would_pass(c int, p int, lim int, w int, e numeric, r int) returns boolean language sql as $f$
  select case
    when e + r < w     then (c + 1) + p * (1 - (e + r) / w) <= lim
    when e + r < 2 * w::numeric then 1 + c * (1 - (e + r - w) / w) <= lim
    else 1 <= lim end
$f$;
create function pg_temp.stored(k text, at timestamptz) returns int language sql as $f$
  select count from public.rate_limit_buckets where bucket_key = k and window_start = at
$f$;
create temp table t_r(k text primary key, allowed boolean, cnt int, retry int);
create function pg_temp.call(tag text, k text, w int, lim int) returns void language sql as $f$
  insert into t_r select tag, allowed, current_count, retry_after_seconds from public.consume_rate_limit(k, w, lim)
  on conflict (k) do update set allowed = excluded.allowed, cnt = excluded.cnt, retry = excluded.retry
$f$;

-- ===== allow path (unchanged): under the limit every call passes, count and retry reported as before ======================
select pg_temp.call('a1', 'pgtap-rl-allow', 3600, 3);
select is((select allowed from t_r where k = 'a1'), true, 'under the limit: the first call is allowed');
select is((select retry from t_r where k = 'a1'), 0, 'allowed: retry_after_seconds is 0');
select pg_temp.call('a2', 'pgtap-rl-allow', 3600, 3);
select pg_temp.call('a3', 'pgtap-rl-allow', 3600, 3);
select is((select cnt from t_r where k = 'a3'), 3, 'allowed: current_count reports the running count (3 of 3)');
select is((select allowed from t_r where k = 'a3'), true, 'the call that reaches the limit exactly is still allowed');

-- ===== deny: a refused call does not count ============================================================================
select pg_temp.call('d1', 'pgtap-rl-allow', 3600, 3);
select is((select allowed from t_r where k = 'd1'), false, 'over the limit: the call is denied');
select is(pg_temp.stored('pgtap-rl-allow', pg_temp.ws(3600)), 3, 'a denied call is not counted: the stored count stays at the limit');
select pg_temp.call('d2', 'pgtap-rl-allow', 3600, 3);
select pg_temp.call('d3', 'pgtap-rl-allow', 3600, 3);
select is(pg_temp.stored('pgtap-rl-allow', pg_temp.ws(3600)), 3, 'a burst of refused retries cannot raise the stored count');
select is((select allowed from t_r where k = 'd3'), false, 'and the key stays denied within the window');

-- ===== the issue (#2635): limit consumed in one window, refusal at the end of it ========================================
-- 75 of 75 used in this window, nothing before: the 76th is refused. The old answer (window end) lands where the full
-- window still weighs ~100% and is refused again; the right answer is the window end PLUS the time 1/75 of the window.
insert into public.rate_limit_buckets (bucket_key, window_start, count) values ('pgtap-rl-burst', pg_temp.ws(3600), 75);
select pg_temp.call('b1', 'pgtap-rl-burst', 3600, 75);
select is((select allowed from t_r where k = 'b1'), false, 'burst: the 76th call is refused');
select is(pg_temp.stored('pgtap-rl-burst', pg_temp.ws(3600)), 75, 'burst: the refused call is not in the stored count');
select ok((select retry from t_r where k = 'b1') >= 1, 'burst: the named delay is at least 1 second');
select ok(pg_temp.would_pass(75, 0, 75, 3600, pg_temp.el(3600), (select retry from t_r where k = 'b1')),
          'burst: honouring the named delay gets the next call ALLOWED');
select ok(not pg_temp.would_pass(75, 0, 75, 3600, pg_temp.el(3600), (select retry from t_r where k = 'b1') - 1),
          'burst: one second earlier would still be refused (the delay is not padded)');
select ok(not pg_temp.would_pass(75, 0, 75, 3600, pg_temp.el(3600), ceil(3600 - pg_temp.el(3600))::int),
          'burst: the OLD answer (the window end) would have been refused again, which is the bug');

-- ===== previous window full (p = limit + 1), this window empty: wait only until the weight drains =========================
-- Window length is chosen so only ~50 s have elapsed in it (an epoch-aligned grid the wall clock cannot be moved on), which
-- makes the refusal certain; the previous window's row sits at the epoch.
create temp table t_w as select (floor(extract(epoch from now()))::int - 50) as w;
insert into public.rate_limit_buckets (bucket_key, window_start, count)
  select 'pgtap-rl-prev', to_timestamp(0), 76;
select pg_temp.call('p1', 'pgtap-rl-prev', (select w from t_w), 75);
select is((select allowed from t_r where k = 'p1'), false, 'full previous window: the first call of the new window is refused');
select is(pg_temp.stored('pgtap-rl-prev', pg_temp.ws((select w from t_w))), 0, 'full previous window: the refused call leaves this window at 0');
select ok(pg_temp.would_pass(0, 76, 75, (select w from t_w), pg_temp.el((select w from t_w)), (select retry from t_r where k = 'p1')),
          'full previous window: honouring the named delay gets the next call ALLOWED');
select ok(not pg_temp.would_pass(0, 76, 75, (select w from t_w), pg_temp.el((select w from t_w)), (select retry from t_r where k = 'p1') - 1),
          'full previous window: one second earlier would still be refused');
select ok((select retry from t_r where k = 'p1') < ceil((select w from t_w) - pg_temp.el((select w from t_w))),
          'full previous window: the delay is shorter than waiting out the whole window (the old, over-long answer)');

-- ===== limit 1 (nothing carries over only two windows on) and limits that can never pass ================================
insert into public.rate_limit_buckets (bucket_key, window_start, count) values ('pgtap-rl-one', pg_temp.ws(3600), 1);
select pg_temp.call('o1', 'pgtap-rl-one', 3600, 1);
select is((select allowed from t_r where k = 'o1'), false, 'limit 1, already used: refused');
select ok(pg_temp.would_pass(1, 0, 1, 3600, pg_temp.el(3600), (select retry from t_r where k = 'o1'))
          and not pg_temp.would_pass(1, 0, 1, 3600, pg_temp.el(3600), (select retry from t_r where k = 'o1') - 1),
          'limit 1: the named delay is the first second that passes (a whole window later is not enough)');
select pg_temp.call('z1', 'pgtap-rl-zero', 3600, 0);
select is((select retry from t_r where k = 'z1'), ceil(3600 - pg_temp.el(3600))::int, 'limit 0 can never pass: it names the window end, as before');
select is(coalesce(pg_temp.stored('pgtap-rl-zero', pg_temp.ws(3600)), 0), 0, 'limit 0: nothing is left counted');

-- ===== grants: service_role only ==========================================================================================
select is(has_function_privilege('service_role', 'public.consume_rate_limit(text,integer,integer)', 'EXECUTE'), true, 'service_role may execute');
select is(has_function_privilege('authenticated', 'public.consume_rate_limit(text,integer,integer)', 'EXECUTE')
          or has_function_privilege('anon', 'public.consume_rate_limit(text,integer,integer)', 'EXECUTE')
          or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.consume_rate_limit(text,integer,integer)'::regprocedure and a.grantee = 0),
          false, 'neither authenticated, anon nor PUBLIC may execute');
set local role authenticated;
select throws_ok($$ select * from public.consume_rate_limit('pgtap-rl-deny', 3600, 5) $$, '42501', null, 'authenticated is refused (42501)');
set local role anon;
select throws_ok($$ select * from public.consume_rate_limit('pgtap-rl-deny', 3600, 5) $$, '42501', null, 'anon is refused (42501)');
reset role;

select * from finish();
rollback;
