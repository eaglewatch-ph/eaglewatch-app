// scripts/sql-arms/20261212100000-guard-slot-atomic-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// set_guard_slot / move_guard_slot (20261212100000, issue #2147): the CROSS-SESSION proofs. The functional proof (every status, the
// history rows, RLS for admin / SA / linked / head / inactive / plain / anon, the ROW_COUNT refusal, atomicity) is
// supabase/tests/guard_slot_atomic_writes.test.sql; this spec holds what one session cannot show: the per-slot advisory lock. It loads
// the REAL functions: since PR B the live definitions are sections 5a/5b of 20261219100400_guard_phone_gated_reads.sql (set_guard_slot with
// p_keep_phone, move_guard_slot reading phones through guard_slot_locked_phones), cut out of that file by their section markers; the original
// 20261212100000 text is superseded. The world is a minimal stand-in (no RLS: the sessions are the superuser; is_active_user() is a stub
// returning true; guard_slot_locked_phones() is an UNGATED stub, since the gate is proved by guard_phone_lock.test.sql, not by a race).
//
// HARNESS: the dblink holder / arm pattern of 20261125100000-mcdo-link-race.mjs. Nothing is timed by sleeping: every wait is "until
// blocked" or "until finished", bounded, and a race that did not happen fails the arm ("race did not happen").
// World (detachment DET): slot 10 = X (Xavier, E_X), slot 11 = Y (Yves, E_Y), slot 12 empty.
//
//   a   TWO OVERLAPPING MOVES of the same pair (X 10 -> 11 displacing Y, both expecting what they saw). holder: the first move,
//       uncommitted; arm: the same move, seen blocked on the slot lock; commit -> the arm re-reads the committed swap and answers 'stale':
//       never a phantom second move. Ends swapped once, two swap history rows.
//       CONTROL: the two move locks removed. The arm's plain read ran before the commit, its FOR UPDATE then finds the rows gone, and it
//       fails with a bogus 42501 (a refusal on a slot the caller may write) instead of answering 'stale'.
//   b1  set_guard_slot (a plain save, as the editor's forward save) into the DESTINATION of a running move. holder: move X 10 -> 12
//       (empty), uncommitted; arm: set_guard_slot(12), blocked; commit -> the arm sees X in slot 12 and REASSIGNS it: saved, and the
//       history chain is right (the move's swap row, then reassign old = Xavier -> new).
//       CONTROL: the set lock removed: the arm saw slot 12 empty, its INSERT meets the move's row and dies with a raw 23505.
//   b2  the same race with p_check_current expecting an EMPTY slot 12 (what the caller saw before the move): 'stale', slot 12 stays X.
//   c   A PLAIN INSERT by any writer outside the protocol (no app caller is left) into an empty slot between our read and write. holder: INSERT into slot 12,
//       uncommitted; arm: set_guard_slot(12) finds it empty (the insert is invisible), blocks on the unique key; commit -> 23505, the
//       whole call rolled back: the holder's guard stays, NO history row, nothing mis-recorded as an 'assign'.
//       CONTROL: the INSERT made ON CONFLICT DO UPDATE: the arm silently overwrites the holder's guard and records an 'assign'.
//   e   KEEP-PHONE SAVE vs a running phone change (PR B). holder: set_guard_slot writes a NEW phone, uncommitted; arm: a keep_phone save (p_keep_phone
//       = true, no phone argument), blocked on the slot lock; commit -> the arm reads the phone AFTER the lock: the stored phone is still the holder's
//       and the arm's history row carries it as old AND new (the phone is never carried from before the wait).
//       CONTROL: the keep path takes its phone from the caller's expectation instead of the locked read: the history row records NULL.
//   d   OPPOSITE MOVES on the same pair (a: 10 -> 11, b: 11 -> 10): locks are taken in ascending slot order, so they queue; neither is a
//       deadlock victim, a runs first and b (which saw the old layout) answers 'stale'.
//       CONTROL: the locks taken in from/to order: b holds 11 wanting 10, a holds 10 wanting 11: 40P01.
import fs from 'node:fs'

const F1 = fs.readFileSync('supabase/migrations/20261219100400_guard_phone_gated_reads.sql', 'utf8')
const SEC_START = F1.indexOf('-- ── 5a. set_guard_slot')
const SEC_END = F1.indexOf('-- ── 6. link_temp_out_guard')
if (SEC_START < 0 || SEC_END < SEC_START) throw new Error('could not cut sections 5a/5b out of the F1 migration (markers moved?)')
const MIG = F1.slice(SEC_START, SEC_END)

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const MOVE_LOCKS = /  PERFORM pg_advisory_xact_lock\(hashtext\('guard_slot:' \|\| p_detachment_id::text\), LEAST\(p_from, p_to\)\);\n  PERFORM pg_advisory_xact_lock\(hashtext\('guard_slot:' \|\| p_detachment_id::text\), GREATEST\(p_from, p_to\)\);\n/
const SET_LOCK = /  PERFORM pg_advisory_xact_lock\(hashtext\('guard_slot:' \|\| p_detachment_id::text\), p_slot\);\n/
// control a: no move locks
const MIG_NO_MOVE_LOCK = mutate(MIG, MOVE_LOCKS, '', 'the move locks')
// control b1: no set lock
const MIG_NO_SET_LOCK = mutate(MIG, SET_LOCK, '', 'the set lock')
// control c: ON CONFLICT DO UPDATE on the save's INSERT
const MIG_ON_CONFLICT = mutate(MIG,
  /    VALUES \(p_detachment_id, p_slot, v_name, v_new_phone, p_employee_id, now\(\)\);\n/,
  `    VALUES (p_detachment_id, p_slot, v_name, v_new_phone, p_employee_id, now())
    ON CONFLICT (detachment_id, slot_number) DO UPDATE
      SET guard_name = EXCLUDED.guard_name, guard_phone = EXCLUDED.guard_phone, employee_id = EXCLUDED.employee_id, updated_at = now();\n`,
  'ON CONFLICT DO UPDATE')
// control e: keep_phone takes the phone from the caller's expectation, not from the locked read
const MIG_KEEP_STALE = mutate(MIG, /v_new_phone := CASE WHEN p_keep_phone THEN v_cur_phone ELSE v_phone END;/,
  'v_new_phone := CASE WHEN p_keep_phone THEN p_cur_phone ELSE v_phone END;', 'keep_phone from the caller')
// control d: locks in from/to order (not ascending)
const MIG_UNORDERED_LOCKS = mutate(MIG, MOVE_LOCKS,
  `  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), p_from);
  PERFORM pg_advisory_xact_lock(hashtext('guard_slot:' || p_detachment_id::text), p_to);\n`,
  'unordered move locks')

const DET = 'd9d9d9d9-0000-4000-8000-0000000000a1'
const E_X = 'e9e9e9e9-0000-4000-8000-000000000001'
const E_Y = 'e9e9e9e9-0000-4000-8000-000000000002'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=gs_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE TABLE public.branch_guard_slots (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, detachment_id uuid NOT NULL, slot_number integer NOT NULL,
  guard_name text, guard_phone text, employee_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz DEFAULT now(),
  CONSTRAINT branch_guard_slots_detachment_id_slot_number_key UNIQUE (detachment_id, slot_number));
CREATE TABLE public.guard_slot_history (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, detachment_id uuid NOT NULL, slot_number integer NOT NULL, action text NOT NULL,
  old_employee_id uuid, old_guard_name text, old_guard_phone text, new_employee_id uuid, new_guard_name text, new_guard_phone text,
  changed_by uuid, changed_at timestamptz NOT NULL DEFAULT now(), notes text);
-- stand-ins for the two helpers the functions call (the sessions are the superuser: no RLS here, see the header)
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
-- UNGATED stand-in for the gated reader the functions call after their row lock (the gate itself is proved by guard_phone_lock.test.sql)
CREATE FUNCTION public.guard_slot_locked_phones(p_det uuid, p_slots int[]) RETURNS TABLE (slot_number int, guard_phone text)
  LANGUAGE sql STABLE AS $f$ SELECT s.slot_number, s.guard_phone FROM public.branch_guard_slots s WHERE s.detachment_id = p_det AND s.slot_number = ANY (p_slots) $f$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until p_waiter's backend is blocked behind p_holder's (bounded).
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'gs_' || p_waiter AND h.application_name = 'gs_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- readers (the committed state)
CREATE FUNCTION fx.slot(p_n int) RETURNS text LANGUAGE sql AS $f$ SELECT guard_name FROM public.branch_guard_slots WHERE detachment_id = '${DET}' AND slot_number = p_n $f$;
CREATE FUNCTION fx.rows() RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.branch_guard_slots WHERE detachment_id = '${DET}' $f$;
CREATE FUNCTION fx.hist(p_action text, p_slot int) RETURNS int LANGUAGE sql AS $f$
  SELECT count(*)::int FROM public.guard_slot_history WHERE detachment_id = '${DET}' AND action = p_action AND slot_number = p_slot $f$;
CREATE FUNCTION fx.hist_all() RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_slot_history WHERE detachment_id = '${DET}' $f$;
`

// the world every arm starts from: slot 10 = X, slot 11 = Y, slot 12 empty
const world = `
INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id) VALUES
  ('${DET}', 10, 'Xavier', '0911', '${E_X}'),
  ('${DET}', 11, 'Yves',   '0922', '${E_Y}');`

// the statements the sessions send (a SQL string literal each, passed to fx.send / fx.call)
const MV = (from, to, src, dst) =>
  `$q$SELECT public.move_guard_slot('${DET}', ${from}, ${to}, '${src.e}', '${src.n}', '${src.p}'${dst
    ? `, true, ${dst.e ? `'${dst.e}'` : 'NULL'}, ${dst.n ? `'${dst.n}'` : 'NULL'}, ${dst.p ? `'${dst.p}'` : 'NULL'}` : ''})::text$q$`
const X = { e: E_X, n: 'Xavier', p: '0911' }
const Y = { e: E_Y, n: 'Yves', p: '0922' }
const EMPTY = { e: null, n: null, p: null }
const SET_NEW = `$q$SELECT public.set_guard_slot('${DET}', 12, 'New', '0000', NULL)$q$`
const SET_NEW_EXPECT_EMPTY = `$q$SELECT public.set_guard_slot('${DET}', 12, 'New', '0000', NULL, true, NULL, NULL, NULL)$q$`

const SET_KEEP = `$q$SELECT public.set_guard_slot('${DET}', 10, 'Xavier2', NULL, '${E_X}', false, NULL, NULL, NULL, true)$q$`
const SET_NEWPHONE = `$q$SELECT public.set_guard_slot('${DET}', 10, 'Xavier', '0999', '${E_X}')$q$`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const mvStatus = (step) => `(${detail(step)}::jsonb ->> 'status')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

// holder: a statement in an open transaction; arm: its own statement, seen blocked, then the holder commits
const hold = (holderSql, armStep, armSql) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', ${holderSql});
SELECT fx.send('arm', '${armStep}', ${armSql});
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', '${armStep}');`
// c: the holder's statement is a plain INSERT by a writer outside the protocol (no app caller is left)
const holdInsert = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', format('INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone) VALUES (%L, 12, %L, %L)', '${DET}', 'Dq', '0123'));
SELECT fx.send('arm', 'c', ${SET_NEW});
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'c');`
// d: the holder takes the slot-10 lock; a (10 -> 11) queues first, then b (11 -> 10); the lock is released
const scheduleD = `
${open('holder', 'a', 'b')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', $q$SELECT pg_advisory_xact_lock(hashtext('guard_slot:${DET}'), 10)::text$q$);
SELECT fx.send('a', 'a_d', ${MV(10, 11, X, Y)});
SELECT fx.wait_blocked('a', 'holder');
SELECT fx.send('b', 'b_d', ${MV(11, 10, Y, X)});
SELECT fx.wait_blocked('b', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('a', 'a_d');
SELECT fx.finish('b', 'b_d');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the payload loads; both functions exist, INVOKER, anon cannot execute',
      setup: world,
      check: `
${assert(`to_regprocedure('public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)') IS NOT NULL AND to_regprocedure('public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)') IS NOT NULL`, 'smoke: both functions must exist')}
${assert(`NOT has_function_privilege('anon', 'public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)', 'EXECUTE') AND has_function_privilege('authenticated', 'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)', 'EXECUTE')`, 'smoke: anon must not, authenticated must be able to execute')}`,
      expect: 'pass' },

    // ---- a -----------------------------------------------------------------------------------------------------------------------------
    { name: 'a. TWO OVERLAPPING MOVES of the same pair: the second waits, re-reads and answers stale; ends swapped once',
      setup: world,
      check: `
${hold(MV(10, 11, X, Y), 'm_a', MV(10, 11, X, Y))}
${assert(`${out('m_a')} = 'ok' AND ${mvStatus('m_a')} = 'stale'`, 'overlapping moves: the second move must answer stale')}
${assert(`fx.slot(10) = 'Yves' AND fx.slot(11) = 'Xavier' AND fx.rows() = 2`, 'overlapping moves: the pair must be swapped exactly once')}
${assert(`fx.hist('swap', 10) = 1 AND fx.hist('swap', 11) = 1 AND fx.hist_all() = 2`, 'overlapping moves: exactly the first move wrote history')}`,
      expect: 'pass' },
    { name: 'a. CONTROL: no move locks: the second move fails with a bogus 42501 instead of stale',
      payload: MIG_NO_MOVE_LOCK,
      setup: world,
      check: `
${hold(MV(10, 11, X, Y), 'm_a', MV(10, 11, X, Y))}
${verdict(`${out('m_a')} = '42501'`, 'overlapping moves: the second move was refused 42501 (its read ran before the first commit)', `${out('m_a')} || ' ' || coalesce(${detail('m_a')}, 'null')`)}`,
      expectError: 'overlapping moves: the second move was refused 42501' },

    // ---- b -----------------------------------------------------------------------------------------------------------------------------
    { name: 'b1. SAVE INTO THE DESTINATION of a running move: the save waits, then reassigns the moved guard; history chain right',
      setup: world,
      check: `
${hold(MV(10, 12, X, EMPTY), 'set_b', SET_NEW)}
${assert(`${out('set_b')} = 'ok' AND ${detail('set_b')} = 'saved'`, 'save vs move: the save must succeed after the move')}
${assert(`fx.slot(12) = 'New' AND fx.slot(10) IS NULL AND fx.slot(11) = 'Yves' AND fx.rows() = 2`, 'save vs move: slot 12 holds the new guard, slot 10 is empty')}
${assert(`fx.hist('swap', 12) = 1 AND (SELECT count(*) FROM public.guard_slot_history WHERE slot_number = 12 AND action = 'reassign' AND old_guard_name = 'Xavier' AND new_guard_name = 'New') = 1`, 'save vs move: history = the swap into 12, then a reassign with old = Xavier')}`,
      expect: 'pass' },
    { name: 'b1. CONTROL: no set lock: the save meets the move\'s row and dies with a raw 23505',
      payload: MIG_NO_SET_LOCK,
      setup: world,
      check: `
${hold(MV(10, 12, X, EMPTY), 'set_b', SET_NEW)}
${verdict(`${out('set_b')} = '23505'`, 'save vs move: the save died with 23505', `${out('set_b')} || ' ' || coalesce(${detail('set_b')}, 'null')`)}`,
      expectError: 'save vs move: the save died with 23505' },
    { name: 'b2. SAVE EXPECTING AN EMPTY DESTINATION vs a running move into it: stale, slot 12 stays with the moved guard',
      setup: world,
      check: `
${hold(MV(10, 12, X, EMPTY), 'set_b2', SET_NEW_EXPECT_EMPTY)}
${assert(`${out('set_b2')} = 'ok' AND ${detail('set_b2')} = 'stale'`, 'save-expect vs move: the save must answer stale')}
${assert(`fx.slot(12) = 'Xavier' AND fx.hist_all() = 2`, 'save-expect vs move: slot 12 keeps the moved guard; only the move wrote history')}`,
      expect: 'pass' },

    // ---- c -----------------------------------------------------------------------------------------------------------------------------
    { name: 'c. PLAIN INSERT by a writer outside the protocol into an empty slot: our save dies with 23505 and changes nothing',
      setup: world,
      check: `
${holdInsert}
${assert(`${out('c')} = '23505'`, 'plain insert race: the save must fail with 23505')}
${assert(`fx.slot(12) = 'Dq' AND fx.rows() = 3 AND fx.hist_all() = 0`, 'plain insert race: the inserted guard stays, no history row was written')}`,
      expect: 'pass' },
    { name: 'c. CONTROL: ON CONFLICT DO UPDATE overwrites the inserted guard and records an assign',
      payload: MIG_ON_CONFLICT,
      setup: world,
      check: `
${holdInsert}
${verdict(`${out('c')} = 'ok' AND fx.slot(12) = 'New' AND fx.hist('assign', 12) = 1`, 'plain insert race: the save overwrote the other writer and recorded an assign', `${out('c')} || ' ' || coalesce(fx.slot(12), 'null')`)}`,
      expectError: 'plain insert race: the save overwrote the other writer' },

    // ---- e -----------------------------------------------------------------------------------------------------------------------------
    { name: 'e. KEEP-PHONE SAVE vs a running phone change: the phone is read after the lock; history carries it as old and new',
      setup: world,
      check: `
${hold(SET_NEWPHONE, 'keep_e', SET_KEEP)}
${assert(`${out('keep_e')} = 'ok' AND ${detail('keep_e')} = 'saved'`, 'keep vs phone change: the keep save must succeed after the phone change')}
${assert(`fx.slot(10) = 'Xavier2' AND (SELECT guard_phone FROM public.branch_guard_slots WHERE detachment_id = '${DET}' AND slot_number = 10) = '0999'`, 'keep vs phone change: the stored phone is still the holder phone')}
${assert(`(SELECT count(*) FROM public.guard_slot_history WHERE slot_number = 10 AND action = 'reassign' AND old_guard_phone = '0999' AND new_guard_phone = '0999') = 1`, 'keep vs phone change: the keep history row carries the committed phone as old and new')}`,
      expect: 'pass' },
    { name: 'e. CONTROL: keep_phone takes the phone from the caller: the history row records NULL',
      payload: MIG_KEEP_STALE,
      setup: world,
      check: `
${hold(SET_NEWPHONE, 'keep_e', SET_KEEP)}
${verdict(`(SELECT count(*) FROM public.guard_slot_history WHERE slot_number = 10 AND action = 'reassign' AND old_guard_phone = '0999' AND new_guard_phone IS NULL) = 1`, 'keep vs phone change: the keep history row recorded a NULL phone', `${out('keep_e')} || ' ' || coalesce(${detail('keep_e')}, 'null')`)}`,
      expectError: 'keep vs phone change: the keep history row recorded a NULL phone' },

    // ---- d -----------------------------------------------------------------------------------------------------------------------------
    { name: 'd. OPPOSITE MOVES on the same pair: both finish, no deadlock; the first wins, the second answers stale',
      setup: world,
      check: `
${scheduleD}
${assert(`${out('a_d')} = 'ok' AND ${mvStatus('a_d')} = 'moved' AND ${out('b_d')} = 'ok' AND ${mvStatus('b_d')} = 'stale'`, 'opposite moves: a must move, b (saw the old layout) must answer stale, no error')}
${assert(`fx.slot(10) = 'Yves' AND fx.slot(11) = 'Xavier' AND fx.rows() = 2 AND fx.hist_all() = 2`, 'opposite moves: swapped once')}`,
      expect: 'pass' },
    { name: 'd. CONTROL: locks taken in from/to order deadlock (40P01)',
      payload: MIG_UNORDERED_LOCKS,
      setup: world,
      check: `
${scheduleD}
${verdict(`${out('a_d')} = '40P01' OR ${out('b_d')} = '40P01'`, 'opposite moves: one of the two moves was killed as a deadlock victim', `${out('a_d')} || ' ' || ${out('b_d')}`)}`,
      expectError: 'opposite moves: one of the two moves was killed as a deadlock victim' },
  ],
}
