// scripts/sql-arms/20270105100000-doc201-import-confirm-lock-order.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 201 licence writers, lock order (migration 20270105100000_doc201_import_confirm_lock_order.sql, issues #2559 / #2560): the
// CROSS-SESSION proofs. Canonical writer order: record (id order) -> employee -> submission -> hard-copy advisory. The functional proof
// (settings, ACL, confirm-only behaviour) is supabase/tests/doc201_apply_import_writes.test.sql; this spec holds what one session
// cannot show: the ORDER of two overlapping transactions.
//
// THE REAL CODE. Every function under test is sliced out of its migration, never re-typed: doc201_apply_import_writes (the OLD body from
// 20261115100000 is the fixture, the payload is the new migration file), doc201_close_submission_already_current and the carry functions
// (20261109150100), doc201_manual_license_write (20261115100000). The ledger table is the real DDL of 20261109150000. The only models
// are the tables themselves (minimal columns, REAL foreign keys incl. the records' ON DELETE CASCADE and the marker's FK) and the raw
// statements of the m2 / m2b arms (hand-typed copies of the two statements INSIDE doc201_clear_renewal_marker, kept to show how the
// conditions behave under a race; the function itself runs in the r1 arms) and the HR employee DELETE.
//
// SCHEDULE (no sleeping): a HOLDER session opens a transaction and takes the FIRST lock of one writer (a raw row lock that is exactly that
// writer's first statement); the ARM session starts the other writer ASYNC and is seen blocked in pg_locks / pg_blocking_pids; only then the
// holder calls its REAL function (whose next lock is the one that closes or does not close the cycle). Outcomes are the SQLSTATE of each
// side: 40P01 (deadlock), 55P03 (lock timeout), 'timeout' (the harness gave up waiting: the arm was stuck), or ok. A race that did not
// happen fails the arm ("race did not happen").
//
//   m2   the conditional stub DELETE (the function's inner statement, hand-typed here) waits behind a proof save committed meanwhile: the filled record is KEPT (proof save, and a
//        remarks-only save).                                 CONTROL: the old id-only DELETE removes the proof.
//   m2b  the conditional marker clear (the function's inner statement, hand-typed here) waits behind a reopen that re-pointed the marker at a newer submission: the newer marker is left alone.
//                                                            CONTROL: the old id-only clear wipes it.
//   r1   (#2621 R1-B2) the reject cleanup after a REOPEN put the submission back to pending: doc201_clear_renewal_marker does nothing, also
//        when the reopen claim is still in flight (the cleanup waits on the submission row, then sees pending). CONTROL: the pre-fix
//        marker-id-only statements delete the reopened stub / clear its marker.
//   e1   confirmation-only import chunk vs doc201_close_submission_already_current on the same submission: no 40P01, one confirmation,
//        exactly one carry.                                  CONTROL: the 20261115100000 body deadlocks.
//   e3   mixed chunk (licenseWrites + confirm) vs doc201_manual_license_write WITH source_record: no 40P01.
//                                                            CONTROL: the 20261115100000 body deadlocks.
//   sk   a marker another transaction holds when step 5 clears is skipped, never waited on: the import completes, markersSkipped = 1.
//                                                            CONTROL: the old clear waits on the held row (the import never finishes).
//   e4a / e4b  HR delete (employee row, then the FK cascade onto the records) vs doc201_manual_license_write WITH source_record / vs the
//        import's licence write: the ACCEPTED EXCEPTION. One side gets a clean 40P01, nothing is half-written, the other completes.
//        (No control: the arm documents the outcome; both bodies behave the same.)
import fs from 'node:fs'

const MIG = 'supabase/migrations/20270105100000_doc201_import_confirm_lock_order.sql'
const OLD_MIG = 'supabase/migrations/20261115100000_doc201_license_changes_and_manual_proof.sql'
const WRITERS_MIG = 'supabase/migrations/20261109150100_doc201_copy_writers.sql'
const TABLES_MIG = 'supabase/migrations/20261109150000_doc201_copy_tables.sql'

const lines = (file) => fs.readFileSync(file, 'utf8').split('\n')
// first line containing `from` .. first later line containing `to` (inclusive)
const slice = (file, from, to) => {
  const ls = lines(file)
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i > a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, b + 1).join('\n')
}
// one whole function: its CREATE line .. the first closing `$$;` line after it
const fn = (file, name) => slice(file, `CREATE OR REPLACE FUNCTION public.${name}(`, '$$;')

const newMigration = fs.readFileSync(MIG, 'utf8')
const oldImport = fn(OLD_MIG, 'doc201_apply_import_writes')
const manualLicenseWrite = fn(OLD_MIG, 'doc201_manual_license_write')
// the table DDL ends at the first line that is exactly ");"
const tableDdl = (file, from) => {
  const ls = lines(file)
  const a = ls.findIndex((l) => l.includes(from))
  const b = ls.findIndex((l, i) => i > a && l === ');')
  if (a === -1 || b === -1) throw new Error(`tableDdl: anchors not found in ${file}: ${from}`)
  return ls.slice(a, b + 1).join('\n')
}
const receiptsDdl = tableDdl(TABLES_MIG, 'CREATE TABLE public.doc201_hard_copy_receipts (') +
  '\n' + slice(TABLES_MIG, 'CREATE INDEX doc201_hcr_emp_key_idx', "WHERE action = 'promised' AND carried_from_id IS NULL;")
const carryFns = ['doc201_hard_copy_lock', 'doc201_hard_copy_latest', 'doc201_is_pending_stub', 'doc201_hard_copy_current',
  'doc201_carry_rows', 'doc201_carry_on_close', 'doc201_close_submission_already_current'].map((n) => fn(WRITERS_MIG, n)).join('\n\n')
if (!oldImport.includes('FOR NO KEY UPDATE') || oldImport.includes('SKIP LOCKED')) throw new Error('old import slice does not look right')
if (!newMigration.includes('SKIP LOCKED') || !newMigration.includes('markersSkipped')) throw new Error('new migration does not look right')
if (!manualLicenseWrite.includes('source_record') || !carryFns.includes('doc201_carry_on_close') || !receiptsDdl.includes('doc201_hcr_promise_uniq')) {
  throw new Error('fixture slices do not look right')
}

const id = (n) => `d0c20702-0000-4000-8000-${String(n).padStart(12, '0')}`
const TL = id(9100) // security_license
const TA = id(9001) // a record-backed type
const TB = id(9002) // another record-backed type
const BATCH = id(9300)
const ACTOR = id(9400)
const CLAIMED = '2026-10-30 10:00:00+00'
const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=30000'`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA fx;
CREATE TABLE public.employees (id uuid PRIMARY KEY, license_expiry_date date, license_generation uuid);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text NOT NULL UNIQUE, label text NOT NULL, requires_expiry boolean NOT NULL DEFAULT true);
INSERT INTO public.document_types VALUES ('${TL}', 'security_license', 'Security License (LESC)'), ('${TA}', 'pgtap_a', 'A'), ('${TB}', 'pgtap_b', 'B');
CREATE TABLE public.profiles (id uuid PRIMARY KEY);
INSERT INTO public.profiles VALUES ('${ACTOR}');
CREATE TABLE public.doc201_import_batches (id uuid PRIMARY KEY, status text NOT NULL, commit_plan jsonb, commit_started_at timestamptz);
INSERT INTO public.doc201_import_batches VALUES ('${BATCH}', 'preview', '{}'::jsonb, '${CLAIMED}');
-- Minimal tables, REAL keys: the submission and the record reference the employee; the record's employee FK is ON DELETE CASCADE
-- (20260605211001, the HR delete's second lock) and its marker FK is ON DELETE SET NULL; the events CHECKs are 20261031120000's.
CREATE TABLE public.doc201_renewal_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id), document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  status text NOT NULL DEFAULT 'pending', proposed_expiry date,
  decided_by uuid, decided_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  hard_copy_promise_id uuid, hard_copy_promised_by date, hard_copy_promise_made_at timestamptz, hard_copy_promise_kind text,
  hard_copy_collected_on date, hard_copy_promiser_role text, hard_copy_promiser_employee_id uuid, hard_copy_promiser_user_id uuid,
  hard_copy_promise_recorded_by uuid);
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  document_number text, issue_date date, expiry_date date, file_path text, remarks text,
  reminded_thresholds int[] NOT NULL DEFAULT '{}',
  generation uuid,
  pending_renewal_id uuid REFERENCES public.doc201_renewal_submissions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid, updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid, submission_id uuid,
  employee_id uuid NOT NULL REFERENCES public.employees(id), document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  kind text NOT NULL, old_expiry date, new_expiry date, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_document_events_kind_check CHECK (kind IN ('renewed', 'newly_expired', 'new_record', 'manual_edit')),
  CONSTRAINT chk_ede_source CHECK ((kind = 'manual_edit' AND batch_id IS NULL AND submission_id IS NULL)
                                OR (kind <> 'manual_edit' AND (batch_id IS NOT NULL OR submission_id IS NOT NULL))));
-- the REAL hard-copy ledger DDL (20261109150000)
${receiptsDdl}

-- the REAL functions: carry + the approval's already_current closer (20261109150100), the hand licence writer and, as the PRE-migration
-- state, the import body of 20261115100000 (the payload replaces it)
${carryFns}

${manualLicenseWrite}

${oldImport}

CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);
CREATE TABLE fx.waits (step text PRIMARY KEY, locktype text NOT NULL, mode text NOT NULL);

CREATE FUNCTION fx.eid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20702-0000-4000-8000-' || lpad((n)::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.sid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20702-0000-4000-8000-' || lpad((5000 + n)::text, 12, '0'))::uuid $f$;
-- a record's id is a function of (employee, type), so the raw statements below can name it without a lookup
CREATE FUNCTION fx.rid(emp int, typ uuid) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $f$ SELECT ('d0c20702-0000-4000-8000-' || lpad((10000 + emp * 10 + CASE typ WHEN '${TL}' THEN 3 WHEN '${TA}' THEN 1 ELSE 2 END)::text, 12, '0'))::uuid $f$;
-- seed: an employee (licence + generation), optionally its record of a type (expiry + generation + marker) and a pending submission
CREATE FUNCTION fx.emp(n int, lic date) RETURNS void LANGUAGE sql AS
  $f$ INSERT INTO public.employees VALUES (fx.eid(n), lic, gen_random_uuid()) $f$;
CREATE FUNCTION fx.sub(n int, emp int, typ uuid, promise boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.doc201_renewal_submissions (id, employee_id, document_type_id, proposed_expiry) VALUES (fx.sid(n), fx.eid(emp), typ, '2028-01-01');
  IF promise THEN
    UPDATE public.doc201_renewal_submissions
       SET hard_copy_promise_id = gen_random_uuid(), hard_copy_promise_kind = 'will_submit', hard_copy_promised_by = current_date + 5,
           hard_copy_promise_made_at = now(), hard_copy_promiser_role = 'guard', hard_copy_promiser_employee_id = fx.eid(emp),
           hard_copy_promise_recorded_by = '${ACTOR}'
     WHERE id = fx.sid(n);
  END IF;
END $f$;
CREATE FUNCTION fx.rec(emp int, typ uuid, expiry date, marker int DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employee_document_records (id, employee_id, document_type_id, document_number, expiry_date, generation, pending_renewal_id)
  VALUES (fx.rid(emp, typ), fx.eid(emp), typ, 'OLD', expiry, gen_random_uuid(), CASE WHEN marker IS NULL THEN NULL ELSE fx.sid(marker) END) $f$;
-- the bare stub stampPendingMarker inserts: no expiry, file, number, issue date or remarks, marker set
CREATE FUNCTION fx.stub(emp int, typ uuid, marker int) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employee_document_records (id, employee_id, document_type_id, pending_renewal_id)
  VALUES (fx.rid(emp, typ), fx.eid(emp), typ, fx.sid(marker)) $f$;

-- the import chunk (confirm-only unless extra keys are given), as the app sends it
CREATE FUNCTION fx.imp_sql(extra jsonb) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_apply_import_writes(%L::jsonb)::text', jsonb_build_object(
    'batchId', '${BATCH}'::uuid, 'claimedAt', '${CLAIMED}'::timestamptz, 'userId', '${ACTOR}'::uuid, 'lescTypeId', '${TL}'::uuid) || extra) $f$;
-- plan write shapes the app sends (lib/doc201/commit-writes.ts): a licence write and a record update, each CAS on prevExpiry
CREATE FUNCTION fx.lic_write(emp int, prev date, expiry date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('licenseWrites', jsonb_build_array(jsonb_build_object('employeeId', fx.eid(emp), 'expiry', expiry, 'prevExpiry', prev,
    'event', jsonb_build_object('kind', 'renewed', 'oldExpiry', prev, 'newExpiry', expiry)))) $f$;
CREATE FUNCTION fx.rec_write(emp int, typ uuid, prev date, expiry date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('recordWrites', jsonb_build_array(jsonb_build_object('employeeId', fx.eid(emp), 'documentTypeId', typ, 'expiry', expiry,
    'op', 'update', 'remindedThresholds', '[]'::jsonb, 'prevExpiry', prev))) $f$;
CREATE FUNCTION fx.confirm(VARIADIC subs int[]) RETURNS jsonb LANGUAGE sql AS
  $f$ SELECT jsonb_build_object('confirmSubmissionIds', (SELECT jsonb_agg(fx.sid(s)) FROM unnest(subs) s)) $f$;
CREATE FUNCTION fx.close_sql(sub int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_close_submission_already_current(%L, %L, %L, %L)::text', fx.sid(sub), '${ACTOR}'::uuid, '2028-01-01'::date, '2028-01-01'::date) $f$;
CREATE FUNCTION fx.lw_sql(emp int, expiry date, prev date, rec_typ uuid DEFAULT NULL) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_manual_license_write(%L::jsonb)::text', jsonb_build_object(
    'employee_id', fx.eid(emp), 'expiry_date', expiry, 'prev_license', jsonb_build_object('expiry_date', prev))
    || CASE WHEN rec_typ IS NOT NULL THEN jsonb_build_object('source_record', jsonb_build_object('id', fx.rid(emp, rec_typ), 'expiry_date', expiry)) ELSE '{}'::jsonb END) $f$;

-- Holder: a query / command inside its open transaction.
CREATE FUNCTION fx.hold_q(conn text, sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM * FROM dblink(conn, sql) AS t(r text); END $f$;
-- Holder's REAL call: records 'ok' + result, or the SQLSTATE (40P01 deadlock, 55P03 lock timeout, ...) + message.
CREATE FUNCTION fx.hold_try(step text, conn text, sql text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE d text; t0 timestamptz := clock_timestamp();
BEGIN
  BEGIN
    SELECT r INTO d FROM dblink(conn, sql) AS t(r text);
    INSERT INTO fx.out VALUES (step, 'ok', d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO fx.out VALUES (step, SQLSTATE, SQLERRM, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
  END;
END $f$;
-- End the holder's transaction: COMMIT when its call succeeded, ROLLBACK when it was the victim.
CREATE FUNCTION fx.hold_end(step text, conn text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF (SELECT outcome FROM fx.out WHERE out.step = hold_end.step) = 'ok' THEN PERFORM dblink_exec(conn, 'COMMIT'); ELSE PERFORM dblink_exec(conn, 'ROLLBACK'); END IF;
END $f$;
-- Arm: send a statement asynchronously on a connection.
CREATE FUNCTION fx.send_sql(step text, conn text, sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(conn, sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', step; END IF;
  INSERT INTO fx.sent VALUES (step, clock_timestamp());
END $f$;
-- RACE-HAPPENED GUARD: the application's backend must be seen WAITING on a lock (pg_locks: an ungranted row; pg_blocking_pids: someone holds
-- it). What it waits on is recorded. A call that never blocks means the race did not happen: the arm fails.
CREATE FUNCTION fx.wait_blocked(step text, app text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; lt text; md text;
BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT l.locktype, l.mode INTO lt, md
      FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
     WHERE a.application_name = app AND cardinality(pg_blocking_pids(a.pid)) > 0 LIMIT 1;
    IF lt IS NOT NULL THEN INSERT INTO fx.waits VALUES (step, lt, md); RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on a lock (%)', step, app;
END $f$;
-- Wait (bounded) for an async statement to finish and record its outcome: 'ok' + result, the SQLSTATE of its error, or 'timeout' when it
-- was still running after max_s seconds (it is cancelled; the arm was stuck waiting).
CREATE FUNCTION fx.finish(p_step text, conn text, max_s numeric DEFAULT 20) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..(max_s * 20)::int LOOP
    EXIT WHEN dblink_is_busy(conn) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  IF dblink_is_busy(conn) <> 0 THEN
    INSERT INTO fx.out VALUES (p_step, 'timeout', 'still running after ' || max_s || 's', round(extract(epoch FROM clock_timestamp() - t0) * 1000));
    -- the stuck statement is cancelled and its connection dropped (the cancel is reported to the connection, not to this session)
    PERFORM dblink_cancel_query(conn);
    BEGIN PERFORM dblink_disconnect(conn); EXCEPTION WHEN OTHERS THEN NULL; END;
    RETURN;
  END IF;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(conn) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(conn) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- observation helpers
CREATE FUNCTION fx.marker(emp int, typ uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce((SELECT coalesce(pending_renewal_id::text, 'null') FROM public.employee_document_records WHERE employee_id = fx.eid(emp) AND document_type_id = typ), 'norow') $f$;
CREATE FUNCTION fx.status(sub int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.doc201_renewal_submissions WHERE id = fx.sid(sub) $f$;
CREATE FUNCTION fx.lic(emp int) RETURNS text LANGUAGE sql AS $f$ SELECT coalesce((SELECT coalesce(license_expiry_date::text, 'null') FROM public.employees WHERE id = fx.eid(emp)), 'norow') $f$;
CREATE FUNCTION fx.has_rec(emp int, typ uuid) RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.employee_document_records WHERE id = fx.rid(emp, typ)) $f$;
CREATE FUNCTION fx.carries() RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.doc201_hard_copy_receipts WHERE action = 'promised' AND for_generation IS NOT NULL $f$;
CREATE FUNCTION fx.events(emp int) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.employee_document_events WHERE employee_id = fx.eid(emp) $f$;
`

const connect = `SELECT dblink_connect('holder', ${CONN('cil_holder')});
SELECT dblink_connect('arm', ${CONN('cil_arm')});
SELECT dblink_connect('other', ${CONN('cil_other')});
SELECT dblink_connect('g', ${CONN('cil_g')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
// the one shape every cycle arm asserts: neither side was a deadlock victim (40P01), a lock-timeout victim (55P03) or stuck ('timeout')
const noCycle = (arm, hold) => `DO $t$ BEGIN
  IF NOT (${out(arm)} = 'ok' AND ${out(hold)} = 'ok') THEN
    RAISE EXCEPTION 'deadlock or stall: ${arm} outcome [%] (%), ${hold} outcome [%] (%): 40P01 = lock cycle, 55P03 = lock timeout, timeout = stuck',
      ${out(arm)}, ${detail(arm)}, ${out(hold)}, ${detail(hold)};
  END IF;
END $t$;`
// a CONTROL asserts what the OLD body does and says so: it raises 'control bites: ...' when the failure it predicts happened and
// 'control did not bite' otherwise, so a control that stops biting can never pass
const cycleBites = (step, name) => `DO $t$ BEGIN
  IF '40P01' IN (${out(step)}, ${out(step + '_h')}) THEN RAISE EXCEPTION 'control bites: ${name} deadlock detected (40P01), as the old body predicts';
  ELSE RAISE EXCEPTION 'control did not bite: ${name} outcomes [%] / [%]', ${out(step)}, ${out(step + '_h')}; END IF;
END $t$;`

const L0 = '2026-01-01', X = '2026-09-09', Y = '2027-01-01'
// raw statements for the holder / arm connections (the fx helpers are visible to them: same database)
const rowLock = (emp, typ, mode) => `SELECT 1::text FROM public.employee_document_records WHERE id = fx.rid(${emp}, '${typ}') ${mode}`
const q = (sql) => `$q$${sql}$q$`
const OLD_BODY = '-- control: the 20261115100000 import body stays in place'

// two-session schedule: the holder runs `holderSql` in an open transaction, the arm sends `armSql` async and is seen BLOCKED, the holder
// commits, the arm's outcome is recorded. (Both are literal SQL.)
const holdThenArm = (step, seed, holderSql, armSql, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', ${q(holderSql)});
SELECT fx.send_sql('${step}', 'arm', ${q(armSql)});
SELECT fx.wait_blocked('${step}', 'cil_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}', 'arm');
${tail}`

// cycle schedule: the holder takes ONE writer's first lock (literal SQL), the arm starts the other writer's REAL function (an SQL
// EXPRESSION yielding the statement text) and is seen blocked, then the holder calls ITS real function (expression): its next lock closes
// the cycle (old body) or does not (new body). Outcomes: fx.out rows `<step>` (arm) and `<step>_h` (holder).
const cycle = (step, seed, holderLock, armExpr, holderExpr, tail, armWait = 20) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(holderLock)});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'cil_arm');
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', ${armWait});
${tail}`

// ---- m2 / m2b: hand-typed copies of the two statements inside doc201_clear_renewal_marker (the TypeScript, lib/doc201/renewal-server.ts, now
//      sends only that function), conditional vs the old id-only ones ----
const STUB_DELETE = (emp, typ, sub) => `DELETE FROM public.employee_document_records WHERE id = fx.rid(${emp}, '${typ}') AND pending_renewal_id = fx.sid(${sub})
  AND expiry_date IS NULL AND file_path IS NULL AND document_number IS NULL AND issue_date IS NULL AND remarks IS NULL RETURNING id::text`
const ID_ONLY_DELETE = (emp, typ) => `DELETE FROM public.employee_document_records WHERE id = fx.rid(${emp}, '${typ}') RETURNING id::text`
const MARKER_CLEAR = (emp, typ, sub) => `UPDATE public.employee_document_records SET pending_renewal_id = NULL WHERE id = fx.rid(${emp}, '${typ}') AND pending_renewal_id = fx.sid(${sub}) RETURNING id::text`
const ID_ONLY_CLEAR = (emp, typ) => `UPDATE public.employee_document_records SET pending_renewal_id = NULL WHERE id = fx.rid(${emp}, '${typ}') RETURNING id::text`
const PROOF_SAVE = (emp, typ) => `UPDATE public.employee_document_records SET document_number = 'N-2', expiry_date = '${Y}', file_path = 'p/proof.pdf' WHERE id = fx.rid(${emp}, '${typ}')`
const REMARKS_SAVE = (emp, typ) => `UPDATE public.employee_document_records SET remarks = 'seen in person' WHERE id = fx.rid(${emp}, '${typ}')`
const m2Seed = (n) => `SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}'); SELECT fx.stub(${n}, '${TA}', ${n});`
const m2Kept = (step, n, what) => `
${assert(`${out(step)} = 'ok'`, `${step}: the waiting statement must complete (no deadlock, no timeout)`)}
${assert(`fx.has_rec(${n}, '${TA}')`, `${step}: the filled record was deleted: ${what} lost`)}`

// e4: exactly one side lost the deadlock (40P01); the other completed (never a lock timeout, never stuck)
const exactlyOneVictim = (arm, hold) => assert(`(${out(arm)} = '40P01') <> (${out(hold)} = '40P01') AND ${out(arm)} IN ('ok', '40P01') AND ${out(hold)} IN ('ok', '40P01')`,
  `${arm}: exactly one side must lose with 40P01 and the other complete (not both, not a lock timeout, not stuck)`)

// sk: step 2 blocks on the record the import writes (held by the holder); meanwhile a reopen stamps the marker on ANOTHER record of the
// guard (committed, so step 5 sees it) and a third session locks that record; the holder then commits and step 5 meets a held marked row.
const skipped = (step, n) => `
${connect}
SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}'); SELECT fx.rec(${n}, '${TA}', '2026-02-02', ${n}); SELECT fx.rec(${n}, '${TB}', '${Y}');
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(rowLock(n, TA, 'FOR NO KEY UPDATE'))});
SELECT fx.send_sql('${step}', 'arm', fx.imp_sql(fx.confirm(${n}) || fx.rec_write(${n}, '${TA}', '2026-02-02', '2026-03-03')));
SELECT fx.wait_blocked('${step}', 'cil_arm');
SELECT dblink_exec('other', ${q(`UPDATE public.employee_document_records SET pending_renewal_id = fx.sid(${n}) WHERE id = fx.rid(${n}, '${TB}')`)});
SELECT dblink_exec('g', 'BEGIN');
SELECT fx.hold_q('g', ${q(rowLock(n, TB, 'FOR UPDATE'))});
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}', 'arm', 4);
SELECT dblink_exec('g', 'ROLLBACK');
${assert(`${out(step)} = 'ok'`, `${step}: the import waited on a row another transaction held (outcome is not ok)`)}
${assert(`(${detail(step)}::jsonb->>'markersSkipped')::int = 1 AND (${detail(step)}::jsonb->>'confirmed')::int = 1 AND (${detail(step)}::jsonb->>'applied')::int = 1`, `${step}: the import reports one skipped marker`)}
${assert(`fx.status(${n}) = 'confirmed_by_import' AND fx.marker(${n}, '${TA}') = 'null' AND fx.marker(${n}, '${TB}') = fx.sid(${n})::text`, `${step}: own marker cleared, the held row keeps its marker`)}`

// a reopened submission: back to pending, its stub (marker = its own id) re-created by stampPendingMarker
const REOPENED_SEED = (n) => `SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}'); SELECT fx.stub(${n}, '${TA}', ${n});`

const IMP_CONFIRM = (n) => `fx.imp_sql(fx.confirm(${n}))`

export default {
  fixture,
  payload: newMigration,
  arms: [
    { name: 'SMOKE: the payload loads; a plain confirm-only call confirms, clears the marker and reports markersSkipped 0; the SETs and ACL hold',
      check: `
SELECT fx.emp(90, '${L0}'); SELECT fx.sub(90, 90, '${TA}'); SELECT fx.rec(90, '${TA}', '${Y}', 90);
CREATE TEMP TABLE smoke AS SELECT public.doc201_apply_import_writes(jsonb_build_object('batchId', '${BATCH}'::uuid, 'claimedAt', '${CLAIMED}'::timestamptz,
  'userId', '${ACTOR}'::uuid, 'lescTypeId', '${TL}'::uuid, 'confirmSubmissionIds', jsonb_build_array(fx.sid(90)))) AS r;
${assert(`(SELECT r FROM smoke) = '{"applied": 0, "already": 0, "skipped": 0, "missing": 0, "confirmed": 1, "eventsInserted": 0, "markersSkipped": 0}'::jsonb || jsonb_build_object('confirmedIds', jsonb_build_array(fx.sid(90)))`, 'smoke: confirm-only result')}
${assert(`fx.status(90) = 'confirmed_by_import' AND fx.marker(90, '${TA}') = 'null'`, 'smoke: submission confirmed, marker cleared')}
${assert(`(SELECT proconfig @> array['search_path=public', 'statement_timeout=120s'] AND cardinality(proconfig) = 2 AND prosecdef FROM pg_proc WHERE oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure)`, 'smoke: SETs and SECURITY DEFINER kept')}
${assert(`has_function_privilege('service_role', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE')`, 'smoke: service role only')}`,
      expect: 'pass' },

    // ---- m2: the stub DELETE waits behind a proof save and keeps the filled record ----
    { name: 'm2. RACE: a proof save commits while the conditional stub DELETE waits: the DELETE removes nothing, the proof is kept and only the marker is cleared',
      check: holdThenArm('m2', m2Seed(1), PROOF_SAVE(1, TA), STUB_DELETE(1, TA, 1), `
${m2Kept('m2', 1, 'the proof')}
${assert(`(SELECT file_path FROM public.employee_document_records WHERE id = fx.rid(1, '${TA}')) = 'p/proof.pdf'`, 'm2: the saved proof is intact')}
${MARKER_CLEAR(1, TA, 1)};
${assert(`fx.marker(1, '${TA}') = 'null' AND fx.has_rec(1, '${TA}')`, 'm2: the fall-through clear drops the marker and keeps the record')}`),
      expect: 'pass' },
    { name: 'm2. RACE: a remarks-only save commits while the conditional stub DELETE waits: the record is kept (remarks is one of the five columns)',
      check: holdThenArm('m2r', m2Seed(2), REMARKS_SAVE(2, TA), STUB_DELETE(2, TA, 2), m2Kept('m2r', 2, 'the remarks')),
      expect: 'pass' },
    { name: 'm2. RACE CONTROL: the old id-only DELETE removes the record a proof save just filled',
      check: holdThenArm('m2', m2Seed(3), PROOF_SAVE(3, TA), ID_ONLY_DELETE(3, TA), m2Kept('m2', 3, 'the proof')),
      expectError: 'm2: the filled record was deleted: the proof lost' },

    // ---- m2b: the marker clear waits behind a reopen that re-pointed the marker ----
    { name: 'm2b. RACE: a reopen re-points the marker at a newer submission while the conditional clear waits: the newer marker is left alone',
      check: holdThenArm('m2b', `SELECT fx.emp(4, '${L0}'); SELECT fx.sub(41, 4, '${TA}'); SELECT fx.sub(42, 4, '${TA}'); SELECT fx.rec(4, '${TA}', '${Y}', 41);`,
        `UPDATE public.employee_document_records SET pending_renewal_id = fx.sid(42) WHERE id = fx.rid(4, '${TA}')`, MARKER_CLEAR(4, TA, 41), `
${assert(`${out('m2b')} = 'ok'`, 'm2b: the waiting clear must complete')}
${assert(`fx.marker(4, '${TA}') = fx.sid(42)::text`, 'm2b: the newer submission marker was wiped by the old clear')}`),
      expect: 'pass' },
    { name: 'm2b. RACE CONTROL: the old id-only clear wipes the newer submission\'s marker',
      check: holdThenArm('m2b', `SELECT fx.emp(5, '${L0}'); SELECT fx.sub(51, 5, '${TA}'); SELECT fx.sub(52, 5, '${TA}'); SELECT fx.rec(5, '${TA}', '${Y}', 51);`,
        `UPDATE public.employee_document_records SET pending_renewal_id = fx.sid(52) WHERE id = fx.rid(5, '${TA}')`, ID_ONLY_CLEAR(5, TA), `
${assert(`fx.marker(5, '${TA}') = fx.sid(52)::text`, 'm2b: the newer submission marker was wiped by the old clear')}`),
      expectError: 'm2b: the newer submission marker was wiped by the old clear' },

    // ---- r1: the cleanup after a REOPEN (#2621 R1-B2): rejectRenewal commits first, a reopen puts the submission back to pending and
    //      re-stamps its own id, then the cleanup (first pass or retry) runs. The id-only statements delete the reopened stub. ----
    { name: 'r1. a cleanup that runs after the reopen committed (submission pending; bare stub, or record holding a proof, carries its marker) removes nothing',
      check: `
${REOPENED_SEED(60)}
SELECT fx.emp(68, '${L0}'); SELECT fx.sub(68, 68, '${TA}'); SELECT fx.rec(68, '${TA}', '${Y}', 68);
SELECT public.doc201_clear_renewal_marker(fx.sid(60)), public.doc201_clear_renewal_marker(fx.sid(68));
${assert(`fx.has_rec(60, '${TA}') AND fx.marker(60, '${TA}') = fx.sid(60)::text`, 'r1: the reopened submission lost its stub or marker')}
${assert(`fx.marker(68, '${TA}') = fx.sid(68)::text`, 'r1: the reopened submission lost its stub or marker')}`,
      expect: 'pass' },

    { name: 'r1. RACE CONTROL: the pre-fix cleanup statements (marker-id match only) delete the reopened stub',
      check: `
${REOPENED_SEED(61)}
${STUB_DELETE(61, TA, 61)};
${assert(`fx.has_rec(61, '${TA}')`, 'r1: the reopened submission lost its stub or marker')}`,
      expectError: 'r1: the reopened submission lost its stub or marker' },

    { name: 'r1. RACE CONTROL: the pre-fix marker clear drops the marker of a reopened submission whose record holds a proof',
      check: `
SELECT fx.emp(62, '${L0}'); SELECT fx.sub(62, 62, '${TA}'); SELECT fx.rec(62, '${TA}', '${Y}', 62);
${MARKER_CLEAR(62, TA, 62)};
${assert(`fx.marker(62, '${TA}') = fx.sid(62)::text`, 'r1: the reopened submission lost its stub or marker')}`,
      expectError: 'r1: the reopened submission lost its stub or marker' },

    { name: 'r1. RACE: a reopen claim is in flight (uncommitted) when the cleanup starts: the cleanup waits, then finds the submission pending and does nothing',
      check: holdThenArm('r1', `SELECT fx.emp(63, '${L0}'); SELECT fx.sub(63, 63, '${TA}'); SELECT fx.stub(63, '${TA}', 63);
UPDATE public.doc201_renewal_submissions SET status = 'rejected' WHERE id = fx.sid(63);`,
        `UPDATE public.doc201_renewal_submissions SET status = 'pending' WHERE id = fx.sid(63)`,
        `SELECT public.doc201_clear_renewal_marker(fx.sid(63))::text`, `
${assert(`${out('r1')} = 'ok'`, 'r1: the waiting cleanup must complete')}
${assert(`fx.has_rec(63, '${TA}') AND fx.marker(63, '${TA}') = fx.sid(63)::text`, 'r1: the reopened submission lost its stub or marker')}`),
      expect: 'pass' },

    { name: 'r1. a rejected submission is cleaned: the bare stub is deleted (returns 1); a record holding a proof or only remarks only loses the marker; a foreign marker is left alone',
      check: `
SELECT fx.emp(64, '${L0}'); SELECT fx.sub(64, 64, '${TA}'); SELECT fx.stub(64, '${TA}', 64);
SELECT fx.emp(65, '${L0}'); SELECT fx.sub(65, 65, '${TA}'); SELECT fx.rec(65, '${TA}', '${Y}', 65);
SELECT fx.emp(66, '${L0}'); SELECT fx.sub(66, 66, '${TA}'); SELECT fx.sub(67, 66, '${TA}'); SELECT fx.rec(66, '${TA}', '${Y}', 67);
SELECT fx.emp(69, '${L0}'); SELECT fx.sub(69, 69, '${TA}'); SELECT fx.stub(69, '${TA}', 69);
UPDATE public.employee_document_records SET remarks = 'seen in person' WHERE id = fx.rid(69, '${TA}');
UPDATE public.doc201_renewal_submissions SET status = 'rejected' WHERE id IN (fx.sid(64), fx.sid(65), fx.sid(66), fx.sid(69));
${assert(`public.doc201_clear_renewal_marker(fx.sid(64)) = 1 AND NOT fx.has_rec(64, '${TA}')`, 'r1: the rejected submission stub must be deleted')}
${assert(`public.doc201_clear_renewal_marker(fx.sid(65)) = 1 AND fx.has_rec(65, '${TA}') AND fx.marker(65, '${TA}') = 'null'`, 'r1: the proof record must keep its data and lose the marker')}
${assert(`public.doc201_clear_renewal_marker(fx.sid(66)) = 0 AND fx.marker(66, '${TA}') = fx.sid(67)::text`, 'r1: a marker pointing at another submission must be left alone')}
${assert(`public.doc201_clear_renewal_marker(fx.sid(69)) = 1 AND fx.has_rec(69, '${TA}') AND fx.marker(69, '${TA}') = 'null' AND (SELECT remarks FROM public.employee_document_records WHERE id = fx.rid(69, '${TA}')) = 'seen in person'`, 'r1: a remarks-only record must keep its remark and lose the marker')}`,
      expect: 'pass' },

    // ---- e1: confirmation-only chunk vs the already_current closer (the closer holds the record first) ----
    { name: 'e1. RACE: confirm-only import chunk vs doc201_close_submission_already_current on one submission: no lock cycle, one confirmation, exactly one carry',
      check: cycle('e1', `SELECT fx.emp(10, '${L0}'); SELECT fx.sub(10, 10, '${TA}', true); SELECT fx.rec(10, '${TA}', '${Y}', 10);`,
        rowLock(10, TA, 'FOR NO KEY UPDATE'), IMP_CONFIRM(10), 'fx.close_sql(10)', `
${noCycle('e1', 'e1_h')}
${assert(`${detail('e1_h')}::jsonb->>'status' = 'ok'`, 'e1: the closer completed its confirmation')}
${assert(`(${detail('e1')}::jsonb->>'confirmed')::int = 0`, 'e1: the loser finds the submission already confirmed and no-ops')}
${assert(`fx.status(10) = 'confirmed_by_import' AND fx.marker(10, '${TA}') = 'null'`, 'e1: one confirmation, marker cleared')}
${assert(`fx.carries() = 1`, 'e1: exactly one carry')}`),
      expect: 'pass' },
    { name: 'e1. RACE CONTROL: the 20261115100000 body takes submission -> record and deadlocks against the closer (record -> submission)',
      payload: OLD_BODY,
      check: cycle('e1', `SELECT fx.emp(11, '${L0}'); SELECT fx.sub(11, 11, '${TA}', true); SELECT fx.rec(11, '${TA}', '${Y}', 11);`,
        rowLock(11, TA, 'FOR NO KEY UPDATE'), IMP_CONFIRM(11), 'fx.close_sql(11)', cycleBites('e1', 'e1')),
      expectError: 'control bites: e1 deadlock detected (40P01)' },

    // ---- e3: mixed chunk vs the hand licence writer WITH source_record (the writer holds the record FOR SHARE first) ----
    { name: 'e3. RACE: import chunk (licence write + confirmation) vs doc201_manual_license_write WITH source_record: no lock cycle; the hand write wins the licence, the import write is skipped',
      check: cycle('e3', `SELECT fx.emp(20, '${L0}'); SELECT fx.sub(20, 20, '${TL}'); SELECT fx.rec(20, '${TL}', '${Y}', 20);`,
        rowLock(20, TL, 'FOR SHARE'), `fx.imp_sql(fx.confirm(20) || fx.lic_write(20, '${L0}', '${X}'))`, `fx.lw_sql(20, '${Y}', '${L0}', '${TL}')`, `
${noCycle('e3', 'e3_h')}
${assert(`fx.lic(20) = '${Y}' AND fx.events(20) = 1`, 'e3: the hand write stands (licence = the writer\'s, one manual_edit event)')}
${assert(`(${detail('e3')}::jsonb->>'skipped')::int = 1 AND (${detail('e3')}::jsonb->>'confirmed')::int = 1`, 'e3: the import licence write is skipped, the submission confirmed')}
${assert(`fx.status(20) = 'confirmed_by_import' AND fx.marker(20, '${TL}') = 'null'`, 'e3: confirmed, marker cleared')}`),
      expect: 'pass' },
    { name: 'e3. RACE CONTROL: the 20261115100000 body locks the employee, then waits for the record the writer holds: deadlock against the writer\'s employee lock',
      payload: OLD_BODY,
      check: cycle('e3', `SELECT fx.emp(21, '${L0}'); SELECT fx.sub(21, 21, '${TL}'); SELECT fx.rec(21, '${TL}', '${Y}', 21);`,
        rowLock(21, TL, 'FOR SHARE'), `fx.imp_sql(fx.confirm(21) || fx.lic_write(21, '${L0}', '${X}'))`, `fx.lw_sql(21, '${Y}', '${L0}', '${TL}')`, cycleBites('e3', 'e3')),
      expectError: 'control bites: e3 deadlock detected (40P01)' },

    // ---- sk: a marker row another transaction holds at the clear is skipped, never waited on ----
    { name: 'sk. RACE: a marked row another transaction holds when step 5 clears is skipped: the import completes and reports markersSkipped = 1',
      check: skipped('sk', 30),
      expect: 'pass' },
    { name: 'sk. RACE CONTROL: the old clear waits on the held row and the import never finishes',
      payload: OLD_BODY,
      check: skipped('sk', 31),
      expectError: 'sk: the import waited on a row another transaction held' },

    // ---- e4: HR delete (employee row, then the cascade onto the records): the ACCEPTED EXCEPTION ----
    { name: 'e4a. RACE: HR employee delete vs doc201_manual_license_write WITH source_record (record FOR SHARE, then employee): one side gets 40P01, nothing is half-written',
      check: cycle('e4a', `SELECT fx.emp(40, '${L0}'); SELECT fx.rec(40, '${TL}', '${Y}');`,
        rowLock(40, TL, 'FOR SHARE'), `$q$DELETE FROM public.employees WHERE id = fx.eid(40)$q$`, `fx.lw_sql(40, '${Y}', '${L0}', '${TL}')`, `
${exactlyOneVictim('e4a', 'e4a_h')}
${assert(`CASE WHEN ${out('e4a')} = '40P01'
              THEN fx.lic(40) = '${Y}' AND fx.events(40) = 1 AND fx.has_rec(40, '${TL}')   -- delete lost: the licence write completed, the guard stays
              ELSE fx.lic(40) = 'norow' AND NOT fx.has_rec(40, '${TL}') AND (SELECT count(*) FROM public.employee_document_events) = 0 END`,
    'e4a: half-written state (the guard is gone with a licence write, or the write landed on a deleted guard)')}`),
      expect: 'pass' },
    { name: 'e4b. RACE: HR employee delete vs the import licence write (records first, then employees): one side gets 40P01, nothing is half-written',
      check: cycle('e4b', `SELECT fx.emp(41, '${L0}'); SELECT fx.rec(41, '${TA}', '${Y}');`,
        rowLock(41, TA, 'FOR NO KEY UPDATE'), `$q$DELETE FROM public.employees WHERE id = fx.eid(41)$q$`, `fx.imp_sql(fx.lic_write(41, '${L0}', '${X}'))`, `
${exactlyOneVictim('e4b', 'e4b_h')}
${assert(`CASE WHEN ${out('e4b')} = '40P01'
              THEN fx.lic(41) = '${X}' AND fx.events(41) = 1 AND fx.has_rec(41, '${TA}')    -- delete lost: the import write completed, the guard stays
              ELSE fx.lic(41) = 'norow' AND NOT fx.has_rec(41, '${TA}') AND (SELECT count(*) FROM public.employee_document_events) = 0 END`,
    'e4b: half-written state (the guard is gone with an import write, or the write landed on a deleted guard)')}`),
      expect: 'pass' },
  ],
}
