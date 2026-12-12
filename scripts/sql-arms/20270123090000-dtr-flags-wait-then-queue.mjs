// scripts/sql-arms/20270123090000-dtr-flags-wait-then-queue.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #3099 / #3114 / #2963: the CROSS-SESSION proof for supabase/migrations/20270123090000_dtr_flags_wait_then_queue.sql ("wait briefly, then queue"). The single-session behaviour under the real triggers
// (the drain repairs a queued key, no JWT, denied to anon / authenticated) is supabase/tests/guard_soundoff_locked_writes.test.sql.
// THE WORLD is a mini-schema: dtr_entries, the flag trigger, authorized_guards_on_date as a stand-in (sites SA, SC, SX, SY authorize ONE guard, SB / SK none, SZ raises, SS takes 150 ms) and the LIVE bodies of trg_recompute_dtr_flags and recompute_dtr_flags
// of 20270121090000 (the pre-fix state), cut out of that migration, so this migration's md5 pre-check runs for real. The payload is the migration from its pre-check to its postconditions. A stub `cron` schema stands in for pg_cron.
// CONTROLS. "PRE-FIX" arms run the live 20270121090000 body (payload = a no-op) and assert the production failure happens (exactly one 40P01, a stale flag). MUTATION arms run the payload with ONE statement removed and assert the
// failure that statement stops. Sessions are gated on real lock state (a row held, an advisory key granted, a backend blocked), never on sleeps; a race that did not happen fails the arm.
import fs from 'node:fs'
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270123090000_dtr_flags_wait_then_queue.sql'
const PREV = 'supabase/migrations/20270121090000_dtr_flags_recompute_old_site.sql'
const LIVE = slice(PREV, '-- BEGIN DTR FLAGS RESTATED', '-- END DTR FLAGS RESTATED')
const PAYLOAD = slice(MIG, 'do $pre$', '$post$;')
const NOPOST = PAYLOAD.slice(0, PAYLOAD.indexOf('-- 8. Postconditions'))
const NOOP = 'SELECT 1;'
// a mutation arm's payload: ONE exact text replaced in the migration (a missing text throws: never a silent no-op)
const mut = (from, to, label) => {
  const next = typeof from === 'string' ? NOPOST.replace(from, () => to) : NOPOST.replace(from, to)
  if (next === NOPOST) throw new Error(`control ${label}: text not found in the migration`)
  return next
}
const D3_BLOCK = /  IF current_setting\('ew\.dtr_flags_defer', true\) = 'on' THEN\n    RETURN false;\n  END IF;\n/
const ISO_BLOCK = /  IF current_setting\('transaction_isolation'\) <> 'read committed' THEN\n[^\n]*\n  END IF;\n/
const OLD_ENQUEUE = /INSERT INTO public\.dtr_flags_dirty \(detachment_id, work_date\) VALUES \(OLD\.detachment_id, OLD\.work_date\);/g

// the documented ROLLBACK, executable: Tx1 and Tx2 of the migration header with the "--   " prefix stripped
const L = fs.readFileSync(MIG, 'utf8').split('\n')
const strip = (l) => (l === '--' ? '' : l.replace(/^--   /, ''))
const i1 = L.indexOf('--   Tx1:'), i2 = L.indexOf('--   Tx2:')
if (i1 < 0 || i2 < 0) throw new Error('rollback blocks not found in the migration')
const TX1 = L.slice(i1 + 1, i2).map(strip).join('\n')
const TX2 = L.slice(i2 + 1, L.indexOf('--   commit;', i2) + 1).map(strip).join('\n')
const TX2_SHORT = TX2.replace("lock_timeout = '5s'", "lock_timeout = '300ms'")
if (TX2_SHORT === TX2 || !TX1.includes('begin;') || !TX2.includes('drop table public.dtr_flags_dirty;')) throw new Error('rollback blocks are not what the arms expect')
// the naive rollback of the control: the historical trigger function and definition restored in Tx1
const HIST = TX2.slice(TX2.indexOf('CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags()'), TX2.indexOf('drop function public.drain_dtr_flags_dirty'))

const SA = id(101), SB = id(102), SC = id(103), SX = id(104), SY = id(105), SK = id(106), SZ = id(107), SS = id(108)
const D1 = '2026-03-17', D2 = '2026-03-18', D3 = '2026-03-19'
const cid = (n) => id(400 + n)
const gid = (n) => id(500 + n)
const ins = (n, site, date, cols = '', vals = '') => `INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status${cols}) VALUES ('${cid(n)}', '${gid(n)}', ${site ? `'${site}'` : 'NULL'}, '${date}', 'present'${vals});`
const flag = (n) => `(SELECT flag_type FROM public.dtr_entries WHERE id = '${cid(n)}')`
const q = (site, date) => `(SELECT count(*) FROM public.dtr_flags_dirty WHERE detachment_id = '${site}' AND work_date = '${date}')`
const res = (who) => `(SELECT string_agg(outcome, ',' ORDER BY outcome) FROM public.race_results WHERE session = '${who}')`
const DRAIN = `DO $dr$ BEGIN PERFORM public.drain_dtr_flags_dirty(); END $dr$;`
const stale = (n, f = 'duplicate_soundoff') => `UPDATE public.dtr_entries SET flag_type = '${f}' WHERE id = '${cid(n)}';`

const fixture = `
CREATE TABLE public.dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id uuid NOT NULL, detachment_id uuid, work_date date, status text,
  time_in timestamptz, time_out timestamptz, hours_rendered numeric, hours_worked numeric,
  is_extension boolean DEFAULT false, is_undertime boolean DEFAULT false, flag_type text);
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.sa_coverup_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), dtr_entry_id uuid NOT NULL REFERENCES public.dtr_entries(id));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dtr_entries, public.race_results TO authenticated, service_role;
-- a stub of pg_cron: the job table and the two functions the migration calls
CREATE SCHEMA cron;
CREATE TABLE cron.job (jobid bigserial PRIMARY KEY, jobname text UNIQUE, schedule text, command text, active boolean DEFAULT true);
CREATE FUNCTION cron.schedule(p_name text, p_schedule text, p_command text) RETURNS bigint LANGUAGE sql AS $f$
  INSERT INTO cron.job (jobname, schedule, command) VALUES (p_name, p_schedule, p_command) ON CONFLICT (jobname) DO UPDATE SET schedule = EXCLUDED.schedule, command = EXCLUDED.command RETURNING jobid $f$;
CREATE FUNCTION cron.unschedule(p_name text) RETURNS boolean LANGUAGE sql AS $f$ WITH d AS (DELETE FROM cron.job WHERE jobname = p_name RETURNING 1) SELECT count(*) > 0 FROM d $f$;
-- the stand-in for the IDOF-derived headcount: SA / SC / SX / SY authorize one guard, SB and SK none (never judged), SZ raises (a key that always fails)
CREATE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date) RETURNS integer LANGUAGE plpgsql STABLE AS $f$
BEGIN
  IF p_detachment_id = '${SZ}' THEN RAISE EXCEPTION 'boom'; END IF;
  IF p_detachment_id = '${SS}' THEN PERFORM pg_sleep(0.15); END IF;   -- a slow key: each recompute succeeds (no lock timeout) but takes 150 ms, like a wait that ends just under the 200 ms budget
  RETURN CASE WHEN p_detachment_id IN ('${SA}', '${SC}', '${SX}', '${SY}') THEN 1 END;
END $f$;
-- true while ANOTHER transaction holds the row's lock (the probe locks NOWAIT in a subtransaction that is rolled back)
CREATE FUNCTION public.arm_row_held(p_id uuid) RETURNS boolean LANGUAGE plpgsql AS $f$
BEGIN
  BEGIN
    PERFORM 1 FROM public.dtr_entries WHERE id = p_id FOR UPDATE NOWAIT;
    RAISE EXCEPTION 'free' USING ERRCODE = 'P0099';
  EXCEPTION WHEN lock_not_available THEN RETURN true; WHEN SQLSTATE 'P0099' THEN RETURN false;
  END;
END $f$;
-- locks every row of p_ids at once, then lets them go one by one, 120 ms apart, p_ids[n] first and p_ids[1] last (a subtransaction's row lock ends when it is rolled back): a scan that meets them in the order p_ids[n] .. p_ids[1] waits just under 200 ms at EVERY row. The innermost level first waits until s2's drain call is running, so the clock starts with the drain
CREATE FUNCTION public.arm_chain(p_ids uuid[], p_i int) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  IF p_i > cardinality(p_ids) THEN RETURN; END IF;
  BEGIN
    PERFORM 1 FROM public.dtr_entries WHERE id = p_ids[p_i] FOR NO KEY UPDATE;
    PERFORM public.arm_chain(p_ids, p_i + 1);
    IF p_i = cardinality(p_ids) THEN
      FOR i IN 1..1500 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.state = 'active' AND a.query LIKE '%public.drain_dtr_flags_dirty()%');
        PERFORM pg_sleep(0.01);
      END LOOP;
    END IF;
    PERFORM pg_sleep(0.12);
    RAISE EXCEPTION 'release' USING ERRCODE = 'P0098';
  EXCEPTION WHEN SQLSTATE 'P0098' THEN NULL;
  END;
END $f$;
${LIVE}
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.trg_recompute_dtr_flags() TO service_role;
CREATE TRIGGER trg_dtr_recompute_flags AFTER INSERT OR UPDATE OF time_in, time_out, hours_worked, hours_rendered, status, is_extension, is_undertime, detachment_id
  ON public.dtr_entries FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_dtr_flags();
`

// ---- gates -----------------------------------------------------------------------------------------------------------
const poll = (cond, msg, n = 1500) => `DO $p$ DECLARE i int; BEGIN FOR i IN 1..${n} LOOP PERFORM pg_stat_clear_snapshot(); IF ${cond} THEN RETURN; END IF; PERFORM pg_sleep(0.01); END LOOP; RAISE EXCEPTION 'race setup: ${msg}'; END $p$;`
const held = (n) => `public.arm_row_held('${cid(n)}')`
const advBy = (app) => `EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND l.granted AND a.application_name = '${app}')`
const blockedOnMe = `EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock')`
const AX_BY_S1 = `EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'relation' AND l.relation = 'public.dtr_entries'::regclass AND l.mode = 'AccessExclusiveLock' AND l.granted AND a.application_name = 'race_s1')`
const S2_DONE = `EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2')`
// s1 holds its transaction until the condition; the marker comment lets s2 know s1 is in its hold
const HOLD = (cond, msg) => poll(cond, msg).replace('DO $p$', 'DO $p$ /* s1_holding */')
const S1_HOLDING = poll(`EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_holding%')`, 's1 never reached its hold')
const dead = (who, stmt) => `DO $d$ BEGIN ${stmt} INSERT INTO public.race_results VALUES ('${who}', 'ok'); EXCEPTION WHEN deadlock_detected THEN INSERT INTO public.race_results VALUES ('${who}', '40P01'); END $d$;`
// two writers: each locks its own cell, waits until the other holds its cell, then runs its statement(s)
const crossed = (who, mine, other, stmt) => `BEGIN;
SELECT 1 FROM public.dtr_entries WHERE id = '${cid(mine)}' FOR UPDATE;
${poll(held(other), 'the other writer never locked its cell')}
${dead(who, stmt)}
SELECT pg_sleep(0.6);
COMMIT;`

// ---- #3099: two departures from one site ------------------------------------------------------------------------------
const SET_3099 = `${ins(1, SA, D1)} ${ins(2, SA, D1)} ${ins(3, SA, D1)}`   // 3 present at a one-guard site: all duplicate_soundoff
const R3099 = { s1: crossed('s1', 1, 2, `UPDATE public.dtr_entries SET detachment_id = '${SB}' WHERE id = '${cid(1)}';`), s2: crossed('s2', 2, 1, `UPDATE public.dtr_entries SET detachment_id = '${SC}' WHERE id = '${cid(2)}';`) }
// ---- #2963: two Day-Offs leaving one post (cell to a NULL site, then the explicit old-post recompute apply_soundoff_to_dtr makes) ----
const DAYOFF = (n) => `UPDATE public.dtr_entries SET status = 'day_off', detachment_id = NULL WHERE id = '${cid(n)}'; PERFORM public.recompute_dtr_flags('${SA}', '${D1}');`
const R2963 = { s1: crossed('s1', 1, 2, DAYOFF(1)), s2: crossed('s2', 2, 1, DAYOFF(2)) }
// ---- #3114: opposite-order inserts into two empty site-dates (each writer: first its own site, then the other's) ----
// Gated on lock state, no sleeps: s2 inserts its second row as soon as s1 holds its key; s1 inserts its second row only once s2 is blocked on s1's key or is already past its own (timed-out) second insert, and then s2 keeps its key
// until s1 has committed (unless s2 itself was the deadlock victim, the pre-fix case: then s1 can only go on after s2 commits). So s1's second insert always meets s2's key held: both writers defer and queue, whatever the scheduling.
const S2_IN_HOLD = `EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.state = 'active' AND a.query LIKE '%s2_holding%')`
const S1_COMMITTED = `EXISTS (SELECT 1 FROM public.race_results WHERE session = 's1')`
const R3114 = {
  s1: `BEGIN;\n${ins(1, SX, D1)}\n${poll(`${blockedOnMe} OR ${S2_IN_HOLD}`, 's2 never blocked on s1 nor reached its hold')}\n${dead('s1', ins(11, SY, D1))}\nCOMMIT;`,
  s2: `BEGIN;\n${ins(2, SY, D1)}\n${poll(advBy('race_s1'), 's1 never took its key')}\n${dead('s2', ins(12, SX, D1))}\n${poll(`${S1_COMMITTED} OR EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2' AND outcome = '40P01')`, 's1 never committed').replace('DO $p$', 'DO $p$ /* s2_holding */')}\nCOMMIT;`,
}
const bothDone = `${assert(`(SELECT count(*) FROM public.race_results) = 2`, 'race: both sessions must have finished')}`
const oneVictim = `${bothDone} ${assert(`${res('s1')} || ',' || ${res('s2')} IN ('40P01,ok', 'ok,40P01')`, 'pre-fix: exactly ONE writer must have been the deadlock victim and the other committed')}`
const noVictim = `${bothDone} ${assert(`${res('s1')} = 'ok' AND ${res('s2')} = 'ok'`, 'both writers must commit, no 40P01')}`

// ---- the empty-site race (two inserts at SC) and its gates ------------------------------------------------------------
const S1_PH = (until) => `BEGIN;\n${ins(1, SC, D1)}\n${HOLD(until, 's2 did not reach its state')}\nCOMMIT;\nINSERT INTO public.race_results VALUES ('s1', 'ok');`
const S2_PH = `${S1_HOLDING}\n${ins(2, SC, D1)}\nINSERT INTO public.race_results VALUES ('s2', 'ok');`
const settledPh = `${assert(`(SELECT count(*) FROM public.race_results) = 2 AND (SELECT count(*) FROM public.dtr_entries WHERE detachment_id = '${SC}' AND status = 'present') = 2`, 'phantom: both sessions finished and SC holds both guards')}`
const bothDup = assert(`${flag(1)} = 'duplicate_soundoff' AND ${flag(2)} = 'duplicate_soundoff'`, 'both guards at the one-guard site must be flagged')
const noneFlagged = assert(`${flag(1)} IS NULL AND ${flag(2)} IS NULL`, 'control: the missed duplicate must have happened')
const DS = (style) => `SET datestyle = '${style}';\n`
const TZ = (zone) => `SET timezone = '${zone}';\n`
const APIA = '2011-12-30'
const onApia = (s) => s.replaceAll(D1, APIA)
const phantomFlow = (wrap1 = (s) => s, wrap2 = (s) => s) => ({ s1: wrap1(S1_PH(S2_DONE)), s2: wrap2(S2_PH) })

// ---- the reviewer (holds a cell FOR SHARE until s2 is done) ------------------------------------------------------------
const REVIEWER = (n) => `BEGIN;\nSELECT 1 FROM public.dtr_entries WHERE id = '${cid(n)}' FOR SHARE;\n${HOLD(S2_DONE, 's2 never finished')}\nCOMMIT;`
const GATE = (n) => poll(held(n), 'the reviewer never held its cell')

// ---- D3: a contended 100-line request under the authenticated 8 s statement_timeout ---------------------------------------
const HUNDRED = `INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) SELECT ('00000000-0000-0000-0000-' || lpad((600 + g)::text, 12, '0'))::uuid, gen_random_uuid(), '${SA}', DATE '2026-05-01' + g, 'present' FROM generate_series(0, 99) g;`
const R100 = {
  s1: `BEGIN;\nSELECT 1 FROM public.dtr_entries WHERE detachment_id = '${SA}' AND work_date >= '2026-05-01' AND work_date <= '2026-08-08' FOR SHARE;\n${poll(S2_DONE, 's2 never finished', 2500).replace('DO $p$', 'DO $p$ /* s1_holding */')}\nCOMMIT;`,
  s2: `${poll(`public.arm_row_held('00000000-0000-0000-0000-000000000600')`, 'the holder never locked the lines')}
SET statement_timeout = '8s';
SET ROLE authenticated;
DO $r$ DECLARE t0 timestamptz := clock_timestamp(); BEGIN
  INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) SELECT gen_random_uuid(), gen_random_uuid(), '${SA}', DATE '2026-05-01' + g, 'present' FROM generate_series(0, 99) g;
  INSERT INTO public.race_results VALUES ('s2', CASE WHEN clock_timestamp() - t0 < interval '3 seconds' THEN 'fast' ELSE 'slow' END);
EXCEPTION WHEN query_canceled THEN INSERT INTO public.race_results VALUES ('s2', 'timeout');
END $r$;
RESET ROLE;`,
}
const SEED100 = HUNDRED
// R3-B1: ONE key with forty rows, each held by another session until 120 ms after the previous one is let go (rows in reverse scan order are locked at once, the scan order's first row goes first)
const SEED_FORTY = `ALTER TABLE public.dtr_entries DISABLE TRIGGER trg_dtr_recompute_flags;
INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) SELECT ('00000000-0000-0000-0000-' || lpad((800 + g)::text, 12, '0'))::uuid, gen_random_uuid(), '${SA}', DATE '${D1}', 'present' FROM generate_series(0, 39) g;
ALTER TABLE public.dtr_entries ENABLE TRIGGER trg_dtr_recompute_flags;`
const TICKET_FORTY = `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at) VALUES ('${SA}', '${D1}', now() - interval '2 hours', now() - interval '1 hour');`
const FORTY_HELD = `(SELECT count(*) FROM public.dtr_entries e WHERE e.detachment_id = '${SA}' AND public.arm_row_held(e.id)) = 40`
const R_DRAIN_CHAIN = {
  s1: `BEGIN;\nSELECT public.arm_chain(array(SELECT id FROM public.dtr_entries WHERE detachment_id = '${SA}' AND work_date = '${D1}' ORDER BY ctid DESC), 1);\nCOMMIT;`,
  s2: `${poll(FORTY_HELD, 'the holder never locked the forty rows')}
DO $x$ DECLARE t0 timestamptz := clock_timestamp(); n int; BEGIN n := public.drain_dtr_flags_dirty(); INSERT INTO public.race_results VALUES ('s2', n::text || ',' || CASE WHEN clock_timestamp() - t0 < interval '2 seconds' THEN 'fast' ELSE 'slow' END); END $x$;`,
}

// ---- the drain ----------------------------------------------------------------------------------------------------------
const SEED_STALE_ONE = `${ins(1, SA, D1)} ${stale(1)}`   // one present guard at a one-guard post carrying a stale duplicate flag
const R_DRAIN_HELD = { s1: REVIEWER(1), s2: `${GATE(1)}\nDO $x$ BEGIN INSERT INTO public.race_results VALUES ('s2', public.drain_dtr_flags_dirty()::text); END $x$;` }

// R1-B2: a drain over ten due keys of one site; a reviewer holds the cells of nine of them (the first key is free and gets repaired)
const bid = (g) => `00000000-0000-0000-0000-${String(700 + g).padStart(12, '0')}`
const SEED_TEN = `INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) SELECT ('00000000-0000-0000-0000-' || lpad((700 + g)::text, 12, '0'))::uuid, gen_random_uuid(), '${SA}', DATE '2026-05-01' + g, 'present' FROM generate_series(0, 9) g;`
const TICKETS_TEN = `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at) SELECT '${SA}', DATE '2026-05-01' + g, now() - interval '2 hours', now() - interval '1 hour' + g * interval '1 second' FROM generate_series(0, 9) g;`
const R_DRAIN_TEN = {
  s1: `BEGIN;\nSELECT 1 FROM public.dtr_entries WHERE detachment_id = '${SA}' AND work_date >= '2026-05-02' AND work_date <= '2026-05-10' FOR SHARE;\n${HOLD(S2_DONE, 's2 never finished')}\nCOMMIT;`,
  s2: `${poll(`public.arm_row_held('${bid(1)}') AND public.arm_row_held('${bid(9)}')`, 'the reviewer never held the cells')}
DO $x$ DECLARE t0 timestamptz := clock_timestamp(); n int; BEGIN n := public.drain_dtr_flags_dirty(); INSERT INTO public.race_results VALUES ('s2', n::text || ',' || CASE WHEN clock_timestamp() - t0 < interval '1 second' THEN 'fast' ELSE 'slow' END); END $x$;`,
}

// ---- the rollback --------------------------------------------------------------------------------------------------------
const rbState = `${ins(1, SA, D1)} ${ins(2, SA, D1)}`   // two present guards at a one-guard post: legitimately both duplicate_soundoff
const HIST_MD5 = `(SELECT md5(prosrc) FROM pg_proc WHERE proname = 'trg_recompute_dtr_flags') = 'd2072144d98899460f5244d194a4a7c2' AND (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'recompute_dtr_flags') = 'd21079ceacff3c86a6e47345e19391ac'`
const GONE = `to_regclass('public.dtr_flags_dirty') IS NULL AND to_regprocedure('public.drain_dtr_flags_dirty(integer)') IS NULL AND to_regprocedure('public.recompute_dtr_flags_try(uuid, date)') IS NULL AND NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'dtr-flags-drain')`
const HIST_TRIGGER = `EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgname = 'trg_dtr_recompute_flags' AND pg_get_triggerdef(t.oid) NOT LIKE '%DELETE%' AND pg_get_triggerdef(t.oid) NOT LIKE '%work_date%')`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    // ===== #3099 =====
    { name: 'PRE-FIX #3099 (two departures from one site, the 20270121090000 body): exactly ONE of the two writers is the deadlock victim (40P01)',
      payload: NOOP, setup: SET_3099, race: R3099, check: oneVictim, expect: 'pass' },
    { name: '#3099 FIX: both departures commit with no 40P01; the left-behind guard still carries the stale flag and the site is QUEUED; one drain makes it exact and empties the queue',
      setup: SET_3099, race: R3099,
      check: `${noVictim}
        ${assert(`${q(SA, D1)} >= 1 AND ${flag(3)} = 'duplicate_soundoff'`, '#3099: the site must be queued before the drain (a deferral, not a lost repair)')}
        ${DRAIN}
        ${assert(`${flag(3)} IS NULL AND ${flag(1)} IS NULL AND ${flag(2)} IS NULL`, '#3099: after the drain the one guard left at the one-guard site is NOT a duplicate')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 0`, '#3099: the drain must empty the queue')}`,
      expect: 'pass' },
    { name: '#3099 MUTATION (a deferral that does not enqueue the OLD site): both commit, but the left-behind guard keeps its stale duplicate flag forever (the repair is lost)',
      payload: mut(OLD_ENQUEUE, 'NULL;', 'old enqueue'), setup: SET_3099, race: R3099,
      check: `${noVictim} ${DRAIN} ${assert(`${flag(3)} = 'duplicate_soundoff'`, 'control: without the ticket the stale flag must survive the drain')}`, expect: 'pass' },
    // ===== #2963 =====
    { name: 'PRE-FIX #2963 (two Day-Offs leaving one post): exactly ONE writer is the deadlock victim (40P01)',
      payload: NOOP, setup: SET_3099, race: R2963, check: oneVictim, expect: 'pass' },
    { name: '#2963 FIX: both Day-Offs commit; the post is queued and one drain clears the guard left behind',
      setup: SET_3099, race: R2963,
      check: `${noVictim}
        ${assert(`${q(SA, D1)} >= 1`, '#2963: the post must be queued before the drain')}
        ${DRAIN}
        ${assert(`${flag(3)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, '#2963: after the drain the guard left at the post is not a duplicate and the queue is empty')}`,
      expect: 'pass' },
    // ===== #3114 =====
    { name: 'PRE-FIX #3114 (opposite-order inserts into two empty site-dates): exactly ONE writer is the deadlock victim (40P01)',
      payload: NOOP, race: R3114, check: oneVictim, expect: 'pass' },
    { name: '#3114 FIX: both writers commit with no wait cycle; both site-dates are queued BEFORE the drain; after it all four guards are flagged (2 present of 1 authorized at each site)',
      race: R3114,
      check: `${noVictim}
        ${assert(`${q(SX, D1)} >= 1 AND ${q(SY, D1)} >= 1`, '#3114: both empty site-dates must be queued before the drain')}
        ${DRAIN}
        ${assert(`${flag(1)} = 'duplicate_soundoff' AND ${flag(11)} = 'duplicate_soundoff' AND ${flag(2)} = 'duplicate_soundoff' AND ${flag(12)} = 'duplicate_soundoff' AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, '#3114: after the drain all four guards are flagged and the queue is empty')}`,
      expect: 'pass' },
    // ===== date-only move and DELETE (C1, D5) =====
    { name: 'PRE-FIX: a date-only move does not recompute the date it left (the guard left behind keeps a false duplicate_soundoff)',
      payload: NOOP, setup: `${ins(1, SA, D1)} ${ins(2, SA, D1)}`, inject: `UPDATE public.dtr_entries SET work_date = '${D2}' WHERE id = '${cid(2)}';`,
      check: assert(`${flag(1)} = 'duplicate_soundoff'`, 'pre-fix: the stale duplicate must survive the date-only move'), expect: 'pass' },
    { name: 'a date-only move (uncontended) recomputes BOTH dates at once: the guard left behind is cleared, the moved one is judged at its new date, the queue stays empty',
      setup: `${ins(1, SA, D1)} ${ins(2, SA, D1)}`, inject: `UPDATE public.dtr_entries SET work_date = '${D2}' WHERE id = '${cid(2)}';`,
      check: assert(`${flag(1)} IS NULL AND ${flag(2)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'date move: both guards must be exact at once, nothing queued'), expect: 'pass' },
    { name: 'PRE-FIX: a DELETE does not recompute the site it left (the guard left behind keeps a false duplicate_soundoff)',
      payload: NOOP, setup: `${ins(1, SA, D1)} ${ins(2, SA, D1)}`, inject: `DELETE FROM public.dtr_entries WHERE id = '${cid(2)}';`,
      check: assert(`${flag(1)} = 'duplicate_soundoff'`, 'pre-fix: the stale duplicate must survive the delete'), expect: 'pass' },
    { name: 'a DELETE (uncontended) recomputes the site it left at once (D5)',
      setup: `${ins(1, SA, D1)} ${ins(2, SA, D1)}`, inject: `DELETE FROM public.dtr_entries WHERE id = '${cid(2)}';`,
      check: assert(`${flag(1)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'delete: the guard left behind must be exact at once'), expect: 'pass' },
    { name: 'a DELETE while a reviewer holds the sibling is QUEUED (durable repair of the actual OLD key); after the reviewer finishes one drain clears the stale flag',
      setup: `${ins(1, SA, D1)} ${ins(2, SA, D1)}`,
      race: { s1: REVIEWER(1), s2: `${GATE(1)}\nDELETE FROM public.dtr_entries WHERE id = '${cid(2)}';\nINSERT INTO public.race_results VALUES ('s2', 'ok');` },
      check: `${assert(`${q(SA, D1)} = 1 AND ${flag(1)} = 'duplicate_soundoff'`, 'delete: the contended site must be queued while the stale flag is still there')}
        ${DRAIN} ${assert(`${flag(1)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'delete: the drain must repair the site')}`,
      expect: 'pass' },
    { name: 'a contended write keeps the writer\'s OWN cell exact: a reviewer holds the sibling, the end time is supplied (missing_end cleared at once) and the cell is moved to another date in the same transaction; both dates are queued and the drain settles them',
      setup: `${ins(1, SA, D1, ', time_in', ", '2026-03-17 08:00+08'")} ${ins(2, SA, D1).replace("'present')", "'day_off')")}`,
      race: { s1: REVIEWER(2), s2: `${GATE(2)}\nBEGIN;\nUPDATE public.dtr_entries SET time_out = '2026-03-17 17:00+08' WHERE id = '${cid(1)}';\nUPDATE public.dtr_entries SET work_date = '${D2}' WHERE id = '${cid(1)}';\nCOMMIT;\nINSERT INTO public.race_results VALUES ('s2', 'ok');` },
      check: `${assert(`${flag(1)} IS NULL AND ${q(SA, D1)} >= 1 AND ${q(SA, D2)} >= 1`, 'contended write: the cell must carry no stale missing_end and both dates must be queued')}
        ${DRAIN} ${assert(`${flag(1)} IS NULL AND ${flag(2)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'contended write: the drain settles both dates')}`,
      expect: 'pass' },
    { name: 'MUTATION (no per-row flag write on a deferral): the writer\'s own cell keeps its stale missing_end after the end time was supplied',
      payload: mut('WHERE d.id = NEW.id', 'WHERE false', 'per-row write'),
      setup: `${ins(1, SA, D1, ', time_in', ", '2026-03-17 08:00+08'")} ${ins(2, SA, D1).replace("'present')", "'day_off')")}`,
      race: { s1: REVIEWER(2), s2: `${GATE(2)}\nUPDATE public.dtr_entries SET time_out = '2026-03-17 17:00+08' WHERE id = '${cid(1)}';\nINSERT INTO public.race_results VALUES ('s2', 'ok');` },
      check: assert(`${flag(1)} = 'missing_end'`, 'control: the stale per-row flag must have survived'), expect: 'pass' },
    { name: 'R1-B4: a cell moved to a NULL site with a start time and no end time gets missing_end; a LATER edit of that NULL-site cell (the end time supplied) clears it',
      setup: `${ins(1, SA, D1, ', time_in', ", '2026-03-17 08:00+08'")}`,
      inject: `UPDATE public.dtr_entries SET detachment_id = NULL WHERE id = '${cid(1)}';
        ${assert(`${flag(1)} = 'missing_end'`, 'B4 setup: the move to a NULL site must set the per-row flag')}
        UPDATE public.dtr_entries SET time_out = '2026-03-17 17:00+08' WHERE id = '${cid(1)}';`,
      check: assert(`${flag(1)} IS NULL`, 'B4: the end time was supplied at a NULL site: no stale missing_end'), expect: 'pass' },
    // ===== D3: the per-transaction budget =====
    { name: 'D3: a 100-line request by an AUTHENTICATED writer meeting a held site under an 8 s statement_timeout commits fast (one 200 ms wait, then immediate deferrals) with a durable ticket per date; the drain then flags every duplicate',
      setup: SEED100, race: R100,
      check: `${assert(`${res('s2')} = 'fast'`, 'D3: the 100-line request must commit quickly, not time out')}
        ${assert(`(SELECT count(DISTINCT work_date) FROM public.dtr_flags_dirty WHERE detachment_id = '${SA}') = 100`, 'D3: every contended date must carry a durable ticket (written by an authenticated writer through the definer functions)')}
        ${DRAIN}${DRAIN}${DRAIN}
        ${assert(`(SELECT count(*) FROM public.dtr_entries WHERE flag_type = 'duplicate_soundoff') = 200`, 'D3: after the drain all 200 cells (2 present of 1 authorized per date) are flagged')}`,
      expect: 'pass' },
    { name: 'D3 MUTATION (the per-transaction budget removed: 100 waits of 200 ms): the same request runs into the 8 s statement_timeout',
      payload: mut(D3_BLOCK, '', 'D3 budget'), setup: SEED100, race: R100,
      check: assert(`${res('s2')} = 'timeout'`, 'control: the request must have been cancelled by statement_timeout'), expect: 'pass' },
    // ===== the empty-site race: benign overlap, long overlap, both commit orders =====
    { name: 'benign overlap (D4): s2 waits briefly for s1, s1 commits while s2 is blocked: BOTH guards are flagged at commit and the queue is EMPTY (no lag in the common case)',
      race: { s1: S1_PH(blockedOnMe + ' OR ' + S2_DONE), s2: S2_PH },
      check: `${settledPh} ${bothDup} ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'benign overlap: nothing may be queued')}`, expect: 'pass' },
    { name: 'long overlap (D4, s2 commits first): s2 gives up after its 200 ms budget and queues the site; s1 commits later; before the drain nothing is flagged, after one drain BOTH are',
      race: phantomFlow(),
      check: `${settledPh} ${assert(`${q(SC, D1)} >= 1 AND ${flag(2)} IS NULL`, 'long overlap: the site must be queued, the second guard not yet flagged')} ${DRAIN} ${bothDup} ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'the queue must be empty after the drain')}`, expect: 'pass' },
    { name: 'PHANTOM, DIFFERENT DateStyle: s1 on ISO, MDY and s2 on SQL, DMY still take ONE key: s2 queues the site and one drain flags both',
      race: phantomFlow((s) => DS('ISO, MDY') + s, (s) => DS('SQL, DMY') + s),
      check: `${settledPh} ${assert(`${q(SC, D1)} >= 1`, 'datestyle: the site must be queued (one key, a real overlap)')} ${DRAIN} ${bothDup}`, expect: 'pass' },
    { name: 'PHANTOM, DIFFERENT DateStyle MUTATION (key built from ::text): two keys, no overlap, no ticket: both guards stay unflagged after the drain',
      payload: mut(/to_char\(p_work_date::timestamp, 'YYYY-MM-DD'\)/, 'p_work_date::text', 'text key'),
      race: phantomFlow((s) => DS('ISO, MDY') + s, (s) => DS('SQL, DMY') + s),
      check: `${settledPh} ${DRAIN} ${noneFlagged}`, expect: 'pass' },
    { name: 'PHANTOM, DIFFERENT TimeZone: s1 on UTC and s2 on Pacific/Apia on 2011-12-30 (a day Apia skipped) take ONE key: queued, then both flagged',
      race: { s1: onApia(TZ('UTC') + S1_PH(S2_DONE)), s2: onApia(TZ('Pacific/Apia') + S2_PH) },
      check: `${onApia(settledPh)} ${assert(`${q(SC, APIA)} >= 1`, 'timezone: the site must be queued')} ${DRAIN} ${bothDup}`, expect: 'pass' },
    { name: 'PHANTOM, DIFFERENT TimeZone MUTATION (to_char over the bare date): two keys, no ticket: both stay unflagged',
      payload: mut(/to_char\(p_work_date::timestamp, 'YYYY-MM-DD'\)/, "to_char(p_work_date, 'YYYY-MM-DD')", 'bare date key'),
      race: { s1: onApia(TZ('UTC') + S1_PH(S2_DONE)), s2: onApia(TZ('Pacific/Apia') + S2_PH) },
      check: `${onApia(settledPh)} ${DRAIN} ${noneFlagged}`, expect: 'pass' },
    // ===== KEY SHARE =====
    { name: 'KEY SHARE: a foreign-key KEY SHARE on a cell (an uncommitted cover-up review) does NOT make the recompute wait or queue',
      setup: `${ins(1, SK, D1)} ${ins(2, SK, D1)}`,
      race: { s1: `BEGIN;\nINSERT INTO public.sa_coverup_reviews (dtr_entry_id) VALUES ('${cid(2)}');\n${HOLD(S2_DONE, 's2 never finished')}\nCOMMIT;`, s2: `${S1_HOLDING}\nUPDATE public.dtr_entries SET hours_worked = 8 WHERE id = '${cid(1)}';\nINSERT INTO public.race_results VALUES ('s2', 'ok');` },
      check: assert(`${res('s2')} = 'ok' AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'keyshare: the recompute must not have been deferred by a foreign-key KEY SHARE'), expect: 'pass' },
    { name: 'KEY SHARE MUTATION (the cells locked FOR UPDATE): the recompute waits on the KEY SHARE, times out and queues the site',
      payload: mut('FOR NO KEY UPDATE;', 'FOR UPDATE;', 'for update'), setup: `${ins(1, SK, D1)} ${ins(2, SK, D1)}`,
      race: { s1: `BEGIN;\nINSERT INTO public.sa_coverup_reviews (dtr_entry_id) VALUES ('${cid(2)}');\n${HOLD(S2_DONE, 's2 never finished')}\nCOMMIT;`, s2: `${S1_HOLDING}\nUPDATE public.dtr_entries SET hours_worked = 8 WHERE id = '${cid(1)}';\nINSERT INTO public.race_results VALUES ('s2', 'ok');` },
      check: assert(`${q(SK, D1)} = 1`, 'control: FOR UPDATE must have been blocked by the KEY SHARE and queued the site'), expect: 'pass' },
    // ===== isolation =====
    { name: 'a REPEATABLE READ writer is refused (dtr_flags_isolation), before any queue path',
      inject: `BEGIN ISOLATION LEVEL REPEATABLE READ;\nSELECT count(*) FROM public.dtr_entries;\n${ins(1, SC, D1)}\nCOMMIT;`, expectError: 'dtr_flags_isolation' },
    { name: 'ISOLATION MUTATION (check removed): the same REPEATABLE READ writer is accepted',
      payload: mut(ISO_BLOCK, '', 'isolation'), inject: `BEGIN ISOLATION LEVEL REPEATABLE READ;\nSELECT count(*) FROM public.dtr_entries;\n${ins(1, SC, D1)}\nCOMMIT;`,
      check: assert(`(SELECT count(*) FROM public.dtr_entries) = 1`, 'control: the write must have gone through'), expect: 'pass' },
    // ===== the drain =====
    { name: 'a drain that meets a held site-date never waits: ONE replacement ticket (two duplicates collapse), the first-dirty age kept, attempts + 1, retry pushed back; after the holder ends and the ticket is due, the next drain repairs it',
      setup: SEED_STALE_ONE,
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at) VALUES ('${SA}', '${D1}', now() - interval '1 hour'), ('${SA}', '${D1}', now() - interval '30 minutes');`,
      race: R_DRAIN_HELD,
      check: `${assert(`${res('s2')} = '0'`, 'drain: nothing repaired while the site-date is held')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT attempts FROM public.dtr_flags_dirty) = 1 AND (SELECT first_queued_at FROM public.dtr_flags_dirty) < now() - interval '50 minutes' AND (SELECT next_attempt_at FROM public.dtr_flags_dirty) > now() + interval '30 seconds'`, 'drain: exactly ONE replacement ticket, original age kept, backed off')}
        ${assert(`${flag(1)} = 'duplicate_soundoff'`, 'drain: the stale flag is untouched while held')}
        ${DRAIN} ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1`, 'drain: a ticket that is not due yet is not claimed')}
        UPDATE public.dtr_flags_dirty SET next_attempt_at = now();
        ${DRAIN} ${assert(`${flag(1)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'drain: once due and free the key is repaired and the queue is empty')}`,
      expect: 'pass' },
    { name: 'drain wedge / starvation: two healthy keys among 48 keys that always raise fill one batch of 50, a third healthy key sits behind them: the raising keys are re-queued one ticket each (attempts 1, backed off), the healthy ones in the batch are repaired, the one behind them is repaired by the NEXT drain',
      setup: `${ins(1, SA, D1)} ${ins(2, SA, D2)} ${ins(3, SA, D3)} ${stale(1)} ${stale(2)} ${stale(3)}`,
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, next_attempt_at) VALUES ('${SA}', '${D1}', now() - interval '3 hours');
        INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, next_attempt_at) SELECT '${SZ}', DATE '2026-06-01' + g, now() - interval '2 hours' + g * interval '1 second' FROM generate_series(1, 24) g;
        INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, next_attempt_at) VALUES ('${SA}', '${D2}', now() - interval '1 hour');
        INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, next_attempt_at) SELECT '${SZ}', DATE '2026-07-01' + g, now() - interval '30 minutes' + g * interval '1 second' FROM generate_series(1, 24) g;
        INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, next_attempt_at) VALUES ('${SA}', '${D3}', now() - interval '10 minutes');`,
      check: `${DRAIN}
        ${assert(`${flag(1)} IS NULL AND ${flag(2)} IS NULL AND ${flag(3)} = 'duplicate_soundoff'`, 'wedge: the healthy keys inside the batch are repaired, the one behind 50 failing keys is not claimed yet')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty WHERE detachment_id = '${SZ}' AND attempts = 1) = 48 AND (SELECT count(*) FROM public.dtr_flags_dirty) = 49`, 'wedge: each of the 48 raising keys leaves exactly one replacement ticket (attempts 1)')}
        ${DRAIN}
        ${assert(`${flag(3)} IS NULL AND (SELECT count(*) FROM public.dtr_flags_dirty) = 48`, 'starvation: the healthy key behind the 48 failing ones is repaired by the next drain (the failing ones are backed off)')}`,
      expect: 'pass' },
    { name: 'two drains never double-claim, and a ticket that arrives after the claim survives: s1 drains (claims, repairs) and stays open; s2\'s drain returns 0 and a new ticket is queued; after s1 commits only the new ticket is left',
      setup: SEED_STALE_ONE,
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}');`,
      race: { s1: `BEGIN;\nDO $x$ BEGIN INSERT INTO public.race_results VALUES ('s1', public.drain_dtr_flags_dirty()::text); END $x$;\n${HOLD(S2_DONE, 's2 never finished')}\nCOMMIT;`,
              s2: `${S1_HOLDING}\nDO $x$ BEGIN INSERT INTO public.race_results VALUES ('s2', public.drain_dtr_flags_dirty()::text); INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D2}'); END $x$;` },
      check: assert(`${res('s1')} = '1' AND ${res('s2')} = '0' AND (SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT work_date FROM public.dtr_flags_dirty) = '${D2}' AND ${flag(1)} IS NULL`, 'two drains: s1 repaired once, s2 got 0, only the late ticket remains'), expect: 'pass' },
    { name: 'R1-B2: a drain over ten due keys, nine held by a reviewer, returns within its wait budget: the free first key is repaired, the first held key is backed off (attempts 1), the eight untried keys are put back UNCHANGED (attempts 0, age and due time kept)',
      setup: SEED_TEN, inject: TICKETS_TEN, race: R_DRAIN_TEN,
      check: `${assert(`${res('s2')} = '1,fast'`, 'B2: the drain must return in under 1 s (one 200 ms wait, not nine) having repaired exactly the free key')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 9 AND (SELECT count(*) FROM public.dtr_flags_dirty WHERE attempts = 1 AND next_attempt_at > now() + interval '30 seconds') = 1`, 'B2: nine tickets left, exactly one of them backed off')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty WHERE attempts = 0 AND first_queued_at < now() - interval '90 minutes' AND next_attempt_at < now() - interval '50 minutes') = 8`, 'B2: the eight untried keys must be back unchanged, with no backoff penalty')}`,
      expect: 'pass' },
    { name: 'R2-B1: a drain over twelve due keys that each take 150 ms and succeed (no lock timeout, so no deferral) stops at its 1 s clock budget: it repairs some keys, and the untried ones are put back UNCHANGED (attempts 0, age and due time kept)',
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at) SELECT '${SS}', DATE '2026-05-01' + g, now() - interval '2 hours', now() - interval '1 hour' + g * interval '1 second' FROM generate_series(0, 11) g;
        DO $x$ BEGIN INSERT INTO public.race_results VALUES ('s2', public.drain_dtr_flags_dirty()::text); END $x$;`,
      check: `${assert(`${res('s2')}::int BETWEEN 1 AND 11`, 'R2-B1: the drain must have stopped before the twelfth slow key (about 1 s), having done at least the first')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 12 - ${res('s2')}::int AND (SELECT count(*) FROM public.dtr_flags_dirty WHERE attempts = 0 AND first_queued_at < now() - interval '90 minutes' AND next_attempt_at < now() - interval '50 minutes') = 12 - ${res('s2')}::int`, 'R2-B1: every untried key must be back unchanged, with no backoff penalty, and nothing else queued')}`,
      expect: 'pass' },
    { name: 'R3-B1: a drain over ONE key whose forty rows other sessions let go one by one, 120 ms apart (every single wait is under 200 ms), returns within its own bound (about 2 s at most, not the 4.8 s the waits add up to): the key is backed off (attempts 1, age kept) and nothing is repaired',
      // FAILS IF the drain's row scan waits per ROW (lock_timeout applies per lock acquisition) while keeping the rows it has already locked: the call then takes about 4.8 s, long enough to push a foreground save of that day past its 8 s statement_timeout
      setup: SEED_FORTY, inject: TICKET_FORTY, race: R_DRAIN_CHAIN,
      check: `${assert(`${res('s2')} = '0,fast'`, 'R3-B1: the drain must return in under 2 s having repaired nothing (the key is still held)')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT attempts FROM public.dtr_flags_dirty) = 1 AND (SELECT first_queued_at FROM public.dtr_flags_dirty) < now() - interval '90 minutes' AND (SELECT next_attempt_at FROM public.dtr_flags_dirty) > now() + interval '30 seconds'`, 'R3-B1: exactly one replacement ticket, original age kept, backed off')}`,
      expect: 'pass' },
    { name: 'R4-B2: a drain whose session lock_timeout is long (3 s) meets another session holding ACCESS EXCLUSIVE on the table: its pre-lock gives up at its own 200 ms deadline (the table lock is NOWAIT too), returning fast with nothing repaired and the key backed off (attempts 1)',
      // FAILS IF the pre-lock's ROW SHARE table lock waits under the session's lock_timeout: the drain then sits there for the whole 3 s (and, with the default no timeout, until the holder lets go) holding its global drain lock and the claimed tickets
      setup: `${ins(1, SA, D1)}`, inject: TICKET_FORTY,
      race: {
        s1: `BEGIN;\nLOCK TABLE public.dtr_entries IN ACCESS EXCLUSIVE MODE;\n${HOLD(S2_DONE, 's2 never finished')}\nCOMMIT;`,
        s2: `${poll(AX_BY_S1, 's1 never took its ACCESS EXCLUSIVE lock')}
SET lock_timeout = '3s';
DO $x$ DECLARE t0 timestamptz := clock_timestamp(); n int; BEGIN n := public.drain_dtr_flags_dirty(); INSERT INTO public.race_results VALUES ('s2', n::text || ',' || CASE WHEN clock_timestamp() - t0 < interval '2 seconds' THEN 'fast' ELSE 'slow' END); END $x$;`,
      },
      check: `${assert(`${res('s2')} = '0,fast'`, 'R4-B2: the drain must return in under 2 s (not wait out the 3 s lock_timeout) having repaired nothing')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT attempts FROM public.dtr_flags_dirty) = 1 AND (SELECT next_attempt_at FROM public.dtr_flags_dirty) > now() + interval '30 seconds'`, 'R4-B2: exactly one replacement ticket, backed off')}`,
      expect: 'pass' },
    { name: 'R4-B1: _try with the drain\'s rows-held flag on meets a row another session holds (a row the drain\'s own scan could not have seen) and returns false AT ONCE: with the holder letting go 50 ms after _try blocks, a waiting _try would get through and return true',
      // FAILS IF _try's row scan waits (under its 200 ms lock_timeout, restarted at every row) while the drain keeps the rows it holds: the holder's release is then awaited and _try returns true
      setup: `${ins(1, SA, D1)}`,
      race: {
        s1: `BEGIN;\nSELECT 1 FROM public.dtr_entries WHERE id = '${cid(1)}' FOR SHARE;\n${HOLD(`${blockedOnMe} OR ${S2_DONE}`, 's2 never blocked on the held row nor finished')}\nSELECT pg_sleep(0.05);\nCOMMIT;`,
        s2: `${GATE(1)}\nBEGIN;\nSELECT set_config('ew.dtr_flags_rows_held', 'on', true);\nDO $x$ BEGIN INSERT INTO public.race_results VALUES ('s2', public.recompute_dtr_flags_try('${SA}', '${D1}')::text); END $x$;\nCOMMIT;`,
      },
      check: assert(`${res('s2')} = 'false'`, 'R4-B1: _try must refuse the held row at once (a deferral) instead of waiting for it'), expect: 'pass' },
    // ===== privileges, cron, no JWT (C9, D6) =====
    { name: 'privileges (D6): anon / authenticated can neither read nor insert the queue nor execute the drain, _try, the recompute or the trigger function; service_role can use all four and the queue',
      inject: `${['anon', 'authenticated'].map((r) => `SET ROLE ${r};
DO $t$ BEGIN
  BEGIN PERFORM 1 FROM public.dtr_flags_dirty; RAISE EXCEPTION '${r} read the queue'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}'); RAISE EXCEPTION '${r} wrote the queue'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.drain_dtr_flags_dirty(); RAISE EXCEPTION '${r} ran the drain'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.recompute_dtr_flags_try('${SA}', '${D1}'); RAISE EXCEPTION '${r} ran _try'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.recompute_dtr_flags('${SA}', '${D1}'); RAISE EXCEPTION '${r} ran the recompute'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $t$;
RESET ROLE;`).join('\n')}
SET ROLE service_role;
SELECT public.drain_dtr_flags_dirty();
SELECT public.recompute_dtr_flags_try('${SA}', '${D1}');
SELECT public.recompute_dtr_flags('${SA}', '${D1}');
SELECT count(*) FROM public.dtr_flags_dirty;
RESET ROLE;`,
      check: assert(`(SELECT relrowsecurity FROM pg_class WHERE oid = 'public.dtr_flags_dirty'::regclass) AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.dtr_flags_dirty'::regclass)`, 'the queue must have RLS on and no policy'), expect: 'pass' },
    { name: 'the scheduled command (exactly one active job, every minute) run as the job role with NO JWT repairs only flag_type: hours, times and status are untouched',
      setup: `${ins(1, SA, D1, ', time_in, time_out, hours_rendered, hours_worked', ", '2026-03-17 08:00+08', '2026-03-17 17:00+08', 9, 9")} ${stale(1)}`,
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}');
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
CREATE TEMP TABLE before AS SELECT id, guard_id, detachment_id, work_date, status, time_in, time_out, hours_rendered, hours_worked, is_extension, is_undertime FROM public.dtr_entries;
DO $c$ BEGIN EXECUTE (SELECT command FROM cron.job WHERE jobname = 'dtr-flags-drain'); END $c$;
${assert(`(SELECT count(*) FROM before b JOIN public.dtr_entries d USING (id, guard_id, detachment_id, work_date, status, time_in, time_out, hours_rendered, hours_worked, is_extension, is_undertime)) = (SELECT count(*) FROM before)`, 'the job changed something besides flag_type')}`,
      check: assert(`${flag(1)} IS NULL AND (SELECT count(*) FROM cron.job WHERE jobname = 'dtr-flags-drain' AND schedule = '* * * * *' AND active) = 1 AND (SELECT count(*) FROM public.dtr_flags_dirty) = 0`, 'the job must repair the queued key and be the one active every-minute job'), expect: 'pass' },
    // ===== apply / re-apply / pre-check =====
    { name: 'a re-apply of the migration over its own bodies is accepted',
      setup: PAYLOAD, payload: PAYLOAD,
      check: assert(`(SELECT count(*) FROM pg_proc WHERE proname IN ('trg_recompute_dtr_flags', 'recompute_dtr_flags', 'recompute_dtr_flags_try', 'drain_dtr_flags_dirty')) = 4 AND (SELECT count(*) FROM cron.job WHERE jobname = 'dtr-flags-drain') = 1`, 'the four functions and the one job must exist after the re-apply'), expect: 'pass' },
    { name: 'a trigger body that is not 20270121090000\'s and not this file\'s is refused by the md5 pre-check, nothing is overwritten',
      payload: NOOP,
      setup: `CREATE OR REPLACE FUNCTION public.trg_recompute_dtr_flags() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
BEGIN PERFORM public.recompute_dtr_flags(NEW.detachment_id, NEW.work_date); RETURN NEW; END; $f$;`,
      inject: PAYLOAD, expectError: 'dtr_flags_wait_then_queue: trg_recompute_dtr_flags is missing, overloaded or not the body this migration was written against' },
    // ===== the two-transaction rollback (D2) =====
    { name: 'ROLLBACK (backlog + stale flag): Tx1 then Tx2 repair the queued key, restore both historical bodies byte for byte and the historical trigger, drop the queue / drain / _try and the job',
      setup: rbState, inject: `ALTER TABLE public.dtr_entries DISABLE TRIGGER trg_dtr_recompute_flags; DELETE FROM public.dtr_entries WHERE id = '${cid(2)}'; ALTER TABLE public.dtr_entries ENABLE TRIGGER trg_dtr_recompute_flags;
INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}');
${TX1}
${TX2}`,
      check: `${assert(`${HIST_MD5} AND ${GONE} AND ${HIST_TRIGGER}`, 'rollback: bodies, trigger, queue, drain, _try and job')}
        ${assert(`${flag(1)} IS NULL`, 'rollback: the queued key was REPAIRED (final flags, not only hashes), not discarded')}`, expect: 'pass' },
    { name: 'ROLLBACK, a date-only move BETWEEN Tx1 and Tx2: the intermediate trigger is still move-aware, so the moved guard is exact on its new date and the old date is repaired',
      setup: rbState, inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}');
${TX1}
UPDATE public.dtr_entries SET work_date = '${D2}' WHERE id = '${cid(2)}';
${TX2}`,
      check: assert(`${flag(1)} IS NULL AND ${flag(2)} IS NULL AND ${HIST_MD5} AND ${GONE}`, 'rollback: both guards exact after a move between the two transactions'), expect: 'pass' },
    { name: 'ROLLBACK CONTROL (the historical trigger restored in Tx1, the naive rollback): a date-only move before Tx2 leaves the moved guard with a false duplicate_soundoff on its new date',
      setup: rbState, inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}');
${TX1}
${HIST}
UPDATE public.dtr_entries SET work_date = '${D2}' WHERE id = '${cid(2)}';
${TX2}`,
      check: assert(`${flag(2)} = 'duplicate_soundoff'`, 'control: the naive rollback must have stranded the stale flag'), expect: 'pass' },
    { name: 'ROLLBACK, Tx2 times out on a held cell (the queue stays intact, nothing half-done) and a second Tx2 then succeeds',
      setup: rbState, inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date) VALUES ('${SA}', '${D1}');\n${TX1}`,
      race: { s1: `BEGIN;\nSELECT 1 FROM public.dtr_entries WHERE id = '${cid(1)}' FOR SHARE;\n${HOLD(blockedOnMe, 'Tx2 never blocked on the held cell')}\nSELECT pg_sleep(0.8);\nCOMMIT;`,
              s2: `${GATE(1)}\n${TX2_SHORT}` },
      check: `${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND to_regprocedure('public.drain_dtr_flags_dirty(integer)') IS NOT NULL`, 'Tx2 timeout: the queue and the drain must be intact')}
        ${TX2}
        ${assert(`${GONE} AND ${HIST_MD5} AND ${flag(1)} = 'duplicate_soundoff' AND ${flag(2)} = 'duplicate_soundoff'`, 'second Tx2: finished, flags exact (2 present of 1)')}`,
      expectError: 'canceling statement due to lock timeout' },
    { name: 'after the rollback the migration can be applied again (the historical md5s are what the pre-check wants)',
      setup: `${PAYLOAD}\n${TX1}\n${TX2}`, payload: PAYLOAD,
      check: assert(`to_regclass('public.dtr_flags_dirty') IS NOT NULL AND (SELECT count(*) FROM cron.job WHERE jobname = 'dtr-flags-drain') = 1`, 'the re-apply after the rollback must bring the queue and the job back'), expect: 'pass' },
  ],
}
