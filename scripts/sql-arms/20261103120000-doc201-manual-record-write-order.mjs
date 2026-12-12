// scripts/sql-arms/20261103120000-doc201-manual-record-write-order.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 201 history ordering (migration 20261103120000_doc201_manual_record_write.sql): the CROSS-SESSION proofs for
// public.doc201_manual_record_write. The functional proof (every op, CAS hit/miss, events, grants, allowlist, a swallowed event
// failure) is the pgTAP file supabase/tests/doc201_manual_record_write.test.sql; this spec holds what one session cannot show: a hand
// edit that WAITS on another transaction's lock must still be stamped after it. A holder session (dblink 'holder') opens a transaction
// and writes through the function; the arm session (dblink 'arm', started ASYNC) calls the function and is seen blocked on the
// holder (pg_blocking_pids); only then does the holder commit. Nothing is timed by sleeping: every wait is "until blocked" or
// "until finished", bounded, and a race that did not happen fails the arm ("race did not happen").
//
// STAMP PLACEMENT. Arms a, b and c2 first seed an event for the key whose created_at T is a day AHEAD of the clock (a clock that
// stepped back). The holder's write (uncommitted while the arm waits) is stamped T + 1 microsecond; after it commits the arm's event
// must be exactly T + 2 microseconds. A high-water read taken BEFORE the mutation/lock wait sees only T and would reuse T + 1.
//   a   holder updates X -> Y, arm deletes (waits on the row lock): arm's event is Y -> null at T + 2.
//   b   holder deletes, arm re-creates the same employee+type (waits on the unique index): arm's event is null -> Z at T + 2.
//       CONTROL: the same schedule against a variant with the high-water read moved BEFORE the mutation yields T + 1 (proves arm b bites).
//   c   holder moves the record A -> B; (1) arm inserts into B: waits, then 23505 with no record change and no event; (2) after the
//       commit an insert into the vacated A is stamped T + 2 (after the holder's A -> null event at T + 1).
//   d   holder changes the expiry; the arm's update (stale prev) waits, then its compare-and-swap misses: row null, no event; a retry
//       with the fresh prev lands.
//   e   holder holds the row; the arm gets 55P03 after the function's lock_timeout and writes nothing. The fixture's copy of the
//       function has lock_timeout = 2s (text substitution) and the arm's connection has a LARGER statement_timeout (20 s), so exactly
//       one timer can fire.
// Timing-dependent in principle (wall-clock window in arm e), so never frozen: see scripts/lib/sql-arms-frozen.mjs.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261103120000_doc201_manual_record_write.sql'
// The harness's payloadFrom semantics (first line containing `from` .. first later line containing `to`), read here so the controls
// below can mutate the text. Throws if an anchor moves.
const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found: ${from}`)
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found: ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
const payload = slice(MIG, '-- BEGIN doc201-manual-record-write', '-- END doc201-manual-record-write')

// Each mutation throws if its target is absent, so a control can never silently become a no-op after the migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, () => to)
}
// arm e: a 2 s lock_timeout so the arm finishes quickly (the shipped value is 10 s)
const lockTimeout2s = mutate(payload, /SET lock_timeout = '10s'/, "SET lock_timeout = '2s'", 'SET lock_timeout')
// control for arms a/b: the per-key high-water is read BEFORE the mutation (insert's key is known from the payload) instead of after it
const readBeforeMutation = mutate(
  mutate(
    mutate(payload, /v_events\s+int\s+:= 0;\n/, 'v_events  int    := 0;\n  v_pre     timestamptz;\n', 'v_events declaration'),
    /  -- 1\. The mutation\./,
    `  IF v_op = 'insert' THEN
    SELECT max(x.created_at) INTO v_pre FROM public.employee_document_events x
     WHERE x.employee_id = (p->>'employee_id')::uuid AND x.document_type_id = (v_row->>'document_type_id')::uuid;
  ELSE
    SELECT max(x.created_at) INTO v_pre FROM public.employee_document_events x
      JOIN public.employee_document_records r ON r.employee_id = x.employee_id AND r.document_type_id = x.document_type_id
     WHERE r.id = (p->>'id')::uuid;
  END IF;
  -- 1. The mutation.`,
    'mutation marker comment'),
  /SELECT greatest\(clock_timestamp\(\), max\(x\.created_at\) \+ interval '1 microsecond'\)\s+INTO v_stamp\s+FROM public\.employee_document_events x\s+WHERE x\.employee_id = \(v_ev->>'emp'\)::uuid\s+AND x\.document_type_id = \(v_ev->>'typ'\)::uuid;/,
  "v_stamp := greatest(clock_timestamp(), v_pre + interval '1 microsecond');",
  'high-water read')

const id = (n) => `d0c20500-0000-4000-8000-${String(n).padStart(12, '0')}`
const TA = id(9001), TB = id(9002)
const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=20000'`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA fx;
-- Minimal tables with the REAL constraints (unique key; the events CHECKs and batch unique index from 20261031120000). The audit trigger
-- and the foreign keys are left out: nothing here depends on them.
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL, document_type_id uuid NOT NULL,
  document_number text, issue_date date, expiry_date date,
  file_path text, file_name text, file_size int, mime_type text, remarks text,
  reminded_thresholds int[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid, submission_id uuid,
  employee_id uuid NOT NULL, document_type_id uuid NOT NULL,
  kind text NOT NULL,
  old_expiry date, new_expiry date, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_document_events_kind_check CHECK (kind IN ('renewed', 'newly_expired', 'new_record', 'manual_edit')),
  CONSTRAINT chk_ede_source CHECK ((kind = 'manual_edit' AND batch_id IS NULL AND submission_id IS NULL)
                                OR (kind <> 'manual_edit' AND (batch_id IS NOT NULL OR submission_id IS NOT NULL))));
CREATE UNIQUE INDEX uq_ede_batch_employee_type ON public.employee_document_events (batch_id, employee_id, document_type_id) WHERE batch_id IS NOT NULL;
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKE must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.eid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20500-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.rid(emp int, typ uuid) RETURNS uuid LANGUAGE sql AS
  $f$ SELECT id FROM public.employee_document_records WHERE employee_id = fx.eid(emp) AND document_type_id = typ $f$;
CREATE FUNCTION fx.ids() RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$ SELECT jsonb_build_array('${TA}'::uuid, '${TB}'::uuid) $f$;
CREATE FUNCTION fx.p_ins(emp int, typ uuid, expiry date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'insert', 'doc201_type_ids', fx.ids(), 'employee_id', fx.eid(emp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', null, 'created_by', null)) $f$;
CREATE FUNCTION fx.p_upd(emp int, prev_typ uuid, prev_exp date, typ uuid, expiry date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'update', 'doc201_type_ids', fx.ids(), 'id', fx.rid(emp, prev_typ), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', fx.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', null)) $f$;
CREATE FUNCTION fx.p_del(rid uuid) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'delete', 'doc201_type_ids', fx.ids(), 'id', rid) $f$;
CREATE FUNCTION fx.call_sql(p jsonb) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_manual_record_write(%L::jsonb)::text', p) $f$;

-- Seed one existing record (emp, typ, expiry) and, when seed_future, an unrelated import event for the key dated a day AHEAD of the clock.
CREATE FUNCTION fx.seed(emp int, typ uuid, expiry date, seed_future boolean) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date) VALUES (fx.eid(emp), typ, expiry);
  IF seed_future THEN
    INSERT INTO public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
    VALUES (gen_random_uuid(), fx.eid(emp), typ, 'renewed', NULL, expiry, date_trunc('second', now()) + interval '1 day 0.123456 seconds');
  END IF;
END $f$;

-- Holder: a call inside its open transaction.
CREATE FUNCTION fx.hold(p jsonb) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM * FROM dblink('holder', fx.call_sql(p)) AS t(r text); END $f$;
-- Arm: send a call asynchronously.
CREATE FUNCTION fx.send(step text, p jsonb) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query('arm', fx.call_sql(p)) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', step; END IF;
  INSERT INTO fx.sent VALUES (step, clock_timestamp());
END $f$;
-- Wait until the arm's backend is blocked behind another session (bounded). A call that never blocks means the race did not happen.
CREATE FUNCTION fx.wait_blocked() RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'dmrw_arm' AND cardinality(pg_blocking_pids(a.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: the arm never blocked on the holder';
END $f$;
-- Wait for the arm's call to finish (bounded) and record its outcome: 'ok' + result text, or SQLSTATE + message.
CREATE FUNCTION fx.finish(p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy('arm') = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy('arm') <> 0 THEN RAISE EXCEPTION 'race setup: the arm call never finished'; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result('arm') AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result('arm') AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;
-- A synchronous call on the arm connection (after the holder is done).
CREATE FUNCTION fx.arm_call(step text, p jsonb) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM fx.send(step, p); PERFORM fx.finish(step); END $f$;

-- The manual events of a key, oldest first: 'old>new@offset' where offset = microseconds after the seeded future event (T).
CREATE FUNCTION fx.history(emp int, typ uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(coalesce(e.old_expiry::text, '-') || '>' || coalesce(e.new_expiry::text, '-') || '@' ||
           round(extract(epoch FROM e.created_at - (SELECT s.created_at FROM public.employee_document_events s
                                                     WHERE s.employee_id = e.employee_id AND s.document_type_id = e.document_type_id AND s.kind = 'renewed')) * 1000000)::text,
           ' ' ORDER BY e.created_at, e.id), '')
    FROM public.employee_document_events e WHERE e.employee_id = fx.eid(emp) AND e.document_type_id = typ AND e.kind = 'manual_edit' $f$;
CREATE FUNCTION fx.plain_history(emp int, typ uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(coalesce(e.old_expiry::text, '-') || '>' || coalesce(e.new_expiry::text, '-'), ' ' ORDER BY e.created_at, e.id), '')
    FROM public.employee_document_events e WHERE e.employee_id = fx.eid(emp) AND e.document_type_id = typ AND e.kind = 'manual_edit' $f$;
`

const connect = `SELECT dblink_connect('holder', ${CONN('dmrw_holder')});
SELECT dblink_connect('arm', ${CONN('dmrw_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
// History text equality with the expected value in the failure message (the offsets are in the text).
const assertHistory = (emp, typ, expected, tag = 'stamp placement') => `
DO $t$ DECLARE got text := fx.history(${emp}, '${typ}'); BEGIN
  IF got IS DISTINCT FROM '${expected}' THEN RAISE EXCEPTION '${tag}: expected [${expected}] got [%]', got; END IF;
END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const records = (emp) => `(SELECT count(*) FROM public.employee_document_records WHERE employee_id = fx.eid(${emp}))`

// ---- arm b schedule (shared with its control): the holder deletes, the arm re-creates the same employee+type ----
const scenarioB = (finalAssert) => `
${connect}
SELECT fx.seed(2, '${TA}', '2026-01-01', true);
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold(fx.p_del(fx.rid(2, '${TA}')));
SELECT fx.send('b', fx.p_ins(2, '${TA}', '2026-03-03'));
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('b');
${assert(`${out('b')} = 'ok' AND (${detail('b')}::jsonb->>'events')::int = 1`, 'b: the waiting re-create must succeed after the holder commits and write 1 event')}
${assert(`${records(2)} = 1 AND fx.rid(2, '${TA}') IS NOT NULL`, 'b: the re-created record must exist')}
${finalAssert}`

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the migration payload loads, a plain insert writes the record and its event',
      check: `
${assert(`(public.doc201_manual_record_write(fx.p_ins(9, '${TA}', '2026-05-05'))->>'events')::int = 1`, 'smoke: the insert must write one event')}
${assert(`fx.plain_history(9, '${TA}') = '->2026-05-05'`, 'smoke: the event must be null -> 2026-05-05')}
${assert(`NOT has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')`, 'smoke: grants')}`,
      expect: 'pass' },

    // ---- a: update holds the row, delete waits ----
    { name: 'a. RACE: a delete waiting on another session\'s update is stamped after it (Y -> null at T+2us, after X -> Y at T+1us)',
      check: `
${connect}
SELECT fx.seed(1, '${TA}', '2026-01-01', true);
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold(fx.p_upd(1, '${TA}', '2026-01-01', '${TA}', '2026-02-02'));
SELECT fx.send('a', fx.p_del(fx.rid(1, '${TA}')));
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('a');
${assert(`${out('a')} = 'ok' AND (${detail('a')}::jsonb->>'events')::int = 1`, 'a: the waiting delete must succeed and write 1 event')}
${assert(`${detail('a')}::jsonb->'row'->>'expiry_date' = '2026-02-02'`, 'a: the delete must remove the holder version (Y)')}
${assert(`${records(1)} = 0`, 'a: the record must be gone')}
${assertHistory(1, TA, '2026-01-01>2026-02-02@1 2026-02-02>-@2')}`,
      expect: 'pass' },

    // ---- b: delete holds, re-create waits ----
    { name: 'b. RACE: a re-create waiting on another session\'s delete is stamped after it (null -> Z at T+2us, after X -> null at T+1us)',
      check: scenarioB(assertHistory(2, TA, '2026-01-01>-@1 ->2026-03-03@2')),
      expect: 'pass' },
    { name: 'b. RACE CONTROL: with the high-water read moved BEFORE the mutation the re-create reuses the holder stamp (T+1us)',
      payload: readBeforeMutation,
      check: scenarioB(`
DO $t$ DECLARE n int; got text := fx.history(2, '${TA}'); BEGIN
  -- the holder and the arm both land on T + 1us (a tie, so their order in the text is arbitrary: count them instead)
  SELECT count(*) INTO n FROM public.employee_document_events e
   WHERE e.employee_id = fx.eid(2) AND e.document_type_id = '${TA}' AND e.kind = 'manual_edit'
     AND e.created_at = (SELECT s.created_at FROM public.employee_document_events s
                          WHERE s.employee_id = e.employee_id AND s.document_type_id = e.document_type_id AND s.kind = 'renewed') + interval '1 microsecond';
  IF n = 2 THEN RAISE EXCEPTION 'stamp placement: the pre-mutation read produced T+1us (a tie), as the control predicts';
  ELSE RAISE EXCEPTION 'control did not bite: got [%]', got; END IF;
END $t$;`),
      expectError: 'the pre-mutation read produced T+1us' },

    // ---- c: type move A -> B ----
    { name: 'c. RACE: an insert into the key another session is moving a record to waits, then fails 23505 and writes nothing; the vacated key is stamped after A -> null',
      check: `
${connect}
SELECT fx.seed(3, '${TA}', '2026-01-01', true);
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold(fx.p_upd(3, '${TA}', '2026-01-01', '${TB}', '2026-05-05'));
SELECT fx.send('c1', fx.p_ins(3, '${TB}', '2026-09-09'));
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('c1');
${assert(`${out('c1')} = '23505'`, 'c1: the insert into the moved-to key must fail 23505 after the holder commits')}
${assert(`${records(3)} = 1 AND (SELECT document_type_id FROM public.employee_document_records WHERE employee_id = fx.eid(3)) = '${TB}' AND fx.rid(3, '${TB}') IS NOT NULL`, 'c1: only the holder record (now on B) may exist')}
${assert(`(SELECT expiry_date FROM public.employee_document_records WHERE employee_id = fx.eid(3)) = '2026-05-05'`, 'c1: the record must hold the holder date, not the failed insert')}
${assert(`fx.plain_history(3, '${TB}') = '->2026-05-05'`, 'c1: B must hold only the holder event (the failed insert wrote none)')}
${assertHistory(3, TA, '2026-01-01>-@1')}
SELECT fx.arm_call('c2', fx.p_ins(3, '${TA}', '2026-07-07'));
${assert(`${out('c2')} = 'ok' AND (${detail('c2')}::jsonb->>'events')::int = 1`, 'c2: the insert into the vacated key must succeed and write 1 event')}
${assertHistory(3, TA, '2026-01-01>-@1 ->2026-07-07@2')}`,
      expect: 'pass' },

    // ---- d: stale compare-and-swap ----
    { name: 'd. RACE: an update (stale prev) waiting on another session\'s expiry change misses its compare-and-swap: row null, no event; a retry with the fresh prev lands',
      check: `
${connect}
SELECT fx.seed(4, '${TA}', '2026-01-01', false);
CREATE TEMP TABLE stale AS SELECT fx.p_upd(4, '${TA}', '2026-01-01', '${TA}', '2026-12-12') AS p;     -- built from the OLD state, before the holder commits
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold(fx.p_upd(4, '${TA}', '2026-01-01', '${TA}', '2026-02-02'));
SELECT fx.send('d1', (SELECT p FROM stale));
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('d1');
${assert(`${out('d1')} = 'ok' AND ${detail('d1')}::jsonb = '{"row": null, "events": 0}'::jsonb`, 'd1: the stale update must return row null, 0 events')}
${assert(`(SELECT expiry_date FROM public.employee_document_records WHERE employee_id = fx.eid(4)) = '2026-02-02'`, 'd1: the record must keep the holder date')}
${assert(`fx.plain_history(4, '${TA}') = '2026-01-01>2026-02-02'`, 'd1: only the holder event may exist (the missed update wrote none)')}
SELECT fx.arm_call('d2', fx.p_upd(4, '${TA}', '2026-02-02', '${TA}', '2026-12-12'));
${assert(`${out('d2')} = 'ok' AND (${detail('d2')}::jsonb->>'events')::int = 1`, 'd2: the retry with the fresh prev must land with 1 event')}
${assert(`fx.plain_history(4, '${TA}') = '2026-01-01>2026-02-02 2026-02-02>2026-12-12'`, 'd2: history is X>Y then Y>Z')}`,
      expect: 'pass' },

    // ---- e: lock_timeout ----
    { name: 'e. RACE: behind a held row the call gives up with 55P03 after its lock_timeout (fixture copy: 2 s; the connection\'s statement_timeout is 20 s) and writes nothing',
      payload: lockTimeout2s,
      check: `
${connect}
SELECT fx.seed(5, '${TA}', '2026-01-01', false);
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', $h$UPDATE public.employee_document_records SET remarks = 'held' WHERE employee_id = fx.eid(5)$h$);
SELECT fx.send('e', fx.p_upd(5, '${TA}', '2026-01-01', '${TA}', '2026-02-02'));
SELECT fx.wait_blocked();
SELECT fx.finish('e');
SELECT dblink_exec('holder', 'ROLLBACK');
${assert(`${out('e')} = '55P03'`, 'e: the call must fail with a lock timeout (55P03), not a statement timeout or success')}
DO $t$ DECLARE ms numeric := (SELECT ms FROM fx.out WHERE step = 'e'); BEGIN
  IF ms < 1500 THEN RAISE EXCEPTION 'e: gave up after only % ms (the lock was never contended)', ms; END IF;
  IF ms > 8000 THEN RAISE EXCEPTION 'e: waited % ms (lock_timeout not applied)', ms; END IF;
END $t$;
${assert(`(SELECT expiry_date = '2026-01-01' AND remarks IS NULL AND document_number IS NULL FROM public.employee_document_records WHERE employee_id = fx.eid(5))`, 'e: the record must be unchanged after the timeout')}
${assert(`fx.plain_history(5, '${TA}') = ''`, 'e: no event may exist')}`,
      expect: 'pass' },
  ],
}
