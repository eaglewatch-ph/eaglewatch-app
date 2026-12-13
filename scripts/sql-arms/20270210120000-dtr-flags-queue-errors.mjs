// scripts/sql-arms/20270210120000-dtr-flags-queue-errors.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #70: the proof for supabase/migrations/20270210120000_dtr_flags_queue_errors.sql (the DTR-flags queue remembers a site-date that fails every time, and Cron Health reads it).
// THE WORLD is a mini-schema: dtr_entries, authorized_guards_on_date as a stand-in (site SA authorizes ONE guard, SZ raises P0001 = a key that always fails) and the LIVE queue table + functions of
// 20270123090000 (the drain's body the new migration's md5 pre-check expects), cut out of that migration. The payload is the migration from its pre-check to its postconditions.
// CONTROLS. A MUTATION arm runs the payload with ONE statement removed and asserts the failure that statement stops (never a silent no-op: a missing text throws).
// A reviewer holding a row (a lock deferral, not an error) is gated on real lock state, never on a sleep.
import { slice, id, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270210120000_dtr_flags_queue_errors.sql'
const PREV = 'supabase/migrations/20270123090000_dtr_flags_wait_then_queue.sql'
const TABLE = slice(PREV, 'CREATE TABLE IF NOT EXISTS public.dtr_flags_dirty', 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.dtr_flags_dirty')
const LIVE = slice(PREV, '-- BEGIN DTR FLAGS RESTATED', '-- END DTR FLAGS RESTATED')
const PAYLOAD = slice(MIG, 'do $pre$', '$post$;')
const NOPOST = PAYLOAD.slice(0, PAYLOAD.indexOf('-- 4. Postconditions'))
// a mutation arm's payload: ONE exact text replaced (a missing text throws)
const mut = (base, from, to, label) => {
  const next = base.replace(from, () => to)
  if (next === base) throw new Error(`control ${label}: text not found in the migration`)
  return next
}
const ADD_ERROR = 'v_en[v_i] + CASE WHEN v_err THEN 1 ELSE 0 END'
const MAX_ERRORS = 'max(errors) AS en'

const SA = id(101), SB = id(102), SZ = id(107)
const D1 = '2026-03-17', D2 = '2026-03-18'
const cid = (n) => id(400 + n)
const gid = (n) => id(500 + n)
const ins = (n, site, date) => `INSERT INTO public.dtr_entries (id, guard_id, detachment_id, work_date, status) VALUES ('${cid(n)}', '${gid(n)}', '${site}', '${date}', 'present');`
const flag = (n) => `(SELECT flag_type FROM public.dtr_entries WHERE id = '${cid(n)}')`
const res = (who) => `(SELECT string_agg(outcome, ',' ORDER BY outcome) FROM public.race_results WHERE session = '${who}')`
const DRAIN = `DO $dr$ BEGIN PERFORM public.drain_dtr_flags_dirty(); END $dr$;`
const DUE = `UPDATE public.dtr_flags_dirty SET next_attempt_at = now();`
const H = `(SELECT row(pending, failing_keys, first_sqlstate)::text FROM public.dtr_flags_queue_health())`
const T = (site, date, cols = '', vals = '') => `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at${cols}) VALUES ('${site}', '${date}', now() - interval '2 hours', now() - interval '1 hour'${vals});`

const fixture = `
CREATE TABLE public.dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id uuid NOT NULL, detachment_id uuid, work_date date, status text,
  time_in timestamptz, time_out timestamptz, hours_rendered numeric, hours_worked numeric,
  is_extension boolean DEFAULT false, is_undertime boolean DEFAULT false, flag_type text);
CREATE TABLE public.race_results (session text, outcome text);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dtr_entries, public.race_results TO authenticated, service_role;
-- the stand-in for the IDOF-derived headcount: SA authorizes one guard, SZ raises P0001 (a key that always fails), any other site none
CREATE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date) RETURNS integer LANGUAGE plpgsql STABLE AS $f$
BEGIN
  IF p_detachment_id = '${SZ}' THEN RAISE EXCEPTION 'boom'; END IF;
  RETURN CASE WHEN p_detachment_id = '${SA}' THEN 1 END;
END $f$;
-- true while ANOTHER transaction holds the row's lock
CREATE FUNCTION public.arm_row_held(p_id uuid) RETURNS boolean LANGUAGE plpgsql AS $f$
BEGIN
  BEGIN
    PERFORM 1 FROM public.dtr_entries WHERE id = p_id FOR UPDATE NOWAIT;
    RAISE EXCEPTION 'free' USING ERRCODE = 'P0099';
  EXCEPTION WHEN lock_not_available THEN RETURN true; WHEN SQLSTATE 'P0099' THEN RETURN false;
  END;
END $f$;
${TABLE}
${LIVE}
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags_try(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags_try(uuid, date) TO service_role;
REVOKE EXECUTE ON FUNCTION public.drain_dtr_flags_dirty(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.drain_dtr_flags_dirty(integer) TO service_role;
`

// ---- a reviewer holds a cell FOR SHARE (a lock deferral, not an error) until s2's drain is done ----------------------------
const poll = (cond, msg, n = 1500) => `DO $p$ DECLARE i int; BEGIN FOR i IN 1..${n} LOOP PERFORM pg_stat_clear_snapshot(); IF ${cond} THEN RETURN; END IF; PERFORM pg_sleep(0.01); END LOOP; RAISE EXCEPTION 'race setup: ${msg}'; END $p$;`
const S2_DONE = `EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2')`
const REVIEWER = (n) => `BEGIN;\nSELECT 1 FROM public.dtr_entries WHERE id = '${cid(n)}' FOR SHARE;\n${poll(S2_DONE, 's2 never finished')}\nCOMMIT;`
const RACE_HELD = (n) => ({ s1: REVIEWER(n), s2: `${poll(`public.arm_row_held('${cid(n)}')`, 'the reviewer never held its cell')}\nDO $x$ BEGIN INSERT INTO public.race_results VALUES ('s2', public.drain_dtr_flags_dirty()::text); END $x$;` })

const RLS = (role) => `SET ROLE ${role};
DO $t$ BEGIN
  BEGIN PERFORM * FROM public.dtr_flags_queue_health(); RAISE EXCEPTION '${role} read the queue health'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.drain_dtr_flags_dirty(); RAISE EXCEPTION '${role} ran the drain'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $t$;
RESET ROLE;`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'a key that fails every time: three drains (made due between runs) leave ONE ticket with errors 3, SQLSTATE P0001, the first-dirty age kept; the health read reports it only from the third failure',
      // FAILS IF the drain does not count an error: the ticket would show errors 0 and the run still returns normally, so Cron Health stays green while the site-date keeps stale flags (EW #70)
      setup: `${ins(1, SA, D1)}`,
      inject: `${T(SZ, D1)}
        ${DRAIN} ${DUE} ${DRAIN}
        ${assert(`(SELECT errors FROM public.dtr_flags_dirty) = 2 AND ${H} = '(1,0,)'`, 'two failures: counted, below the alert threshold')}
        ${DUE} ${DRAIN}`,
      check: `${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT errors FROM public.dtr_flags_dirty) = 3 AND (SELECT last_error_sqlstate FROM public.dtr_flags_dirty) = 'P0001' AND (SELECT last_error_at FROM public.dtr_flags_dirty) > now() - interval '1 minute'`, 'three failures: one ticket, errors 3, the SQLSTATE and time kept')}
        ${assert(`(SELECT attempts FROM public.dtr_flags_dirty) = 3 AND (SELECT first_queued_at FROM public.dtr_flags_dirty) < now() - interval '110 minutes'`, 'the retries and the first-dirty age are unchanged in meaning')}
        ${assert(`${H} = '(1,1,P0001)'`, 'health: one failing site-date with its code')}
        ${assert(`(SELECT failing_keys FROM public.dtr_flags_queue_health(4)) = 0 AND (SELECT oldest FROM public.dtr_flags_queue_health()) < now() - interval '110 minutes'`, 'the threshold is a parameter; the oldest ticket age is reported')}`,
      expect: 'pass' },
    { name: 'MUTATION (no error is added on the replacement ticket): the same three drains leave errors 0 and the health read reports no failing key (the bug this migration fixes)',
      payload: mut(NOPOST, ADD_ERROR, 'v_en[v_i]', 'errors + 1'),
      setup: `${ins(1, SA, D1)}`,
      inject: `${T(SZ, D1)} ${DRAIN} ${DUE} ${DRAIN} ${DUE} ${DRAIN}`,
      check: assert(`(SELECT errors FROM public.dtr_flags_dirty) = 0 AND (SELECT failing_keys FROM public.dtr_flags_queue_health()) = 0`, 'control: without the +1 the stuck key is invisible'), expect: 'pass' },
    { name: 'MUTATION through the real postconditions: a drain that no longer adds the error is refused by the migration itself',
      payload: mut(PAYLOAD, ADD_ERROR, 'v_en[v_i]', 'errors + 1 (postcondition)'),
      expectError: 'dtr_flags_queue_errors postconditions not met' },
    { name: 'a key held by a reviewer (a lock deferral, not an error): attempts + 1, errors stay 0, no failing key (no false alarm from contention)',
      // FAILS IF a deferral is counted as an error: busy review days would page as a failing queue
      setup: `${ins(1, SA, D1)}`,
      inject: T(SA, D1), race: RACE_HELD(1),
      check: `${assert(`${res('s2')} = '0'`, 'nothing repaired while the site-date is held')}
        ${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT attempts FROM public.dtr_flags_dirty) = 1 AND (SELECT errors FROM public.dtr_flags_dirty) = 0 AND (SELECT last_error_sqlstate FROM public.dtr_flags_dirty) IS NULL`, 'a deferral raises attempts only')}
        ${assert(`${H} = '(1,0,)'`, 'health: queued but not failing')}`,
      expect: 'pass' },
    { name: 'a key that already errored twice, then meets a held site-date: errors and code are carried UNCHANGED (a deferral neither clears nor raises them)',
      setup: `${ins(1, SA, D1)}`,
      inject: T(SA, D1, ', errors, last_error_sqlstate, last_error_at', `, 2, 'P0001', now() - interval '10 minutes'`), race: RACE_HELD(1),
      check: `${assert(`(SELECT errors FROM public.dtr_flags_dirty) = 2 AND (SELECT last_error_sqlstate FROM public.dtr_flags_dirty) = 'P0001' AND (SELECT last_error_at FROM public.dtr_flags_dirty) < now() - interval '5 minutes' AND (SELECT attempts FROM public.dtr_flags_dirty) = 1`, 'a deferral carries the error memory')}
        ${assert(`${H} = '(1,0,)'`, 'two errors are still below the threshold')}`,
      expect: 'pass' },
    { name: 'a stop does not clear a stuck key: a held first key ends the drain, the untried key (errors 2, P0001) goes back with errors, code, time, attempts and due time unchanged',
      // FAILS IF the untried put-back drops the error memory: every stop would reset a stuck key to errors 0
      setup: `${ins(1, SA, D1)}`,
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at) VALUES ('${SA}', '${D1}', now() - interval '3 hours', now() - interval '3 hours');
        INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, first_queued_at, next_attempt_at, attempts, errors, last_error_sqlstate, last_error_at) VALUES ('${SZ}', '${D2}', now() - interval '4 hours', now() - interval '2 hours', 2, 2, 'P0001', now() - interval '3 hours');`,
      race: RACE_HELD(1),
      check: assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 2 AND (SELECT count(*) FROM public.dtr_flags_dirty WHERE detachment_id = '${SZ}' AND errors = 2 AND last_error_sqlstate = 'P0001' AND attempts = 2 AND last_error_at < now() - interval '170 minutes' AND next_attempt_at < now() - interval '110 minutes') = 1`, 'the put-back keeps the whole error memory'), expect: 'pass' },
    { name: 'two tickets for one failing key collapse into one with errors = the MAX (a fresh ticket must not hide the failure): errors 2 and 0 become 3 after one more failure',
      setup: `${ins(1, SA, D1)}`,
      inject: `${T(SZ, D1, ', attempts, errors, last_error_sqlstate, last_error_at', `, 2, 2, 'P0001', now() - interval '10 minutes'`)} ${T(SZ, D1)} ${DRAIN}`,
      check: assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 1 AND (SELECT errors FROM public.dtr_flags_dirty) = 3 AND (SELECT last_error_sqlstate FROM public.dtr_flags_dirty) = 'P0001' AND ${H} = '(1,1,P0001)'`, 'two tickets, one key: the worst error count wins'), expect: 'pass' },
    { name: 'MUTATION (errors collapsed with the wrong aggregate): the fresh ticket hides the failure, errors fall to 1',
      payload: mut(NOPOST, MAX_ERRORS, 'min(errors) AS en', 'max(errors)'),
      setup: `${ins(1, SA, D1)}`,
      inject: `${T(SZ, D1, ', attempts, errors, last_error_sqlstate, last_error_at', `, 2, 2, 'P0001', now() - interval '10 minutes'`)} ${T(SZ, D1)} ${DRAIN}`,
      check: assert(`(SELECT errors FROM public.dtr_flags_dirty) = 1`, 'control: with min() the failing key restarts at 1'), expect: 'pass' },
    { name: 'a key that recovers leaves no ticket: after the cause is gone the next drain repairs it and the failing count drops to 0 by itself',
      setup: `${ins(1, SA, D1)} UPDATE public.dtr_entries SET flag_type = 'duplicate_soundoff' WHERE id = '${cid(1)}';`,
      inject: `${T(SA, D1, ', attempts, errors, last_error_sqlstate, last_error_at', `, 4, 4, 'P0001', now() - interval '10 minutes'`)} ${DRAIN}`,
      check: `${assert(`(SELECT count(*) FROM public.dtr_flags_dirty) = 0 AND ${H} = '(0,0,)'`, 'recovered: queue empty, nothing failing')}
        ${assert(`${flag(1)} IS NULL`, 'the key was repaired')}`,
      expect: 'pass' },
    { name: 'the free-text guard (h14): message text cannot be written to last_error_sqlstate',
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, errors, last_error_sqlstate) VALUES ('${SB}', '${D1}', 1, 'boom: some free text');`,
      expectError: 'dtr_flags_dirty_last_error_sqlstate_chk' },
    { name: 'the free-text guard, a lowercase 5-character value is refused too',
      inject: `INSERT INTO public.dtr_flags_dirty (detachment_id, work_date, errors, last_error_sqlstate) VALUES ('${SB}', '${D1}', 1, 'p0001');`,
      expectError: 'dtr_flags_dirty_last_error_sqlstate_chk' },
    { name: 'privileges: anon / authenticated can neither read the health nor run the drain; service_role can use both',
      inject: `${RLS('anon')}\n${RLS('authenticated')}\nSET ROLE service_role;\nSELECT * FROM public.dtr_flags_queue_health();\nSELECT public.drain_dtr_flags_dirty();\nRESET ROLE;`,
      check: assert(`NOT has_function_privilege('public', 'public.dtr_flags_queue_health(integer)', 'EXECUTE') AND has_function_privilege('service_role', 'public.dtr_flags_queue_health(integer)', 'EXECUTE')`, 'health grants'), expect: 'pass' },
    { name: 'the pre-check refuses a drain body it was not written against (nothing changed)',
      setup: `CREATE OR REPLACE FUNCTION public.drain_dtr_flags_dirty(p_limit integer DEFAULT 50) RETURNS integer LANGUAGE sql AS $f$ SELECT 0 $f$;`,
      expectError: 'dtr_flags_queue_errors: drain_dtr_flags_dirty is missing, overloaded or not the body this migration was written against' },
    { name: 'a re-apply is accepted (the pre-check also knows this file\'s own body) and keeps the error memory',
      setup: `${PAYLOAD}\n${ins(1, SA, D1)}\n${T(SZ, D1, ', errors, last_error_sqlstate, last_error_at', `, 2, 'P0001', now()`)}`,
      check: assert(`(SELECT errors FROM public.dtr_flags_dirty) = 2 AND ${H} = '(1,0,)'`, 're-apply keeps the queue as it was'), expect: 'pass' },
  ],
}
