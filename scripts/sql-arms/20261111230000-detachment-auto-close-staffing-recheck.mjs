// Auto-close of ended stores, R6-B1 + R7-B1 + R8-B1 (20261111230000): the cron never WAITS on a guard or store row (FOR SHARE NOWAIT on the
// store's employees rows in id order, FOR UPDATE NOWAIT on the detachment row; a conflict answers held 'busy'), and it re-checks
// staffing after the last lock wait. The world is the 20261110140000 arm's fixture - whose employees table now carries prod's FK
// detachment_id REFERENCES detachments(id), so a move/insert ONTO a store takes FOR KEY SHARE on the store row, as on prod - plus
// that migration (the body already on production); the payload under test replaces the function body. Proves:
//   (1) smoke: the new migration applies on top of the old body (its own postcondition included) and an eligible store still closes;
//   (a) an uncommitted activation of a guard ON the store: the RPC answers held:busy IMMEDIATELY (it finishes while the writer's
//       transaction is still open), the store stays operational; after the writer commits a re-run holds guards_posted. BITE: without
//       NOWAIT the RPC is seen waiting on the writer;
//   (b) a bulk-shaped writer locking two guards of the store in REVERSE id order against the RPC: no 40P01, the writer commits, the
//       RPC answers busy; and the RPC-first order (the writer waits for the RPC, which closes) lands both. BITE: without NOWAIT the
//       same interleaving deadlocks (40P01);
//   (c) a writer holding FOR KEY SHARE on the store (inserted / moved a guard ONTO it, uncommitted) -> held:busy at once, no wait,
//       store operational; BITE: without the detachment NOWAIT the RPC waits;
//   (d) R8-B1, the move-after-lock: once the RPC holds the store, a move of a guard onto it waits for the commit. With the writer-side
//       guard (#1803's public.gm_closed_store_conflict, the REAL function text is in the fixture below) the move is REFUSED after the
//       close; the auto-close RPC itself closes NOTHING while that function does not exist (hold writer_guard_missing, answered before
//       any lock; BITE: without the gate the same call closes the store). A writer that does not call the helper at all (bulk apply,
//       HR forms, ... = PR 3b) is still unprotected, exactly as for a manual close today: asserted as that remaining exposure;
//   (e) the R6-B1 period-wait shape: with the FK a writer holding the payroll-period row that then moves a guard onto the store is
//       stopped by the RPC's FOR UPDATE and Postgres breaks the cycle (the writer lands, nothing is closed). The old interleaving (a
//       guard landing during the period wait, unblocked) is not reachable with the FK, so the final staffing re-check is DEFENCE IN
//       DEPTH; it is still proven live by simulating a writer that bypasses the FK (the constraint dropped): the guard landing during
//       the wait is seen -> held guards_posted; BITE: without the re-check the same interleaving terminates the staffed store;
//   (f) the funnel's lock order (guard row FOR UPDATE, then - #1803 - the store FOR SHARE) vs the RPC, both start orders: no deadlock;
//   (g) a lock wait that still exists (the payroll-period row) past lock_timeout (5s) rolls the call back (55P03), never closes; BITE:
//       without the SET the same wait is unbounded (it ends closed after the writer commits);
//   (h) the replacement kept its config and ACL: invoker, volatile, all SETs, EXECUTE for service_role only;
//   (i) R9-F1: the body marker public.detachment_auto_close_body_version() (the runner requires it, so it can tell this body from the
//       20261110140000 one on production): returns 2, service_role only;
//   (j) #1830: the gate also needs gm_commit_transition(jsonb) and gm_file_movement(jsonb) to exist AND reference the helper (the
//       fixture installs minimal stand-ins; a partial rollback of #1803 - helper present, a writer unwired or gone - holds
//       writer_guard_missing; BITE: without that clause the same call closes the store);
//   (k) R10-F1: the marker is derived from the installed body: re-installing the REAL 20261110140000 body (the operator rollback) makes it
//       answer < 2 for service_role, restoring the new body makes it answer 2 again; a missing function answers < 2 (fail-closed).
//       BITE: a constant-2 marker (the first R9-F1 shape) still answers 2 over the old body.
//       R11: the marker matches the gate's literal answer 'writer_guard_missing'::text, not the bare words: a stand-in body that only
//       MENTIONS writer_guard_missing in a comment answers < 2. BITE: a bare-substring marker (the R10-F1 shape) answers 2 over it.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'
import base from './20261110140000-detachment-auto-close.mjs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const ALPHA = 11, BRAVO = 12
const GUARD = 31
const MOVER = 32    // a guard of ANOTHER store (BRAVO); the arms move it ONTO ALPHA
const GUARD2 = 33   // a second resigned guard of ALPHA (the bulk-shaped writer locks GUARD2 then GUARD: reverse id order)
const NEWGUARD = 34 // inserted onto ALPHA by an arm
const T = `public.detachment_today_pht()`

const PAYLOAD = readFileSync('supabase/migrations/20261111230000_detachment_auto_close_staffing_recheck.sql', 'utf8')

// #1803's predicate, copied verbatim from supabase/migrations/20261111210000_gm_closed_store_conflict.sql (not merged here yet): the
// auto-close RPC refuses to close anything while it is missing, and the arms need the real FOR SHARE + re-read behaviour.
const HELPER_SIG = 'public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)'
const HELPER = `
CREATE OR REPLACE FUNCTION public.gm_closed_store_conflict(
  p_cur_status text, p_cur_det uuid, p_new_status text, p_new_det uuid, p_lock boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_status text;
  v_name   text;
  v_end    date;
BEGIN
  IF p_new_det IS NULL OR public.is_permanent_out_status(p_new_status) THEN
    RETURN NULL;
  END IF;
  IF NOT (p_new_det IS DISTINCT FROM p_cur_det OR public.is_permanent_out_status(p_cur_status)) THEN
    RETURN NULL;
  END IF;

  -- plain read first: the state answer survives an RLS-restricted caller whose FOR SHARE below locks nothing
  SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
  IF NOT FOUND THEN
    RETURN NULL;   -- unknown or invisible detachment: never a conflict at the predicate level (the employees FK judges unknown ids)
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_new_det FOR SHARE;   -- bounded by lock_timeout; a no-op under RLS
    -- re-read after the lock wait: READ COMMITTED sees a termination that committed while we waited
    SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_status IS DISTINCT FROM 'terminated' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('detachment_id', p_new_det, 'detachment_name', v_name, 'end_date', v_end);
END
$$;
REVOKE ALL ON FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean) TO authenticated, service_role;
`

// The movement funnel's two writers (#1803 wires them to the helper; their full bodies need most of the guard-movement schema, so the
// arms carry minimal stand-ins with the REAL signatures whose prosrc references the helper). The gate (#1830) reads only pg_proc.prosrc.
const WRITER_SIGS = { commit: 'public.gm_commit_transition(jsonb)', file: 'public.gm_file_movement(jsonb)' }
const writerFn = (name, wired) => `
CREATE OR REPLACE FUNCTION public.${name}(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN ${wired ? 'RETURN public.gm_closed_store_conflict(NULL, NULL, NULL, NULL, false);' : 'RETURN NULL;'} END $$;`
const WRITERS_WIRED = writerFn('gm_commit_transition', true) + writerFn('gm_file_movement', true)

const fixture = `${base.fixture}
${base.payload}
${HELPER}
${WRITERS_WIRED}
-- Two resigned guards still on ALPHA: hold 4 (guards_posted) passes on them. MOVER is on BRAVO.
INSERT INTO public.employees (id, detachment_id, status) VALUES ('${id(GUARD)}', '${id(ALPHA)}', 'resigned');
INSERT INTO public.employees (id, detachment_id, status) VALUES ('${id(GUARD2)}', '${id(ALPHA)}', 'resigned');
INSERT INTO public.employees (id, detachment_id, status) VALUES ('${id(MOVER)}', '${id(BRAVO)}', 'on_duty');
`

const q = (s) => `'${s.replace(/'/g, "''")}'`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION ${q(msg)}; END IF; END $t$;`
const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const st = (n) => `(SELECT status FROM public.detachments WHERE id = '${id(n)}')`
const closuresOf = (n) => `(SELECT count(*) FROM public.detachment_auto_closures WHERE detachment_id = '${id(n)}')`
const result = (who) => `(SELECT outcome FROM public.race_results WHERE session = '${who}')`
const empStatus = (n) => `(SELECT status FROM public.employees WHERE id = '${id(n)}')`
const empStore = (n) => `(SELECT detachment_id FROM public.employees WHERE id = '${id(n)}')`
// A later, third session (the check) re-runs the RPC on ALPHA and reads the hold it answers.
const rerunHold = `(SELECT hold_key FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${T} - 10))`

const mutateOnce = (text, needle, replacement, what) => {
  const parts = text.split(needle)
  if (parts.length !== 2) throw new Error(`bite setup: ${what} needle matched ${parts.length - 1} times (expected exactly 1)`)
  return parts.join(replacement)
}
const AUTO_CLOSE_FN = (() => {
  const head = 'CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment('
  const start = PAYLOAD.indexOf(head)
  if (start < 0) throw new Error('auto_close_ended_detachment not found in the migration')
  const tail = 'END $$;'
  const end = PAYLOAD.indexOf(tail, start)
  if (end < 0) throw new Error('end of auto_close_ended_detachment not found')
  return PAYLOAD.slice(start, end + tail.length)
})()
// The repeated check neutralised: the staffing re-check's own comment anchors it (hold 4's text is identical, so the anchor is the
// re-check's leading comment line, which occurs once). Only the re-check's IF is turned off.
const RECHECK_HEAD = `  -- Staffing re-check (R6-B1): hold 4 again, after the last lock wait. Same status list as hold 4 (parity-tested twice in
  -- lib/detachments/__tests__/auto-close-sql-parity.test.ts); a guard activated while we waited is seen here.
  IF EXISTS (`
const NO_STAFFING_RECHECK = mutateOnce(AUTO_CLOSE_FN, RECHECK_HEAD, RECHECK_HEAD.replace(/IF EXISTS \($/, 'IF false AND EXISTS ('), 'staffing re-check')
// NOWAIT removed from the employees lock (a plain FOR SHARE, the R7-B1 first fix) / from the detachment lock.
const NO_EMPLOYEE_NOWAIT = mutateOnce(AUTO_CLOSE_FN, 'ORDER BY e.id FOR SHARE NOWAIT) l;', 'ORDER BY e.id FOR SHARE) l;', 'employees NOWAIT')
const NO_DETACHMENT_NOWAIT = mutateOnce(AUTO_CLOSE_FN, 'WHERE d.id = p_id FOR UPDATE NOWAIT;', 'WHERE d.id = p_id FOR UPDATE;', 'detachment NOWAIT')
// The R8-B1 gate switched off (the condition can never hold): the RPC then ignores a missing writer guard.
// (the writers are wired in that bite's world, so the helper-existence line is the only part of the gate that could hold)
const NO_WRITER_GUARD_GATE = mutateOnce(AUTO_CLOSE_FN, `gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NULL\n`, `gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NULL AND false\n`, 'writer-guard gate')
const DROP_HELPER = `DROP FUNCTION ${HELPER_SIG};`
// #1830: the helper present, one writer present but NOT calling it (a partial rollback of #1803) / missing altogether.
const UNWIRE_COMMIT = writerFn('gm_commit_transition', false)
const UNWIRE_FILE = writerFn('gm_file_movement', false)
const DROP_COMMIT = `DROP FUNCTION ${WRITER_SIGS.commit};`
const DROP_FILE = `DROP FUNCTION ${WRITER_SIGS.file};`
// the #1830 clause switched off (only the helper's existence is checked, the R8-B1 gate as first shipped)
const WRITER_WIRING_CLAUSE = `     OR to_regprocedure('public.gm_commit_transition(jsonb)') IS NULL
     OR to_regprocedure('public.gm_file_movement(jsonb)') IS NULL
     OR EXISTS (SELECT 1 FROM pg_proc p
                WHERE p.oid IN (to_regprocedure('public.gm_commit_transition(jsonb)')::oid, to_regprocedure('public.gm_file_movement(jsonb)')::oid)
                  AND p.prosrc NOT LIKE '%gm_closed_store_conflict%') THEN`
const NO_WRITER_WIRING_CHECK = mutateOnce(AUTO_CLOSE_FN, WRITER_WIRING_CLAUSE, '     THEN', 'writer wiring clause')
// R10-F1: the REAL 20261110140000 body of auto_close_ended_detachment (the one on production), re-installed as an operator rollback would.
const OLD_BODY = base.payload.slice(base.payload.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment('),
  base.payload.indexOf('END $$;', base.payload.indexOf('CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')) + 'END $$;'.length)
if (!OLD_BODY.startsWith('CREATE OR REPLACE FUNCTION') || OLD_BODY.includes('writer_guard_missing')) throw new Error('old body extraction')
// the first-shipped marker: a constant
const CONSTANT_MARKER = mutateOnce(PAYLOAD.slice(PAYLOAD.indexOf('CREATE OR REPLACE FUNCTION public.detachment_auto_close_body_version()'), PAYLOAD.indexOf('COMMENT ON FUNCTION public.detachment_auto_close_body_version()')),
  /AS \$\$[\s\S]*?\$\$;/.exec(PAYLOAD.slice(PAYLOAD.indexOf('CREATE OR REPLACE FUNCTION public.detachment_auto_close_body_version()')))[0], 'AS $$ SELECT 2 $$;', 'derived marker body')
// R11: a same-signature stand-in body that carries the bare words only in a comment (no gate, no 'writer_guard_missing'::text literal)
const COMMENT_ONLY_BODY = `CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date)
RETURNS TABLE (outcome text, hold_key text, batch_id uuid) LANGUAGE sql AS $b$
  -- a later body that dropped the gate but kept this note: writer_guard_missing
  SELECT 'closed'::text, NULL::text, NULL::uuid
$b$;`
// the R10-F1 marker: a bare substring match on the hold key
const BARE_SUBSTRING_MARKER = mutateOnce(PAYLOAD.slice(PAYLOAD.indexOf('CREATE OR REPLACE FUNCTION public.detachment_auto_close_body_version()'), PAYLOAD.indexOf('COMMENT ON FUNCTION public.detachment_auto_close_body_version()')),
  "'''writer_guard_missing''::text'", "'writer_guard_missing'", 'marker literal')
// prosrc of the INSTALLED functions, for the (k)/(k2) bites to prove their sabotage survived the payload
const BODY_SRC = "(SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.auto_close_ended_detachment(uuid,date)')::oid)"
const MARKER_SRC = "(SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.detachment_auto_close_body_version()')::oid)"
const NO_LOCK_TIMEOUT = mutateOnce(AUTO_CLOSE_FN, `SET lock_timeout = '5s'\nAS $$`, 'AS $$', 'lock_timeout SET')

const upsertResult = (who, expr) => `INSERT INTO public.race_results VALUES ('${who}', ${expr}) ON CONFLICT (session) DO UPDATE SET outcome = EXCLUDED.outcome`
// s1 holds its transaction until s2 is seen BLOCKED on it (only for waits that SHOULD happen: the period-row arms).
const WAIT_FOR_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// s1 holds its transaction until s2 has FINISHED (its result row is committed): the RPC must not wait on s1. Strict: it raises if s2
// never finishes within 10 s (= s2 waited on s1).
const HOLD_UNTIL_S2_DONE = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'no-wait violated: s2 did not finish while s1 held its locks';
END $w$;`
// The bite twin: RECORDS what happened within 3 s ('finished' or 'waiting' = s2 was still blocked on s1) and then lets s1 go on.
const OBSERVE_S2_DONE = `
RESET ROLE;
DO $w$ DECLARE i int; seen boolean := false; BEGIN
  FOR i IN 1..30 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN seen := true; EXIT; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  ${upsertResult('s1_obs', `CASE WHEN seen THEN 'finished' ELSE 'waiting' END`)};
END $w$;`
// s1 goes on once s2 is blocked on it OR s2 has finished (up to 6 s): the bulk writer must not stall when the RPC does not wait.
const SETTLE_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..60 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2')
       OR EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
                  AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
END $w$;`
// s2 first waits (as superuser) until s1 actually HOLDS an advisory lock, so a slow s1 connect can't let s2 win.
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const gateOn = (key) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND objid = ${key}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took advisory lock ${key}';
END $g$;`
const autoClose = (who, n, last = `${T} - 10`) => `DO $x$ DECLARE v record; BEGIN
  SELECT * INTO v FROM public.auto_close_ended_detachment('${id(n)}', ${last});
  ${upsertResult(who, `v.outcome || ':' || coalesce(v.hold_key, '')`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $x$;`
const RPC_AS_S2 = `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`

// (a) the UNCOMMITTED activation of a guard already on the store. s1 flips it and stays in the transaction until s2 (the RPC) has
// finished; the bite only OBSERVES (s2 may be waiting) and then commits.
const activation = (wait) => ({
  s1: `BEGIN;
UPDATE public.employees SET status = 'on_duty' WHERE id = '${id(GUARD)}';
SELECT pg_advisory_xact_lock(4242);
${wait}
COMMIT;`,
  s2: RPC_AS_S2,
})
const UNCOMMITTED_ACTIVATION = activation(HOLD_UNTIL_S2_DONE)
const UNCOMMITTED_ACTIVATION_OBSERVED = activation(OBSERVE_S2_DONE)

// (b) a bulk-shaped writer (bulk_apply_guard_movement locks guards FOR UPDATE in the CALLER's order; a multi-row UPDATE locks in scan
// order) takes the store's two guards in REVERSE id order. s1 holds the higher id first; the RPC then runs (plain FOR SHARE: it locks
// the lower id and waits on the higher; NOWAIT: it answers busy); s1 goes on to the lower id and commits. The writer records its own
// outcome so a deadlock victim on either side shows as 40P01.
const REVERSE_WRITER_FIRST = {
  s1: `BEGIN;
SELECT 1 FROM public.employees WHERE id = '${id(GUARD2)}' FOR UPDATE;
SELECT pg_advisory_xact_lock(4242);
${SETTLE_S2}
DO $r$ BEGIN
  PERFORM 1 FROM public.employees WHERE id = '${id(GUARD)}' FOR UPDATE;
  UPDATE public.employees SET status = status WHERE id IN ('${id(GUARD)}', '${id(GUARD2)}');
  ${upsertResult('s1', `'done'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
COMMIT;`,
  s2: RPC_AS_S2,
}
// The RPC first (its transaction open: employees + store locked, termination uncommitted); the reverse-order writer then waits for it
// (the RPC never waits for the writer) and lands after the commit. s2 starts only after the RPC returned (advisory lock 4243).
const RPC_FIRST_REVERSE_WRITER = {
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4243);\n${WAIT_FOR_S2}\nCOMMIT;`,
  s2: `${gateOn(4243)}
DO $r$ BEGIN
  PERFORM 1 FROM public.employees WHERE id = '${id(GUARD2)}' FOR UPDATE;
  PERFORM 1 FROM public.employees WHERE id = '${id(GUARD)}' FOR UPDATE;
  ${upsertResult('s2', `'done'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s2', 'SQLSTATE')}; END $r$;`,
}

// (c) a writer holding FOR KEY SHARE on the store through the FK: an INSERT of a guard onto it / a move of a guard onto it, uncommitted.
const keyShare = (write, wait) => ({
  s1: `BEGIN;
${write};
SELECT pg_advisory_xact_lock(4242);
${wait}
COMMIT;`,
  s2: RPC_AS_S2,
})
const INSERT_ONTO = `INSERT INTO public.employees (id, detachment_id, status) VALUES ('${id(NEWGUARD)}', '${id(ALPHA)}', 'on_duty')`
const MOVE_ONTO = `UPDATE public.employees SET status = 'on_duty', detachment_id = '${id(ALPHA)}' WHERE id = '${id(MOVER)}'`

// (d) the known limit: the RPC first (transaction open), then a plain move of MOVER onto the store, no helper. The move waits for the
// RPC's commit (FOR KEY SHARE vs FOR UPDATE) and lands. FUNNEL_WRITE is the guarded shape: guard row FOR UPDATE, then the REAL
// gm_closed_store_conflict (destination FOR SHARE, re-read after the wait, refuse a terminated store).
const PLAIN_MOVE = (who) => `DO $f$ BEGIN
  ${MOVE_ONTO};
  ${upsertResult(who, `'placed'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $f$;`
const FUNNEL_WRITE = (who, guard, into) => `DO $f$ DECLARE e record; c jsonb; BEGIN
  SELECT x.status, x.detachment_id INTO e FROM public.employees x WHERE x.id = '${id(guard)}' FOR UPDATE;
  c := public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', '${id(into)}');
  IF c IS NOT NULL THEN ${upsertResult(who, `'refused'`)};
  ELSE UPDATE public.employees SET status = 'on_duty', detachment_id = '${id(into)}' WHERE id = '${id(guard)}'; ${upsertResult(who, `'placed'`)};
  END IF;
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $f$;`
// The RPC first: s1 runs it inside an open transaction and commits once the other write (s2) is seen blocked.
const RPC_FIRST = (write2) => ({
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4243);\n${WAIT_FOR_S2}\nCOMMIT;`,
  s2: `${gateOn(4243)}\n${write2}`,
})

// (e) a writer holding the covering payroll-period row (s1) that then moves MOVER onto the store while the RPC (s2) waits on the period:
// the move waits on the RPC's FOR UPDATE of the store (the FK's FOR KEY SHARE), the RPC waits on the period: a cycle.
const PERIOD_HOLDER_MOVES = {
  s1: `BEGIN;
SELECT 1 FROM public.payroll_periods WHERE id = '${id(950)}' FOR UPDATE;
SELECT pg_advisory_xact_lock(4242);
${WAIT_FOR_S2}
DO $r$ BEGIN
  ${MOVE_ONTO};
  ${upsertResult('s1', `'placed'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
COMMIT;`,
  s2: RPC_AS_S2,
}
// The same interleaving with NO lock between the move and the store (the FK dropped by the arm's setup: a writer that bypasses it):
// the guard lands during the RPC's period wait, no conflict; only the re-check can see it.
const FK_BYPASS_MOVE = {
  s1: `BEGIN;
SELECT 1 FROM public.payroll_periods WHERE id = '${id(950)}' FOR UPDATE;
SELECT pg_advisory_xact_lock(4242);
${WAIT_FOR_S2}
${MOVE_ONTO};
COMMIT;`,
  s2: RPC_AS_S2,
}
const DROP_FK = `ALTER TABLE public.employees DROP CONSTRAINT employees_detachment_id_fkey;`

// (f) the movement funnel's shape (gm_commit_transition + #1803's gm_closed_store_conflict): the guard's employees row FOR UPDATE, THEN
// the destination store FOR SHARE. The funnel first: s1 holds both until the RPC (which cannot wait) has finished.
const FUNNEL_FIRST = (guard, into) => ({
  s1: `BEGIN;
SELECT 1 FROM public.employees WHERE id = '${id(guard)}' FOR UPDATE;
SELECT 1 FROM public.detachments WHERE id = '${id(ALPHA)}' FOR SHARE;
SELECT pg_advisory_xact_lock(4242);
${HOLD_UNTIL_S2_DONE}
UPDATE public.employees SET status = 'on_duty', detachment_id = '${id(into)}' WHERE id = '${id(guard)}';
${upsertResult('s1', `'placed'`)};
COMMIT;`,
  s2: RPC_AS_S2,
})

// (g) a wait that still exists: s1 holds the covering payroll-period row for 7 s (> lock_timeout 5s) and then commits unchanged.
const LONG_PERIOD_WAIT = {
  s1: `BEGIN;
SELECT 1 FROM public.payroll_periods WHERE id = '${id(950)}' FOR UPDATE;
SELECT pg_advisory_xact_lock(4242);
SELECT pg_sleep(7);
COMMIT;`,
  s2: RPC_AS_S2,
}

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'smoke: the replacement applies over the shipped body (postcondition included) and an eligible store still closes',
      setup: `DELETE FROM public.employees WHERE id IN ('${id(GUARD)}', '${id(GUARD2)}');`,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${T} - 10) WHERE outcome = 'closed' AND hold_key IS NULL AND batch_id IS NOT NULL) = 1`, 'smoke: not closed') +
        assert(`${st(ALPHA)} = 'terminated' AND ${closuresOf(ALPHA)} = 1`, 'smoke: store not terminated / closures row missing'),
      expect: 'pass' },

    // (a)
    { name: '(a) an UNCOMMITTED activation of a guard on the store: the RPC answers held:busy at once (no wait), the store stays operational; after the commit a re-run holds guards_posted',
      race: UNCOMMITTED_ACTIVATION,
      check: assert(`${result('s2')} = 'held:busy'`, 'uncommitted activation: the RPC must answer held:busy (closed = it closed a staffed store; a SQLSTATE = it errored)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'uncommitted activation: the store must stay operational with no closures row') +
        assert(`${empStatus(GUARD)} = 'on_duty'`, 'uncommitted activation: the activation must have landed') +
        asService +
        assert(`${rerunHold} = 'guards_posted'`, 'uncommitted activation: after the commit a re-run must hold guards_posted') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'uncommitted activation: the re-run must not close it'),
      expect: 'pass' },
    { name: 'bite (a): without NOWAIT on the employees lock the RPC is seen WAITING on the uncommitted activation (then holds guards_posted)',
      inject: NO_EMPLOYEE_NOWAIT,
      race: UNCOMMITTED_ACTIVATION_OBSERVED,
      check: assert(`${result('s1_obs')} = 'waiting'`, 'bite: the RPC finished while the writer was open even without NOWAIT - the no-wait arm proves nothing') +
        assert(`${result('s2')} = 'held:guards_posted'`, 'bite: after the writer commits the waiting RPC must see the activation'),
      expect: 'pass' },

    // (b)
    { name: '(b) a bulk-shaped writer locking two guards of the store in REVERSE id order vs the RPC: no 40P01, the writer commits, the RPC answers busy',
      race: REVERSE_WRITER_FIRST,
      check: assert(`${result('s1')} = 'done'`, 'reverse writer: the writer must commit (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${result('s2')} = 'held:busy'`, 'reverse writer: the RPC must answer held:busy (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`NOT EXISTS (SELECT 1 FROM public.race_results WHERE outcome = '40P01')`, 'reverse writer: no deadlock victim') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'reverse writer: the store must stay operational'),
      expect: 'pass' },
    { name: '(b) the RPC first, then a reverse-order writer: the writer waits for the RPC (never the other way round), no 40P01, both land',
      race: RPC_FIRST_REVERSE_WRITER,
      check: assert(`${result('s1')} = 'closed:' AND ${result('s2')} = 'done'`, 'RPC first + reverse writer: the RPC must close and the writer commit (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${st(ALPHA)} = 'terminated' AND ${closuresOf(ALPHA)} = 1`, 'RPC first + reverse writer: the store must be terminated'),
      expect: 'pass' },
    { name: 'bite (b): without NOWAIT the same reverse-order interleaving deadlocks (40P01)',
      inject: NO_EMPLOYEE_NOWAIT,
      race: REVERSE_WRITER_FIRST,
      check: assert(`(SELECT count(*) FROM public.race_results WHERE outcome = '40P01') >= 1`, 'bite: no deadlock recorded - the reverse-order arm proves nothing'),
      expect: 'pass' },

    // (c)
    { name: '(c) a writer holding FOR KEY SHARE on the store (a guard INSERTED onto it, uncommitted): held:busy at once, store operational; after the commit a re-run holds guards_posted',
      race: keyShare(INSERT_ONTO, HOLD_UNTIL_S2_DONE),
      check: assert(`${result('s2')} = 'held:busy'`, 'insert onto: the RPC must answer held:busy') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'insert onto: the store must stay operational') +
        asService +
        assert(`${rerunHold} = 'guards_posted'`, 'insert onto: after the commit a re-run must hold guards_posted'),
      expect: 'pass' },
    { name: '(c) a writer holding FOR KEY SHARE on the store (a guard MOVED onto it, uncommitted): held:busy at once, store operational; after the commit a re-run holds guards_posted',
      race: keyShare(MOVE_ONTO, HOLD_UNTIL_S2_DONE),
      check: assert(`${result('s2')} = 'held:busy'`, 'move onto: the RPC must answer held:busy') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'move onto: the store must stay operational') +
        asService +
        assert(`${rerunHold} = 'guards_posted'`, 'move onto: after the commit a re-run must hold guards_posted'),
      expect: 'pass' },
    { name: 'bite (c): without NOWAIT on the detachment lock the RPC is seen WAITING on the writer\'s FOR KEY SHARE',
      inject: NO_DETACHMENT_NOWAIT,
      race: keyShare(INSERT_ONTO, OBSERVE_S2_DONE),
      check: assert(`${result('s1_obs')} = 'waiting'`, 'bite: the RPC finished while the writer was open even without NOWAIT - the key-share arm proves nothing'),
      expect: 'pass' },

    // (d)
    { name: '(d) R8-B1: with the writer-side guard installed (the real gm_closed_store_conflict) a move of a guard onto the store after the RPC holds it is REFUSED: no deadlock, the mover stays on its own store',
      race: RPC_FIRST(FUNNEL_WRITE('s2', MOVER, ALPHA)),
      check: assert(`${result('s1')} = 'closed:' AND ${result('s2')} = 'refused'`, 'RPC first (helper): the RPC must close and the move must be refused (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${st(ALPHA)} = 'terminated' AND ${empStore(MOVER)} = '${id(BRAVO)}' AND ${empStatus(MOVER)} = 'on_duty'`, 'RPC first (helper): the mover must still be on its own store'),
      expect: 'pass' },
    { name: '(d) R8-B1 gate: while gm_closed_store_conflict does not exist the RPC closes NOTHING and answers held:writer_guard_missing; the same call closes once the function is back',
      setup: DROP_HELPER,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'writer_guard_missing' AND batch_id IS NULL) = 1`, 'gate: a missing writer guard must hold writer_guard_missing') +
        assert(`${st(BRAVO)} = 'operational' AND ${closuresOf(BRAVO)} = 0`, 'gate: nothing may be closed while the guard is missing') +
        'RESET ROLE;' + HELPER + asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'guards_posted') = 1`, 'gate: with the writer guard back the call proceeds to the ordinary holds (BRAVO still has an on-duty guard)'),
      expect: 'pass' },
    { name: '#1830: the helper present but gm_commit_transition does not call it (a partial rollback of #1803) -> held:writer_guard_missing, nothing closed; re-wired, the same call proceeds',
      setup: UNWIRE_COMMIT,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'writer_guard_missing' AND batch_id IS NULL) = 1`, '#1830: an unwired gm_commit_transition must hold writer_guard_missing') +
        assert(`${st(BRAVO)} = 'operational' AND ${closuresOf(BRAVO)} = 0`, '#1830: nothing may be closed') +
        'RESET ROLE;' + writerFn('gm_commit_transition', true) + asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'guards_posted') = 1`, '#1830: wired again, the call proceeds to the ordinary holds'),
      expect: 'pass' },
    { name: '#1830: the helper present but gm_file_movement does not call it -> held:writer_guard_missing, nothing closed',
      setup: UNWIRE_FILE,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'writer_guard_missing' AND batch_id IS NULL) = 1`, '#1830: an unwired gm_file_movement must hold writer_guard_missing') +
        assert(`${st(BRAVO)} = 'operational' AND ${closuresOf(BRAVO)} = 0`, '#1830: nothing may be closed'),
      expect: 'pass' },
    { name: '#1830: the helper present but gm_commit_transition / gm_file_movement missing -> held:writer_guard_missing',
      setup: DROP_COMMIT,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'writer_guard_missing') = 1`, '#1830: a missing gm_commit_transition must hold writer_guard_missing') +
        'RESET ROLE;' + writerFn('gm_commit_transition', true) + DROP_FILE + asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(BRAVO)}', ${T} - 10) WHERE outcome = 'held' AND hold_key = 'writer_guard_missing') = 1`, '#1830: a missing gm_file_movement must hold writer_guard_missing') +
        assert(`${st(BRAVO)} = 'operational' AND ${closuresOf(BRAVO)} = 0`, '#1830: nothing may be closed'),
      expect: 'pass' },
    { name: 'bite #1830: without the writer-wiring clause the same unwired-writer call closes the store',
      setup: UNWIRE_COMMIT,
      inject: NO_WRITER_WIRING_CHECK,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${T} - 10) WHERE outcome = 'closed') = 1`, 'bite: without the wiring clause the RPC must close ALPHA although gm_commit_transition ignores the helper - the #1830 arms prove nothing') +
        assert(`${st(ALPHA)} = 'terminated'`, 'bite: ALPHA must be terminated'),
      expect: 'pass' },
    { name: '(d) R8-B1 gate answers BEFORE any lock: a writer holding FOR KEY SHARE on the store (which makes the RPC answer busy) does not change the answer, no wait',
      setup: DROP_HELPER,
      race: keyShare(INSERT_ONTO, HOLD_UNTIL_S2_DONE),
      check: assert(`${result('s2')} = 'held:writer_guard_missing'`, 'gate before locks: the RPC must answer held:writer_guard_missing at once (busy = the gate runs after the lock; closed = no gate)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'gate before locks: nothing may be closed'),
      expect: 'pass' },
    { name: 'bite (d): without the gate the same call (no writer guard installed) closes the store',
      setup: DROP_HELPER,
      inject: NO_WRITER_GUARD_GATE,
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${T} - 10) WHERE outcome = 'closed') = 1`, 'bite: without the gate the RPC must close ALPHA although no writer guard exists - the gate arms prove nothing') +
        assert(`${st(ALPHA)} = 'terminated'`, 'bite: ALPHA must be terminated'),
      expect: 'pass' },
    { name: '(d) REMAINING EXPOSURE (PR 3b, as for a manual close today): a writer that does not call the helper at all still lands an ACTIVE guard on the terminated store',
      race: RPC_FIRST(PLAIN_MOVE('s2')),
      check: assert(`${result('s1')} = 'closed:' AND ${result('s2')} = 'placed'`, '3b exposure: the RPC must close and the unguarded move must land (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${st(ALPHA)} = 'terminated' AND ${empStore(MOVER)} = '${id(ALPHA)}' AND ${empStatus(MOVER)} = 'on_duty'`, '3b exposure: an unguarded writer still lands - if this fails a writer guard now covers it, update the header'),
      expect: 'pass' },
    { name: '(d) the RPC first vs the funnel writing a guard already on the store: no deadlock, the RPC closes and the funnel sees the terminated store',
      race: RPC_FIRST(FUNNEL_WRITE('s2', GUARD, ALPHA)),
      check: assert(`${result('s1')} = 'closed:' AND ${result('s2')} = 'refused'`, 'RPC first (own guard): the RPC must close and the write must be refused (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${st(ALPHA)} = 'terminated' AND ${empStatus(GUARD)} = 'resigned'`, 'RPC first (own guard): the guard must be untouched on the terminated store'),
      expect: 'pass' },

    // (e)
    { name: '(e) the period-wait shape with the FK: a writer holding the period row that moves a guard onto the store makes a cycle with the RPC; Postgres breaks it on the cron\'s side, the move lands, nothing is closed',
      race: PERIOD_HOLDER_MOVES,
      check: assert(`${result('s1')} = 'placed'`, 'period holder: the writer\'s move must land (the writer must not be the deadlock victim)') +
        assert(`${result('s2')} IN ('40P01', '55P03')`, 'period holder: the RPC must be the one that gives way (40P01 / 55P03), never close over the move') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0 AND ${empStore(MOVER)} = '${id(ALPHA)}'`, 'period holder: store operational, mover landed'),
      expect: 'pass' },
    { name: '(e) DEFENCE IN DEPTH (a writer that bypasses the FK, simulated by dropping it): a guard landing during the RPC\'s payroll-period wait is seen by the final staffing re-check -> held guards_posted',
      setup: DROP_FK,
      race: FK_BYPASS_MOVE,
      check: assert(`${result('s2')} = 'held:guards_posted'`, 'bypass: the RPC must answer held guards_posted (closed = it closed a staffed store)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'bypass: the store must stay operational with no closures row') +
        assert(`${empStore(MOVER)} = '${id(ALPHA)}'`, 'bypass: the move onto the store must have landed'),
      expect: 'pass' },
    { name: 'bite (e): with the repeated guards_posted check removed the same FK-bypassing interleaving terminates the staffed store',
      setup: DROP_FK,
      inject: NO_STAFFING_RECHECK,
      race: FK_BYPASS_MOVE,
      check: assert(`${result('s2')} = 'closed:' AND ${st(ALPHA)} = 'terminated'`, 'bite: the RPC did not close over the activation - the re-check arm proves nothing'),
      expect: 'pass' },

    // (f)
    { name: '(f) funnel first (guard on the store: its row FOR UPDATE, then the store FOR SHARE, then write) vs the RPC: no deadlock, the RPC yields (busy), the write commits',
      race: FUNNEL_FIRST(GUARD, ALPHA),
      check: assert(`${result('s1')} = 'placed' AND ${result('s2')} = 'held:busy'`, 'funnel first: the write must commit and the RPC answer busy (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'funnel first: the store must stay operational'),
      expect: 'pass' },
    { name: '(f) funnel first moving a guard ONTO the store (the mover\'s row, then the store FOR SHARE) vs the RPC: no deadlock, the RPC yields (busy), the move commits',
      race: FUNNEL_FIRST(MOVER, ALPHA),
      check: assert(`${result('s1')} = 'placed' AND ${result('s2')} = 'held:busy'`, 'move first: the move must commit and the RPC answer busy (a SQLSTATE here, 40P01 included, is a failure)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0 AND ${empStore(MOVER)} = '${id(ALPHA)}'`, 'move first: the store must stay operational, the mover on it'),
      expect: 'pass' },

    // (g)
    { name: '(g) a wait that still exists (the payroll-period row) past lock_timeout (5s) rolls the call back with 55P03 and never closes',
      race: LONG_PERIOD_WAIT,
      check: assert(`${result('s2')} = '55P03'`, 'timeout: the RPC must fail with 55P03 (lock_not_available)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'timeout: nothing may be closed'),
      expect: 'pass' },
    { name: 'bite (g): without the lock_timeout SET the same wait is not bounded (the RPC closes after the writer commits)',
      inject: NO_LOCK_TIMEOUT,
      race: LONG_PERIOD_WAIT,
      check: assert(`${result('s2')} = 'closed:'`, 'timeout bite: without the SET the RPC must wait out the writer and close'),
      expect: 'pass' },

    // (h)
    { name: '(h) the replacement kept its config and ACL: invoker, volatile, all three SETs, EXECUTE for service_role only',
      check: assert(`(SELECT NOT prosecdef AND provolatile = 'v' AND proconfig @> ARRAY['search_path=public, pg_temp', 'plan_cache_mode=force_custom_plan', 'lock_timeout=5s'] FROM pg_proc WHERE oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)`, 'config: invoker / volatile / SETs lost') +
        assert(`NOT has_function_privilege('anon', 'public.auto_close_ended_detachment(uuid,date)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.auto_close_ended_detachment(uuid,date)', 'EXECUTE') AND has_function_privilege('service_role', 'public.auto_close_ended_detachment(uuid,date)', 'EXECUTE')`, 'acl: anon / authenticated must not execute, service_role must') +
        assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure AND a.grantee = 0)`, 'acl: PUBLIC must not execute'),
      expect: 'pass' },

    // (i) R9-F1: the body marker the runner requires before it drives the RPC
    { name: '(i) R9-F1: detachment_auto_close_body_version() returns 2 for service_role, is invoker / stable / pinned, and anon, authenticated and PUBLIC cannot execute it',
      check: assert(`(SELECT NOT prosecdef AND provolatile = 's' AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc WHERE oid = 'public.detachment_auto_close_body_version()'::regprocedure)`, 'marker: invoker / stable / search_path lost') +
        assert(`NOT has_function_privilege('anon', 'public.detachment_auto_close_body_version()', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.detachment_auto_close_body_version()', 'EXECUTE') AND has_function_privilege('service_role', 'public.detachment_auto_close_body_version()', 'EXECUTE')`, 'marker acl: anon / authenticated must not execute, service_role must') +
        assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.detachment_auto_close_body_version()'::regprocedure AND a.grantee = 0)`, 'marker acl: PUBLIC must not execute') +
        asService +
        assert(`public.detachment_auto_close_body_version() = 2`, 'marker: service_role must read version 2'),
      expect: 'pass' },

    // (k) R10-F1: the marker follows the installed body, not a constant
    { name: '(k) R10-F1: the marker answers 2 over the new body, < 2 once the 20261110140000 body is re-installed (rollback) or the function is gone, and 2 again after restoring the new body',
      check: asService +
        assert(`public.detachment_auto_close_body_version() = 2`, 'marker: must answer 2 over the new body') +
        'RESET ROLE;' + OLD_BODY + asService +
        assert(`public.detachment_auto_close_body_version() < 2`, 'marker: must answer < 2 over the re-installed 20261110140000 body (a constant marker still says 2)') +
        'RESET ROLE; DROP FUNCTION public.auto_close_ended_detachment(uuid, date);' + asService +
        assert(`public.detachment_auto_close_body_version() < 2`, 'marker: must answer < 2 while the function is missing (fail-closed)') +
        'RESET ROLE;' + AUTO_CLOSE_FN + asService +
        assert(`public.detachment_auto_close_body_version() = 2`, 'marker: must answer 2 again once the new body is restored'),
      expect: 'pass' },
    { name: '(k2) R11: the marker needs the gate literal, not the bare words: a stand-in body that only mentions writer_guard_missing in a comment answers < 2; the real body restored answers 2',
      check: asService +
        assert(`public.detachment_auto_close_body_version() = 2`, 'marker: must answer 2 over the new body') +
        'RESET ROLE;' + COMMENT_ONLY_BODY + asService +
        assert(`public.detachment_auto_close_body_version() < 2`, 'marker: must answer < 2 over a body that only mentions writer_guard_missing in a comment') +
        'RESET ROLE;' + AUTO_CLOSE_FN + asService +
        assert(`public.detachment_auto_close_body_version() = 2`, 'marker: must answer 2 again once the new body is restored'),
      expect: 'pass' },
    { name: 'bite (k2): a bare-substring marker still answers 2 over the comment-only body',
      inject: COMMENT_ONLY_BODY + BARE_SUBSTRING_MARKER, // inject, not setup: the payload CREATE OR REPLACEs both functions and would erase it
      check: asService +
        // the sabotage must STILL be installed here (the payload runs before inject): the comment-only body and the bare-substring marker
        assert(`strpos(${BODY_SRC}, '''writer_guard_missing''::text') = 0 AND strpos(${BODY_SRC}, 'writer_guard_missing') > 0 AND strpos(${MARKER_SRC}, '::text') = 0`, 'bite: the comment-only body and the bare-substring marker must be what is installed - the payload re-created the real functions over the sabotage') +
        assert(`public.detachment_auto_close_body_version() = 2`, 'bite: the bare-substring marker must answer 2 over the comment-only body - the (k2) arm proves nothing if this fails'),
      expect: 'pass' },
    { name: 'bite (k): a constant-2 marker still answers 2 over the re-installed old body',
      inject: OLD_BODY + CONSTANT_MARKER, // inject, not setup: the payload CREATE OR REPLACEs both functions and would erase it
      check: asService +
        // the sabotage must STILL be installed here: the old body (no gate at all) and the constant marker (does not read pg_proc)
        assert(`strpos(${BODY_SRC}, 'writer_guard_missing') = 0 AND strpos(${MARKER_SRC}, 'pg_proc') = 0`, 'bite: the old body and the constant marker must be what is installed - the payload re-created the real functions over the sabotage') +
        assert(`public.detachment_auto_close_body_version() = 2`, 'bite: the constant marker must answer 2 over the old body - the (k) arm proves nothing if this fails'),
      expect: 'pass' },
  ],
}
