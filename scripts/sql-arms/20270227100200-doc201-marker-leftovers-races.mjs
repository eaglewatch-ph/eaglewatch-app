// scripts/sql-arms/20270227100200-doc201-marker-leftovers-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Renewal marker leftovers (migration 20270227100200_doc201_marker_leftovers.sql): the CROSS-SESSION proofs. The functional proof (messages, grants,
// statuses, rev trigger) is the pgTAP files; this spec holds what one session cannot show: the ORDER of two overlapping transactions.
//
// THE REAL CODE. The payload is the whole new migration, appended to the payload of the sibling spec 20270117100000-doc201-renewal-address-approval.mjs
// (the marker protocol + the F5 claim / revert functions, all sliced from their files). The fixture is that spec's PRE-state, plus the old
// uq_drs_pending (status = 'pending' only), the events column the delete writes (new_issue_date) and the REAL stamp function (20270121100300).
//
// SCHEDULE (no sleeping): a HOLDER session runs a REAL function or takes a row lock in an open transaction, the ARM session starts the other call ASYNC
// and is seen BLOCKED (a call that never blocks fails the arm: "race did not happen"), then the holder commits. Each CONTROL is the migration with exactly
// the new lines taken out (= the pre-migration behaviour) and must FAIL with 'control bites: ...', which shows the arm catches the failure it names.
//
//   smoke  the payload loads; an unmarked delete works and writes its event; the rev trigger counts 1 on insert, 2 after an update.
//   i      a renewal being SUBMITTED (the stamp holds the record, uncommitted) vs the admin's Delete: the delete waits, then is refused (P0001, DETAIL
//          doc201_pending_renewal); record and marker stay.  CONTROL: no gate: the delete removes the record and the pending submission is left without one.
//   i-b    the reverse order: the Delete commits first; the stamp then creates its own stub carrying the marker: the submission is never left without a marker.
//   ii     a PENDING marker, the record held by another writer (an import chunk): the delete waits, then is refused.
//   iii    an APPROVED + claimed marker (the copy is running), the record held: the delete waits, then is refused; the claim is intact.
//          CONTROL: no gate: the record is deleted under the running approval.
//   iii-b  the delete waits behind a REJECT CLEANUP that clears the marker of a NON-stub record: after the commit it deletes and reports the row (no false success).
//   iii-c  a STALE marker (submission rejected, cleanup never ran), the record held: the delete waits, then goes through.
//          CONTROL: a gate that refuses ANY marker makes such a record undeletable.
//   vi     a STALE marker (submission rejected) vs an uncommitted REOPEN (rejected -> pending): the delete waits on the submission row (read FOR SHARE),
//          then sees it pending and is refused; record and marker stay.  CONTROL: a plain read classifies it stale and deletes the record under the reopened
//          submission (the delete never waits: 'race did not happen').
//   iv     an approval's CLAIM (uncommitted) vs a second submission's INSERT for the same record: the insert waits, then gets 23505 from the widened
//          uq_drs_pending; the first approval's failed-copy revert then succeeds.  CONTROL: the old index admits the second submission and the revert collides (23505).
//   v      a stale approver (loaded rev 1) vs a reject + clear + reopen + stamp (uncommitted, rev 3): the claim waits, then answers rev_changed; the submission
//          stays pending with its marker.  CONTROL: without the rev predicate the stale claim approves the reopened submission.
import fs from 'node:fs'
import f5 from './20270117100000-doc201-renewal-address-approval.mjs'

// Section 3b (the Renewals VIEW gaining rev) joins employees / detachments / document_types, which this fixture does not model; it takes no part in any
// race here (the view's rev column is proved by the pgTAP file doc201_renewal_marker_protocol.test.sql, C8), so it is cut from the payload.
const MIG_FULL = fs.readFileSync('supabase/migrations/20270227100200_doc201_marker_leftovers.sql', 'utf8')
const MIG = MIG_FULL.replace(/\n-- 3b\. [\s\S]*?(?=\n-- 4\. )/, '')
if (MIG === MIG_FULL) throw new Error('section 3b not found in the migration')
const STAMP_SRC = fs.readFileSync('supabase/migrations/20270121100300_doc201_stamp_renewal_marker.sql', 'utf8')
const fnIn = (text, name) => {
  const a = text.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  const b = text.indexOf('\n$$;', a) + '\n$$;'.length
  if (a < 0 || b < a) throw new Error(`function ${name} not found`)
  return text.slice(a, b)
}
// Each mutation throws if its target is absent, so a control can never silently become a no-op after the migration is reworded.
const mutate = (sql, from, to, what) => {
  if (typeof from === 'string' ? !sql.includes(from) : !from.test(sql)) throw new Error(`control: ${what} not found in the migration`)
  return sql.replace(from, () => to)
}
const GATE = "IF v_del_status = 'pending' OR (v_del_status = 'approved' AND v_del_claim IS NOT NULL) THEN"
const GATE_OFF = mutate(MIG, GATE, "IF v_del_status IN ('off_pending', 'off_approved') THEN", 'the delete gate')
const NO_SHARE_LOCK = mutate(MIG, /WHERE s\.id = v_del_marker\n\s+FOR SHARE;/, 'WHERE s.id = v_del_marker;', 'the delete branch submission lock')
const GATE_ANY_MARKER = mutate(MIG, GATE, 'IF v_del_marker IS NOT NULL THEN', 'the delete gate')
const OLD_INDEX = mutate(MIG, /\n  WHERE status = 'pending' OR \(status = 'approved' AND claim_id IS NOT NULL\);/, "\n  WHERE status = 'pending';", 'the widened index predicate')
const NO_REV = mutate(MIG, '\n     AND (v_expected IS NULL OR s.rev = v_expected)', '', 'the claim rev predicate')

const TA = 'd0c20702-0000-4000-8000-000000009001'
const L0 = '2026-01-01', Y = '2027-01-01'
const ACTOR = 'd0c20702-0000-4000-8000-000000009400'
// the F5 spec's address-check JSON (a "corrected" check), same literal
const CHK = '{"check":"corrected","via_bulk":false,"street":"s","barangay":null,"city":"c","province":null,"expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null}'

const fixture = `${f5.fixture}

-- PRE-state: the old index, the events column the delete's after-side writes, the REAL stamp function (the app's stampPendingMarker)
CREATE UNIQUE INDEX uq_drs_pending ON public.doc201_renewal_submissions (employee_id, document_type_id) WHERE status = 'pending';
ALTER TABLE public.employee_document_events ADD COLUMN new_issue_date date;
${fnIn(STAMP_SRC, 'doc201_stamp_renewal_marker')}
CREATE TABLE fx.errd (step text PRIMARY KEY, d text);

-- the admin's Delete, as the service-role wrapper sends it
CREATE FUNCTION fx.del_sql(emp int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_manual_record_write(%L::jsonb)::text',
        jsonb_build_object('op', 'delete', 'doc201_type_ids', jsonb_build_array('${TA}'::uuid), 'id', fx.rid(emp, '${TA}'))) $f$;
-- a second submission for the same (employee, type): a plain insert, as renewal-submit.ts sends it
CREATE FUNCTION fx.ins_sql(sub int, emp int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('WITH i AS (INSERT INTO public.doc201_renewal_submissions (id, employee_id, document_type_id) VALUES (%L, %L, %L) RETURNING 1) SELECT count(*)::text FROM i',
        fx.sid(sub), fx.eid(emp), '${TA}'::uuid) $f$;
CREATE FUNCTION fx.setst_q(sub int, st text) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('WITH u AS (UPDATE public.doc201_renewal_submissions SET status = %L WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', st, fx.sid(sub)) $f$;
-- the approver's claim carrying the revision it loaded
CREATE FUNCTION fx.claim_rev_sql(sub int, cid int, rev bigint) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_renewal_claim_approve_checked(%L, %L, %L, %L, (%L::jsonb || jsonb_build_object(''expected_rev'', %s::bigint)))::text',
        fx.sid(sub), '${ACTOR}'::uuid, fx.cid(cid), '2028-01-01'::date, '${CHK}', rev) $f$;
CREATE FUNCTION fx.lock_q(emp int) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT 1::text FROM public.employee_document_records WHERE id = %L FOR NO KEY UPDATE', fx.rid(emp, '${TA}')) $f$;
CREATE FUNCTION fx.rev(sub int) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RETURN (SELECT rev FROM public.doc201_renewal_submissions WHERE id = fx.sid(sub)); END $f$;
CREATE FUNCTION fx.widened(emp int) RETURNS bigint LANGUAGE sql AS
  $f$ SELECT count(*) FROM public.doc201_renewal_submissions WHERE employee_id = fx.eid(emp) AND (status = 'pending' OR (status = 'approved' AND claim_id IS NOT NULL)) $f$;
-- finish() of the base spec, plus the error's DETAIL (the delete's refusal code travels there)
CREATE FUNCTION fx.finish_d(p_step text, conn text, max_s numeric DEFAULT 20) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; dd text; t0 timestamptz;
BEGIN
  FOR i IN 1..(max_s * 20)::int LOOP
    EXIT WHEN dblink_is_busy(conn) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  IF dblink_is_busy(conn) <> 0 THEN
    INSERT INTO fx.out VALUES (p_step, 'timeout', 'still running after ' || max_s || 's', round(extract(epoch FROM clock_timestamp() - t0) * 1000));
    PERFORM dblink_cancel_query(conn);
    BEGIN PERFORM dblink_disconnect(conn); EXCEPTION WHEN OTHERS THEN NULL; END;
    RETURN;
  END IF;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(conn) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS dd = PG_EXCEPTION_DETAIL;
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(conn) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
  INSERT INTO fx.errd VALUES (p_step, dd);
END $f$;
`

const conn = `
SELECT dblink_connect('holder', 'dbname=arm user=postgres password=throwaway application_name=ml_holder options=-cstatement_timeout=30000');
SELECT dblink_connect('arm', 'dbname=arm user=postgres password=throwaway application_name=ml_arm options=-cstatement_timeout=30000');
SELECT dblink_exec('arm', 'SET ROLE service_role');`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const detail = (s) => `(SELECT detail FROM fx.out WHERE step = '${s}')`
const errd = (s) => `(SELECT d FROM fx.errd WHERE step = '${s}')`
const waited = (s) => assert(`EXISTS (SELECT 1 FROM fx.waits WHERE step = '${s}')`, `${s}: race did not happen (the arm never waited)`)
const REFUSED = (s) => assert(`${out(s)} = 'P0001' AND ${errd(s)} = 'doc201_pending_renewal' AND ${detail(s)} LIKE 'A renewal for this document is awaiting review%'`,
  `${s}: the delete must be refused with P0001, DETAIL doc201_pending_renewal and the human sentence`)

const seed = (n, { marker = true, status = 'pending', claim = false } = {}) =>
  `SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}'); SELECT fx.rec(${n}, '${TA}', '${Y}'${marker ? `, ${n}` : ''});
   ${status !== 'pending' ? `UPDATE public.doc201_renewal_submissions SET status = '${status}'${claim ? `, claim_id = fx.cid(${n})` : ''} WHERE id = fx.sid(${n});` : ''}`

// the holder runs a REAL call (hold_try) in an open transaction, the arm's delete waits, the holder commits
const stampHolds = (step, n) => `${conn}
${seed(n, { marker: false })}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('${step}_h', 'holder', fx.stamp_sql(${n}));
SELECT fx.send_sql('${step}', 'arm', fx.del_sql(${n}));
SELECT fx.wait_blocked('${step}', 'ml_arm');
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish_d('${step}', 'arm');`
// the holder holds the record row (an import chunk / the approval's copy), the arm's delete waits, the holder commits
const rowHolds = (step, n, opts = {}) => `${conn}
${seed(n, opts)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', fx.lock_q(${n}));
SELECT fx.send_sql('${step}', 'arm', fx.del_sql(${n}));
SELECT fx.wait_blocked('${step}', 'ml_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish_d('${step}', 'arm');`

export default {
  fixture,
  payload: `${f5.payload}\n${MIG}`,
  arms: [
    { name: 'smoke: the migration loads; an unmarked delete works and writes its event; rev is 1 on insert and 2 after an update',
      check: `
${seed(1, { marker: false })}
${assert(`fx.rev(1) = 1`, 'smoke: a fresh submission must be rev 1')}
UPDATE public.doc201_renewal_submissions SET proposed_expiry = '2029-01-01' WHERE id = fx.sid(1);
${assert(`fx.rev(1) = 2`, 'smoke: an update must bump rev to 2')}
SET ROLE service_role;
CREATE TEMP TABLE smoke AS SELECT public.doc201_manual_record_write(jsonb_build_object('op', 'delete', 'doc201_type_ids', jsonb_build_array('${TA}'::uuid), 'id', fx.rid(1, '${TA}'))) AS r;
RESET ROLE;
${assert(`(SELECT r->>'events' FROM smoke) = '1' AND NOT fx.has_rec(1, '${TA}')`, 'smoke: an unmarked record must delete and write one event')}`,
      expect: 'pass' },

    // ---- i / i-b: a renewal being submitted vs the admin's Delete ----
    { name: 'i. RACE: a Delete waiting behind a renewal being submitted (the stamp holds the record) is refused after the commit; the record keeps its marker, no event',
      check: `${stampHolds('i', 11)}
${waited('i')}
${REFUSED('i')}
${assert(`fx.has_rec(11, '${TA}') AND fx.marker(11, '${TA}') = fx.sid(11)::text AND fx.status(11) = 'pending' AND fx.events(11) = 0`, 'i: the record, its marker and the pending submission must all stay; no event')}`,
      expect: 'pass' },
    { name: 'i. RACE CONTROL: without the gate the Delete removes the record the renewal was just stamped on (a pending submission with no record)',
      payload: `${f5.payload}\n${GATE_OFF}`,
      check: `${stampHolds('i', 12)}
DO $t$ BEGIN
  IF ${out('i')} = 'ok' AND NOT fx.has_rec(12, '${TA}') AND fx.status(12) = 'pending' THEN
    RAISE EXCEPTION 'control bites: the ungated delete removed the record and stranded the pending renewal';
  ELSE RAISE EXCEPTION 'control did not bite: delete outcome [%] [%]', ${out('i')}, ${detail('i')}; END IF;
END $t$;`,
      expectError: 'control bites: the ungated delete removed the record and stranded the pending renewal' },
    { name: 'i-b. RACE: the Delete commits first (uncommitted when the stamp starts): the stamp waits, then creates its own stub with the marker; the submission is never left without one',
      check: `${conn}
${seed(13, { marker: false })}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('ib_h', 'holder', fx.del_sql(13));
SELECT fx.send_sql('ib', 'arm', fx.stamp_sql(13));
SELECT fx.wait_blocked('ib', 'ml_arm');
SELECT fx.hold_end('ib_h', 'holder');
SELECT fx.finish_d('ib', 'arm');
${waited('ib')}
${assert(`${out('ib_h')} = 'ok' AND (${detail('ib_h')}::jsonb -> 'row') IS NOT NULL AND ${out('ib')} = 'ok' AND ${detail('ib')} = 'stamped'`, 'i-b: the delete must report its row and the stamp must answer stamped')}
${assert(`NOT fx.has_rec(13, '${TA}') AND fx.marker(13, '${TA}') = fx.sid(13)::text AND fx.status(13) = 'pending' AND fx.events(13) = 1`, 'i-b: a NEW stub (a new id, not the deleted record) carrying the marker must exist; the delete wrote its one event')}`,
      expect: 'pass' },

    // ---- ii / iii / iii-b / iii-c: a record that is already marked ----
    { name: 'ii. RACE: a PENDING marker, the record held by another writer: the Delete waits, then is refused; record, marker and submission stay',
      check: `${rowHolds('ii', 21)}
${waited('ii')}
${REFUSED('ii')}
${assert(`fx.has_rec(21, '${TA}') AND fx.marker(21, '${TA}') = fx.sid(21)::text AND fx.status(21) = 'pending' AND fx.events(21) = 0`, 'ii: nothing may change')}`,
      expect: 'pass' },
    { name: 'iii. RACE: an APPROVED + claimed marker (the copy is running), the record held: the Delete waits, then is refused; the claim and the marker are intact',
      check: `${rowHolds('iii', 22, { status: 'approved', claim: true })}
${waited('iii')}
${REFUSED('iii')}
${assert(`fx.has_rec(22, '${TA}') AND fx.marker(22, '${TA}') = fx.sid(22)::text AND fx.status(22) = 'approved' AND (SELECT claim_id FROM public.doc201_renewal_submissions WHERE id = fx.sid(22)) = fx.cid(22) AND fx.events(22) = 0`, 'iii: the record, marker and claim must stay')}`,
      expect: 'pass' },
    { name: 'iii. RACE CONTROL: without the gate the Delete removes the record under a running approval',
      payload: `${f5.payload}\n${GATE_OFF}`,
      check: `${rowHolds('iii', 23, { status: 'approved', claim: true })}
DO $t$ BEGIN
  IF ${out('iii')} = 'ok' AND NOT fx.has_rec(23, '${TA}') AND fx.status(23) = 'approved' THEN
    RAISE EXCEPTION 'control bites: the ungated delete removed the record under an approved, claimed renewal';
  ELSE RAISE EXCEPTION 'control did not bite: delete outcome [%] [%]', ${out('iii')}, ${detail('iii')}; END IF;
END $t$;`,
      expectError: 'control bites: the ungated delete removed the record under an approved, claimed renewal' },
    { name: 'iii-b. RACE: the Delete waits behind a reject cleanup that clears the marker of a non-stub record: after the commit it deletes and reports the row (no false success)',
      check: `${conn}
${seed(24, { status: 'rejected' })}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('iiib_h', 'holder', fx.clear_sql(24));
SELECT fx.send_sql('iiib', 'arm', fx.del_sql(24));
SELECT fx.wait_blocked('iiib', 'ml_arm');
SELECT fx.hold_end('iiib_h', 'holder');
SELECT fx.finish_d('iiib', 'arm');
${waited('iiib')}
${assert(`${out('iiib_h')} = 'ok' AND ${out('iiib')} = 'ok' AND (${detail('iiib')}::jsonb -> 'row' ->> 'id') = fx.rid(24, '${TA}')::text`, 'iii-b: the delete must succeed and return the deleted row')}
${assert(`NOT fx.has_rec(24, '${TA}') AND fx.status(24) = 'rejected' AND fx.events(24) = 1`, 'iii-b: the record is gone, the submission stays rejected, one delete event')}`,
      expect: 'pass' },
    { name: 'iii-c. RACE: a STALE marker (submission rejected, cleanup never ran), the record held: the Delete waits, then goes through',
      check: `${rowHolds('iiic', 25, { status: 'rejected' })}
${waited('iiic')}
${assert(`${out('iiic')} = 'ok' AND (${detail('iiic')}::jsonb -> 'row' ->> 'id') = fx.rid(25, '${TA}')::text`, 'iii-c: a stale marker must not block the delete')}
${assert(`NOT fx.has_rec(25, '${TA}') AND fx.status(25) = 'rejected' AND fx.events(25) = 1`, 'iii-c: the record is gone, one delete event')}`,
      expect: 'pass' },
    { name: 'iii-c. RACE CONTROL: a gate that refuses ANY marker makes a record with a stale marker undeletable',
      payload: `${f5.payload}\n${GATE_ANY_MARKER}`,
      check: `${rowHolds('iiic', 26, { status: 'rejected' })}
DO $t$ BEGIN
  IF ${out('iiic')} = 'P0001' AND fx.has_rec(26, '${TA}') THEN
    RAISE EXCEPTION 'control bites: the marker-only gate refused a delete whose renewal was already rejected';
  ELSE RAISE EXCEPTION 'control did not bite: delete outcome [%] [%]', ${out('iiic')}, ${detail('iiic')}; END IF;
END $t$;`,
      expectError: 'control bites: the marker-only gate refused a delete whose renewal was already rejected' },

    // ---- vi: the delete's submission read vs an uncommitted reopen ----
    { name: 'vi. RACE: a stale marker (rejected) and an uncommitted reopen: the Delete waits on the submission row, then sees it pending and is refused; record and marker stay',
      check: `${conn}
${seed(51, { status: 'rejected' })}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('vi_h', 'holder', fx.setst_q(51, 'pending'));
SELECT fx.send_sql('vi', 'arm', fx.del_sql(51));
SELECT fx.wait_blocked('vi', 'ml_arm');
SELECT fx.hold_end('vi_h', 'holder');
SELECT fx.finish_d('vi', 'arm');
${waited('vi')}
${assert(`${out('vi_h')} = 'ok'`, 'vi: the reopen must run')}
${REFUSED('vi')}
${assert(`fx.has_rec(51, '${TA}') AND fx.marker(51, '${TA}') = fx.sid(51)::text AND fx.status(51) = 'pending' AND fx.events(51) = 0`, 'vi: the record, its marker and the reopened submission must all stay; no event')}`,
      expect: 'pass' },
    { name: 'vi. RACE CONTROL: with a plain submission read the Delete never waits for the reopen and removes the record under a pending submission',
      payload: `${f5.payload}\n${NO_SHARE_LOCK}`,
      check: `${conn}
${seed(52, { status: 'rejected' })}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('vi_h', 'holder', fx.setst_q(52, 'pending'));
SELECT fx.send_sql('vi', 'arm', fx.del_sql(52));
SELECT fx.wait_blocked('vi', 'ml_arm');
SELECT fx.hold_end('vi_h', 'holder');
SELECT fx.finish_d('vi', 'arm');`,
      expectError: 'race did not happen' },

    // ---- iv: an approval's claim vs a second submission ----
    { name: 'iv. RACE: an approval\'s claim (uncommitted) vs a second submission\'s insert for the same record: the insert waits, then gets 23505; the first approval\'s failed-copy revert succeeds',
      check: `${conn}
SELECT dblink_exec('holder', 'SET ROLE service_role');
${seed(31)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('iv_h', 'holder', fx.claim_sql(31, 1));
SELECT fx.send_sql('iv', 'arm', fx.ins_sql(32, 31));
SELECT fx.wait_blocked('iv', 'ml_arm');
SELECT fx.hold_end('iv_h', 'holder');
SELECT fx.finish_d('iv', 'arm');
${waited('iv')}
${assert(`${out('iv_h')} = 'ok' AND (${detail('iv_h')}::jsonb ->> 'status') = 'ok' AND fx.status(31) = 'approved'`, 'iv: the first approval must be claimed')}
${assert(`${out('iv')} = '23505' AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions WHERE id = fx.sid(32)) AND fx.widened(31) = 1`, 'iv: the second submission must be refused (23505) while the first is approved and claimed')}
CREATE TEMP TABLE rv AS SELECT public.doc201_renewal_revert_claim_checked(fx.sid(31), fx.cid(1)) AS r;
${assert(`(SELECT r ->> 'status' FROM rv) = 'reverted' AND fx.status(31) = 'pending' AND fx.widened(31) = 1`, 'iv: the failed-copy revert must put the first submission back to pending')}`,
      expect: 'pass' },
    { name: 'iv. RACE CONTROL: the old index (pending only) admits the second submission beside the claimed one, and the first approval\'s revert then collides (23505)',
      payload: `${f5.payload}\n${OLD_INDEX}`,
      check: `${conn}
SELECT dblink_exec('holder', 'SET ROLE service_role');
${seed(33)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('iv_h', 'holder', fx.claim_sql(33, 1));
SELECT fx.send_sql('iv', 'arm', fx.ins_sql(34, 33));
SELECT fx.wait_blocked('iv', 'ml_arm');
SELECT fx.hold_end('iv_h', 'holder');
SELECT fx.finish_d('iv', 'arm');
DO $t$ BEGIN
  IF ${out('iv')} <> 'ok' THEN RAISE EXCEPTION 'control did not bite: the second insert answered [%] [%]', ${out('iv')}, ${detail('iv')}; END IF;
  BEGIN
    PERFORM public.doc201_renewal_revert_claim_checked(fx.sid(33), fx.cid(1));
    RAISE EXCEPTION 'control did not bite: the revert succeeded beside a second pending submission';
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'control bites: the old index admitted a second submission and the first approval cannot revert';
  END;
END $t$;`,
      expectError: 'control bites: the old index admitted a second submission and the first approval cannot revert' },

    // ---- v: a stale approver vs a reopen ----
    { name: 'v. RACE: a stale approver (loaded rev 1) vs a reject + clear + reopen + stamp in flight: the claim waits, then answers rev_changed; the submission stays pending with its marker',
      check: `${conn}
${seed(41)}
${assert(`fx.rev(41) = 1`, 'v: the approver loads rev 1')}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('v_rej', 'holder', fx.setst_q(41, 'rejected'));
SELECT fx.hold_try('v_clr', 'holder', fx.clear_sql(41));
SELECT fx.hold_try('v_reo', 'holder', fx.setst_q(41, 'pending'));
SELECT fx.hold_try('v_h', 'holder', fx.stamp_sql(41));
SELECT fx.send_sql('v', 'arm', fx.claim_rev_sql(41, 1, 1));
SELECT fx.wait_blocked('v', 'ml_arm');
SELECT fx.hold_end('v_h', 'holder');
SELECT fx.finish_d('v', 'arm');
${waited('v')}
${assert(`${out('v_rej')} = 'ok' AND ${out('v_clr')} = 'ok' AND ${out('v_reo')} = 'ok' AND ${out('v_h')} = 'ok' AND ${detail('v_h')} = 'stamped'`, 'v: the reopen sequence must run and stamp')}
${assert(`${out('v')} = 'ok' AND (${detail('v')}::jsonb ->> 'status') = 'rev_changed'`, 'v: the stale claim must answer rev_changed')}
${assert(`fx.status(41) = 'pending' AND fx.marker(41, '${TA}') = fx.sid(41)::text AND fx.rev(41) = 3 AND fx.rows(41) = 0`, 'v: the submission stays pending (rev 3) with its marker; no claim, no check row')}`,
      expect: 'pass' },
    { name: 'v. RACE CONTROL: without the rev predicate the stale claim approves the reopened submission',
      payload: `${f5.payload}\n${NO_REV}`,
      check: `${conn}
${seed(42)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('v_rej', 'holder', fx.setst_q(42, 'rejected'));
SELECT fx.hold_try('v_clr', 'holder', fx.clear_sql(42));
SELECT fx.hold_try('v_reo', 'holder', fx.setst_q(42, 'pending'));
SELECT fx.hold_try('v_h', 'holder', fx.stamp_sql(42));
SELECT fx.send_sql('v', 'arm', fx.claim_rev_sql(42, 1, 1));
SELECT fx.wait_blocked('v', 'ml_arm');
SELECT fx.hold_end('v_h', 'holder');
SELECT fx.finish_d('v', 'arm');
DO $t$ BEGIN
  IF ${out('v')} = 'ok' AND (${detail('v')}::jsonb ->> 'status') = 'ok' AND fx.status(42) = 'approved' THEN
    RAISE EXCEPTION 'control bites: the stale claim approved the submission HR had reopened';
  ELSE RAISE EXCEPTION 'control did not bite: claim outcome [%] [%]', ${out('v')}, ${detail('v')}; END IF;
END $t$;`,
      expectError: 'control bites: the stale claim approved the submission HR had reopened' },
  ],
}

