-- Proof for migrations 20261109100000_ai_grammar_month_metrics.sql + 20261109110000_ai_grammar_runs_api_key.sql (Settings -> AI tab "Usage this month").
-- Run by `supabase test db`; everything rolls back, synthetic rows only (fixed UUIDs, model 'pgtap-model').
-- Fixture runs are dated 2031-01-15 so rows already on a dev stack cannot fall inside the window asked below.
--
-- Under test: public.ai_grammar_month_metrics(p_from, p_to) -> one row per (kind, stage, live|batch).
--   1 calls / ok / failed counts, 'pending' in calls only      2 spend sums
--   3 latency stats ONLY over live + ok + latency_ms > 0       4 batch group has no latency
--   5 the window is [from, to)                                 6 nothing in the window => no rows
--   7 grants: service_role only (anon / authenticated / PUBLIC denied), called for real as each role (after the DROP + CREATE)
--   9 latency is REPORT-WIDE: computed per kind/stage/path over every key together, the same values on each api_key row of the group
--   8 api_key: rows group by the EFFECTIVE key = recorded api_key, else (before 2026-11-09 02:20 UTC -> main; uir kind -> uir; else main)
begin;
create extension if not exists pgtap with schema extensions;
select plan(46);

insert into public.ai_grammar_batches (id, status, request_count)
  values ('a1670000-0000-4000-8000-0000000000b1', 'ended', 4);

-- uir / review / live: ok at 1..6 s (+ one ok at 0 ms, which a live row never records but must not skew the stats),
-- one error at 99999 ms, one refused, one truncated, one pending. 11 calls at $0.10 each.
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, created_at)
select 'uir', 'review', 'pgtap-model', 'ok', ms, 0.1, '2031-01-15 10:00:00+08'
  from unnest(array[1000, 2000, 3000, 4000, 5000, 6000, 0]) as ms;
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, created_at) values
  ('uir', 'review', 'pgtap-model', 'error',     99999, 0.1, '2031-01-15 10:00:00+08'),
  ('uir', 'review', 'pgtap-model', 'refused',   4000,  0.1, '2031-01-15 10:00:00+08'),
  ('uir', 'review', 'pgtap-model', 'truncated', 4000,  0.1, '2031-01-15 10:00:00+08'),
  ('uir', 'review', 'pgtap-model', 'pending',   null,  0.1, '2031-01-15 10:00:00+08');
-- uir / review / batch: 3 ok at latency 0 and one ok that (wrongly) recorded 7777 ms - batch latency is never reported.
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, batch_id, created_at) values
  ('uir', 'review', 'pgtap-model', 'ok', 0,    0.05, 'a1670000-0000-4000-8000-0000000000b1', '2031-01-15 10:00:00+08'),
  ('uir', 'review', 'pgtap-model', 'ok', 0,    0.05, 'a1670000-0000-4000-8000-0000000000b1', '2031-01-15 10:00:00+08'),
  ('uir', 'review', 'pgtap-model', 'ok', 0,    0.05, 'a1670000-0000-4000-8000-0000000000b1', '2031-01-15 10:00:00+08'),
  ('uir', 'review', 'pgtap-model', 'ok', 7777, 0.05, 'a1670000-0000-4000-8000-0000000000b1', '2031-01-15 10:00:00+08');
-- ci / filing / live: a single ok call (row exists with n = 1 - the UI, not SQL, applies the minimum-sample gate).
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, created_at) values
  ('ci', 'filing', 'pgtap-model', 'ok', 2500, 0.2, '2031-01-20 09:00:00+08');
-- window edges: exactly p_to (excluded) and just before p_from (excluded)
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, created_at) values
  ('dar', 'filing', 'pgtap-model', 'ok', 1000, 9, '2031-02-01 00:00:00+08'),
  ('dar', 'filing', 'pgtap-model', 'ok', 1000, 9, '2030-12-31 23:59:59+08');

-- 8: key attribution fixtures. Existing rows above have api_key NULL and 2031 dates (after the cutoff).
--   uir/review/live, recorded api_key = main (e.g. UIR key unset -> fallback): its own group, apart from the NULL (=> uir) rows
--   NULL key rows around the cutoff 2026-11-09 02:20:00 UTC (own 2-minute window, queried below): uir at 02:19:59 => main, uir at 02:20:00 => uir, ci at 02:19:59 and 02:20:00 => main
--   ci/filing/live, recorded api_key = uir: apart from the NULL (=> main) ci row
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, api_key, created_at) values
  ('uir', 'review', 'pgtap-model', 'ok', 1000, 0.3, 'main', '2031-01-15 10:00:00+08'),
  ('ci',  'filing', 'pgtap-model', 'ok', 1000, 0.4, 'uir',  '2031-01-20 09:00:00+08');
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, created_at) values
  ('uir', 'review', 'pgtap-model', 'ok', 1000, 0.5, '2026-11-09 02:19:59+00'),
  ('uir', 'review', 'pgtap-model', 'ok', 1000, 0.7, '2026-11-09 02:20:00+00'),
  ('ci',  'filing', 'pgtap-model', 'ok', 1000, 0.6, '2026-11-09 02:19:59+00'),
  ('ci',  'filing', 'pgtap-model', 'ok', 1000, 0.8, '2026-11-09 02:20:00+00');
-- a recorded key beats the rule on both sides of the cutoff
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, api_key, created_at) values
  ('uir', 'review', 'pgtap-model', 'ok', 1000, 0.9, 'uir', '2026-11-09 02:19:59+00'),
  ('uir', 'review', 'pgtap-model', 'ok', 1000, 1.1, 'main', '2026-11-09 02:20:00+00');

create temp table got as
  select * from public.ai_grammar_month_metrics('2031-01-01 00:00:00+08', '2031-02-01 00:00:00+08');

select is((select count(*) from got), 5::bigint, '0. five groups in the window: uir/review/live/uir, uir/review/live/main, uir/review/batch/uir, ci/filing/live/main, ci/filing/live/uir');

-- 1 + 2 + 3: the live uir group. Latency is report-wide (9): the uir/review/live group also holds the recorded-main 1000 ms row below,
-- so its latency set is 1000, 1000, 2000..6000 (n = 7) and every api_key row of the group carries it.
select is((select calls from got where kind = 'uir' and path = 'live' and api_key = 'uir'),        11::bigint, '1a. live calls = every row in the group, pending included');
select is((select ok_calls from got where kind = 'uir' and path = 'live' and api_key = 'uir'),     7::bigint,  '1b. ok calls');
select is((select failed_calls from got where kind = 'uir' and path = 'live' and api_key = 'uir'), 3::bigint,  '1c. failed = error + refused + truncated (pending in neither)');
select is((select cost_usd from got where kind = 'uir' and path = 'live' and api_key = 'uir'),     1.1::numeric, '2. spend sums all 11 rows');
select is((select latency_n from got where kind = 'uir' and path = 'live' and api_key = 'uir'),    7::bigint,  '3a. latency_n counts live + ok + latency_ms > 0 only (not the 0 ms ok, error, refused, truncated, pending), across both keys');
select is((select latency_p50_ms from got where kind = 'uir' and path = 'live' and api_key = 'uir'), 3000, '3b. p50 over 1, 1, 2..6 s = 3000 ms');
select is((select latency_p90_ms from got where kind = 'uir' and path = 'live' and api_key = 'uir'), 5400, '3c. p90 over 1, 1, 2..6 s = 5400 ms (interpolated, rounded)');

-- 4: the batch group
select is((select calls from got where kind = 'uir' and path = 'batch' and api_key = 'uir'),       4::bigint, '4a. batch calls counted');
select is((select ok_calls from got where kind = 'uir' and path = 'batch' and api_key = 'uir'),    4::bigint, '4b. batch ok calls counted');
select is((select cost_usd from got where kind = 'uir' and path = 'batch' and api_key = 'uir'),    0.2::numeric, '4c. batch spend counted');
select is((select latency_n from got where kind = 'uir' and path = 'batch' and api_key = 'uir'),   0::bigint, '4d. batch rows never feed latency (even one that recorded 7777 ms)');
select is((select latency_p50_ms from got where kind = 'uir' and path = 'batch' and api_key = 'uir'), null, '4e. batch group p50 is null');
select is((select latency_p90_ms from got where kind = 'uir' and path = 'batch' and api_key = 'uir'), null, '4f. batch group p90 is null');

-- the single-call filing group
select is((select stage || '/' || calls || '/' || latency_n || '/' || latency_p50_ms from got where kind = 'ci' and api_key = 'main'), 'filing/1/2/1750', '4g. ci filing main row: one call of its own, but the report-wide latency covers both keys (2500 + the uir row 1000): n = 2, p50 = 1750');

-- 5: [from, to)
select is((select count(*) from got where kind = 'dar'), 0::bigint, '5. rows at exactly p_to and just before p_from are excluded');

-- 6: an empty window returns no rows
select is((select count(*) from public.ai_grammar_month_metrics('2032-01-01 00:00:00+08', '2032-02-01 00:00:00+08')), 0::bigint, '6. empty window => no rows');

-- 8: api_key grouping (2031 window)
select is((select calls from got where kind = 'uir' and path = 'live' and api_key = 'main'), 1::bigint, '8a. a recorded api_key = main on a uir row is its own group');
select is((select cost_usd from got where kind = 'uir' and path = 'live' and api_key = 'main'), 0.3::numeric, '8b. ...with only its own spend');
select is((select cost_usd from got where kind = 'uir' and path = 'live' and api_key = 'uir'), 1.1::numeric, '8c. the NULL-key uir rows after the cutoff stay in the uir group (uninfluenced by the recorded main row)');
select is((select cost_usd from got where kind = 'ci' and api_key = 'uir'), 0.4::numeric, '8d. a recorded api_key = uir on a ci row is its own group');
select is((select count(*) from got where api_key not in ('main', 'uir') or api_key is null), 0::bigint, '8e. api_key is never null or anything else in the result');

-- 8f-j: the cutoff rule for NULL-key rows (own narrow window)
create temp table got_cut as
  select * from public.ai_grammar_month_metrics('2026-11-09 02:19:00+00', '2026-11-09 02:21:00+00');
select is((select cost_usd from got_cut where kind = 'uir' and api_key = 'main'), 0.5 + 1.1, '8f. uir NULL-key before the cutoff => main (plus the recorded-main row)');
select is((select cost_usd from got_cut where kind = 'uir' and api_key = 'uir'), 0.7 + 0.9, '8g. uir NULL-key at/after the cutoff => uir (plus the recorded-uir row)');
select is((select cost_usd from got_cut where kind = 'ci' and api_key = 'main'), 0.6 + 0.8, '8h. ci NULL-key rows => main on both sides of the cutoff');
select is((select count(*) from got_cut), 3::bigint, '8i. exactly three groups in the cutoff window (uir/main, uir/uir, ci/main)');
select is((select count(*) from got_cut where kind = 'ci' and api_key = 'uir'), 0::bigint, '8j. a ci row is never attributed to uir by the rule');

select throws_ok($$insert into public.ai_grammar_runs (kind, stage, model, outcome, api_key, created_at) values ('uir', 'review', 'pgtap-model', 'ok', 'other', '2031-01-15 10:00:00+08')$$, '23514', null, '8k. api_key accepts only main / uir (or null)');
select lives_ok($$insert into public.ai_grammar_runs (kind, stage, model, outcome, api_key, created_at) values ('uir', 'review', 'pgtap-model', 'ok', null, '2031-01-15 10:00:00+08')$$, '8l. a NULL api_key is allowed (rows from before the column, pending rows)');

-- 9: latency is report-wide, never split by key (the Codex example)
-- ias/review/live: 6 ok calls of 1 s on the main key + 5 ok calls of 60 s on the uir key; inspection/review/live: 4 + 4 calls.
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, api_key, created_at)
select 'ias', 'review', 'pgtap-model', 'ok', 1000, 0.01, 'main', '2032-03-10 10:00:00+08' from generate_series(1, 6);
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, api_key, created_at)
select 'ias', 'review', 'pgtap-model', 'ok', 60000, 0.02, 'uir', '2032-03-10 10:00:00+08' from generate_series(1, 5);
insert into public.ai_grammar_runs (kind, stage, model, outcome, latency_ms, cost_usd, api_key, created_at)
select 'inspection', 'review', 'pgtap-model', 'ok', 2000, 0.01, k, '2032-03-10 10:00:00+08' from unnest(array['main', 'uir']) as k, generate_series(1, 4);
create temp table got_lat as
  select * from public.ai_grammar_month_metrics('2032-03-01 00:00:00+08', '2032-04-01 00:00:00+08');
select is((select count(*) from got_lat), 4::bigint, '9a. four groups: ias main/uir, inspection main/uir');
select is((select latency_p90_ms from got_lat where kind = 'ias' and api_key = 'main'), 60000, '9b. ias main row carries the report-wide p90 (60 s), not its own 1 s');
select is((select latency_p90_ms from got_lat where kind = 'ias' and api_key = 'uir'), 60000, '9c. ias uir row carries the same report-wide p90');
select is((select latency_p50_ms from got_lat where kind = 'ias' and api_key = 'uir'), 1000, '9d. report-wide p50 over 6 x 1 s + 5 x 60 s = 1 s on both rows');
select is((select count(distinct latency_n) from got_lat where kind = 'ias'), 1::bigint, '9e. both ias rows carry the same latency_n...');
select is((select max(latency_n) from got_lat where kind = 'ias'), 11::bigint, '9f. ...counting every key (6 + 5), not the larger key');
select is((select calls from got_lat where kind = 'ias' and api_key = 'main'), 6::bigint, '9g. calls stay per key (main 6)');
select is((select calls from got_lat where kind = 'ias' and api_key = 'uir'), 5::bigint, '9h. calls stay per key (uir 5)');
select is((select min(latency_n) from got_lat where kind = 'inspection'), 8::bigint, '9i. 4 + 4 calls: each key row carries latency_n = 8 (a UI minimum of 5 is met)');
select is((select count(distinct latency_p90_ms) from got_lat where kind = 'inspection'), 1::bigint, '9j. ...and the same p90 on both key rows');
select is((select latency_p50_ms from got_lat where kind = 'inspection' and api_key = 'uir'), 2000, '9k. ...which is the combined p50');

-- 7: grants
select ok(not has_function_privilege('anon', 'public.ai_grammar_month_metrics(timestamptz,timestamptz)', 'EXECUTE'), '7a. anon cannot execute it');
select ok(not has_function_privilege('authenticated', 'public.ai_grammar_month_metrics(timestamptz,timestamptz)', 'EXECUTE'), '7b. authenticated cannot execute it');
select ok(has_function_privilege('service_role', 'public.ai_grammar_month_metrics(timestamptz,timestamptz)', 'EXECUTE'), '7c. service_role can execute it');

set local role service_role;
select is((select count(*) from public.ai_grammar_month_metrics('2031-01-01 00:00:00+08', '2031-02-01 00:00:00+08')), 5::bigint, '7d. called as service_role it returns the same groups');
set local role authenticated;
select throws_ok($$select * from public.ai_grammar_month_metrics('2031-01-01 00:00:00+08', '2031-02-01 00:00:00+08')$$, '42501', null, '7e. called as authenticated it is refused');
set local role anon;
select throws_ok($$select * from public.ai_grammar_month_metrics('2031-01-01 00:00:00+08', '2031-02-01 00:00:00+08')$$, '42501', null, '7f. called as anon it is refused');
reset role;

select * from finish();
rollback;
