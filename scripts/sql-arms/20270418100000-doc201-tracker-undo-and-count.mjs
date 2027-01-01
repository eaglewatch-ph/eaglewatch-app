// scripts/sql-arms/20270418100000-doc201-tracker-undo-and-count.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Migration 20270418100000_doc201_tracker_undo_and_count.sql: the count on the To check tab (#667), and an undone receipt that
// stays undone when the tracker sheet's date moves the paper to a new version (#749), through both functions that do that.
//
// THE REAL CODE: the payload is the whole migration; the fixture is the one of 20270411200000-doc201-sheet-date-apply.mjs
// (the real record writer, version trigger, receipt ledger and receipt writer, sliced from their files), plus the upload's
// doc201_sheet_original_receive.
//
// COUNT_MIX is also run through loadSheetChecks (lib/doc201/__tests__/sheet-checks-actions.test.ts): the database counts and
// the list shows the same lines of it.
import fs from 'node:fs'
import dateApply from './20270411200000-doc201-sheet-date-apply.mjs'

const MIG = 'supabase/migrations/20270418100000_doc201_tracker_undo_and_count.sql'

const E = (n) => `e7490000-0000-4000-8000-${String(n).padStart(12, '0')}`
const GEN = '97000000-0000-4000-8000-000000000001'
const ACTOR = '95000000-0000-4000-8000-0000000000ff' // the profile the fixture holds
const OTHER = '97000000-0000-4000-8000-0000000000fe'
const NBI = '97000000-0000-4000-8000-0000000000b1'
const DRUG = '97000000-0000-4000-8000-0000000000b2'
const IMPORT = '97000000-0000-4000-8000-0000000000c1'
// EMPLOYEE_INACTIVE_STATUSES (lib/employee-statuses.ts); the vitest side fails if the list shows otherwise
const LEFT = ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']

const line = (id, n, over = {}) => ({
  id, employee_id: E(n), document_type_id: NBI, doc_key: 'nbi_clearance', reason: 'expiry_differs', sheet_expiry: '2027-03-01',
  closed_at: null, ...over,
})
const rec = (n, expiry_date, type = NBI) => ({ employee_id: E(n), document_type_id: type, expiry_date })

export const COUNT_MIX = {
  // guard 8 does not exist
  employees: [
    { id: E(1), status: 'deployed' }, { id: E(2), status: 'deployed' }, { id: E(3), status: 'deployed' }, { id: E(4), status: 'deployed' },
    { id: E(5), status: 'resigned' }, { id: E(6), status: null }, { id: E(7), status: 'deployed' }, { id: E(9), status: 'deployed' },
    { id: E(10), status: 'deceased' },
  ],
  records: [
    rec(1, '2027-01-10'), rec(2, '2027-03-01'), rec(3, '2027-03-01'), rec(4, '2027-01-10'), rec(5, '2027-01-10'), rec(6, '2027-01-10'),
    // guard 9: the NBI holds the sheet date, the drug test the line is about does not
    rec(9, '2027-03-01'), rec(9, '2027-01-10', DRUG),
  ],
  lines: [
    line(1, 1),                                                  // the dates differ
    line(2, 2),                                                  // settled
    line(3, 3, { reason: 'before_issue' }),                      // equal dates, another reason: not settled
    line(4, 4, { closed_at: '2026-06-01T00:00:00Z' }),           // closed
    line(5, 5),                                                  // the guard has left
    line(6, 6),                                                  // no status
    line(7, 7),                                                  // no record
    line(8, 8),                                                  // no guard
    line(9, 9, { document_type_id: DRUG, doc_key: 'drug_test' }),
    line(10, 10),                                                // the guard has left (another status)
    line(11, 7, { document_type_id: DRUG, doc_key: 'drug_test', sheet_expiry: null }), // no date on either side: not settled
  ],
  listed: [1, 3, 6, 7, 9, 11],
}

// from 20270411200000: the uploads that started their originals, and the upload's receipt of an original, which the arms below ask
// about the carried undo
const DATES_SQL = fs.readFileSync('supabase/migrations/20270411200000_doc201_sheet_date_apply.sql', 'utf8')
const STARTS = /CREATE TABLE IF NOT EXISTS public\.doc201_sheet_upload_originals[\s\S]*?TO service_role;/.exec(DATES_SQL)[0]
const RECEIVE = /CREATE OR REPLACE FUNCTION public\.doc201_sheet_original_receive\([\s\S]*?\n\$\$;/.exec(DATES_SQL)[0]

const sql = (v) =>(v === null ? 'NULL' : `'${v}'`)
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const status = (call, want, msg) => assert(`(${call}) ->> 'status' = '${want}'`, msg)

const types = `INSERT INTO public.document_types (id, key) VALUES ('${NBI}', 'nbi_clearance'), ('${DRUG}', 'drug_test');`

const count = `public.doc201_sheet_checks_open_count(ARRAY[${LEFT.map(sql).join(', ')}])`
const mixRows = `${types}
INSERT INTO public.employees (id, status) VALUES ${COUNT_MIX.employees.map((e) => `('${e.id}', ${sql(e.status)})`).join(', ')};
INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date)
VALUES ${COUNT_MIX.records.map((r) => `('${r.employee_id}', '${r.document_type_id}', '${r.expiry_date}')`).join(', ')};`
const insertLines = (lines) => `INSERT INTO public.doc201_sheet_checks
  (employee_id, document_type_id, doc_key, reason, sheet_expiry, import_id, closed_at, closed_reason)
  VALUES ${lines.map((l) => `('${l.employee_id}', '${l.document_type_id}', '${l.doc_key}', '${l.reason}', ${sql(l.sheet_expiry)}, '${IMPORT}', ${sql(l.closed_at)}, ${sql(l.closed_at && 'agreed')})`).join(', ')};`

// guard 1's NBI (version GEN, expires 2027-01-10) with its original received and, for `undone`, that receipt undone again
const paper = `${types}
INSERT INTO public.employees (id, status) VALUES ('${E(1)}', 'deployed');
INSERT INTO public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date, generation)
VALUES ('${E(1)}', '${NBI}', '2026-01-10', '2027-01-10', '${GEN}');`
const received = `${paper}
INSERT INTO public.doc201_hard_copy_receipts
  (employee_id, document_type_id, doc_key, for_record_id, for_generation, action, received_on, note, recorded_by)
  SELECT employee_id, document_type_id, 'nbi_clearance', id, '${GEN}', 'received', '2026-03-02', 'synthetic note', '${OTHER}'
    FROM public.employee_document_records;`
const undone = `${received}
INSERT INTO public.doc201_hard_copy_receipts
  (employee_id, document_type_id, doc_key, for_record_id, for_generation, action, clears_id, note, recorded_by)
  SELECT employee_id, document_type_id, doc_key, for_record_id, for_generation, 'cleared', id, 'synthetic undo', '${OTHER}'
    FROM public.doc201_hard_copy_receipts;`

const apply = `public.doc201_sheet_date_apply('${E(1)}', 'nbi_clearance', '${GEN}', '2027-01-10', '2027-03-01', '{}', '${ACTOR}', '${IMPORT}', 0)`
const openLine = insertLines([line(1, 1)])
// 1 = the identity of openLine; service_role has no grant on the table in this fixture
const accept = `public.doc201_sheet_check_accept(1, '${GEN}', '2027-03-01', '${ACTOR}')`

const version = `(SELECT generation FROM public.employee_document_records WHERE employee_id = '${E(1)}')`
const latest = `public.doc201_hard_copy_latest('${E(1)}', 'nbi_clearance') l`
const receipts = '(SELECT count(*) FROM public.doc201_hard_copy_receipts)'
// the one-by-one "hard copy received" button, for the version the record has now and no current receipt
const receiveOne = `public.doc201_record_hard_copy('${E(1)}', 'nbi_clearance', 'received', '2026-03-05', NULL, ${version}, NULL, NULL, '${ACTOR}', '2026-12-31', NULL)`

const stillUndone = `
${assert(`(SELECT l.action = 'cleared' AND l.for_generation = ${version} AND l.for_generation <> '${GEN}' FROM ${latest})`, 'the undo counts for the new version')}
${assert(`(SELECT (n.action, n.clears_id, n.note, n.recorded_by) = ('cleared', o.clears_id, 'synthetic undo', '${OTHER}'::uuid) AND n.received_on IS NULL
    FROM public.doc201_hard_copy_receipts n JOIN public.doc201_hard_copy_receipts o ON o.id = n.carried_from_id
   WHERE o.action = 'cleared' AND o.for_generation = '${GEN}') AND ${receipts} = 3`, 'one new row, carried from the undo and undoing the same receipt')}
${status(`public.doc201_sheet_original_receive('${E(1)}', 'nbi_clearance', '2026-03-02', NULL, ${version}, '2026-12-31', '${ACTOR}', '${IMPORT}', 0)`, 'stale', 'an upload does not mark it again')}
${status(receiveOne, 'ok', 'the one-by-one receipt still works')}
${assert(`(SELECT l.action = 'received' AND l.for_generation = ${version} FROM ${latest})`, 'and the paper is received')}`

const stillReceived = assert(
  `(SELECT (l.action, l.received_on, l.note, l.recorded_by) = ('received', '2026-03-02'::date, 'synthetic note', '${OTHER}'::uuid)
     AND l.for_generation = ${version} AND l.for_generation <> '${GEN}' FROM ${latest}) AND ${receipts} = 2`,
  'the receipt counts for the new version, one new row')

const untouched = assert(
  `(SELECT expiry_date = '2027-01-10' AND generation = '${GEN}' FROM public.employee_document_records WHERE employee_id = '${E(1)}') AND ${receipts} = 1`,
  'the record and its receipt are untouched')

const refused = (role) => `
SET ROLE ${role};
DO $t$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY[
    $q$SELECT ${count}$q$,
    $q$SELECT ${apply}$q$,
    $q$SELECT public.doc201_sheet_check_accept(1, '${GEN}', '2027-03-01', '${ACTOR}')$q$
  ] LOOP
    BEGIN
      EXECUTE s;
      RAISE EXCEPTION '${role} was not refused: %', s;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END $t$;
RESET ROLE;`

export default {
  fixture: `${dateApply.fixture}\n${STARTS}\n${RECEIVE}`,
  payload: fs.readFileSync(MIG, 'utf8'),
  arms: [
    // Failure caught: HR undoes a receipt, the sheet's new date makes a new version with no trace of it, and the next upload
    // marks the paper received again.
    { name: 'sheet date: an undone receipt stays undone for the new version', setup: undone,
      check: `${status(apply, 'ok', 'apply must succeed')} ${stillUndone}`, expect: 'pass' },
    { name: '"the sheet is right": an undone receipt stays undone for the new version', setup: undone + openLine,
      check: `${status(accept, 'ok', 'accept must succeed')} ${stillUndone}`, expect: 'pass' },

    // Failure caught: the replaced functions lose the carry of a received original.
    { name: 'sheet date: a received original is still carried', setup: received,
      check: `${status(apply, 'ok', 'apply must succeed')} ${stillReceived}`, expect: 'pass' },
    { name: '"the sheet is right": a received original is still carried', setup: received + openLine,
      check: `${status(accept, 'ok', 'accept must succeed')} ${stillReceived}`, expect: 'pass' },

    // Failure caught: the replaced date function loses a rule #595 added: a repeated date call then writes after the originals of
    // its upload, or misses what committed during a lock wait.
    { name: 'sheet date: an upload that started its originals still writes no date',
      setup: `${received}
INSERT INTO public.doc201_sheet_upload_originals (import_id, actor) VALUES ('${IMPORT}', '${ACTOR}');`,
      check: `${status(apply, 'stale', 'the dates of this upload are closed')} ${untouched}`, expect: 'pass' },
    { name: 'sheet date: REPEATABLE READ is still refused', setup: received,
      check: `
BEGIN ISOLATION LEVEL REPEATABLE READ;
DO $t$ BEGIN
  PERFORM ${apply};
  RAISE EXCEPTION 'the date function was not refused under REPEATABLE READ';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'doc201_sheet_date_apply_isolation' THEN RAISE; END IF;
END $t$;
COMMIT;
${untouched}`, expect: 'pass' },

    // Failure caught: the number on the tab differs from the lines the list shows.
    { name: 'count: each line of the mix counts exactly when the list shows it, and so does the whole mix', setup: mixRows,
      check: `
        ${COUNT_MIX.lines.map((l) => `DELETE FROM public.doc201_sheet_checks; ${insertLines([l])}
        ${assert(`${count} = ${COUNT_MIX.listed.includes(l.id) ? 1 : 0}`, `line ${l.id} is counted wrongly`)}`).join('\n')}
        DELETE FROM public.doc201_sheet_checks;
        ${assert(`${count} = 0`, 'nothing open')}
        ${insertLines(COUNT_MIX.lines)}
        ${assert(`${count} = ${COUNT_MIX.listed.length}`, 'the whole mix')}`,
      expect: 'pass' },

    // Failure caught: a signed-in user reads the count or rewrites dates directly, or the app's own role cannot.
    { name: 'grants: anon is refused on all three functions', setup: paper, check: refused('anon'), expect: 'pass' },
    { name: 'grants: authenticated is refused on all three functions', setup: paper, check: refused('authenticated'), expect: 'pass' },
    { name: 'grants: service_role counts and applies a sheet date', setup: paper + openLine,
      check: `
        SET ROLE service_role;
        ${assert(`${count} = 1`, 'service_role must count')}
        ${status(apply, 'ok', 'service_role apply')}
        RESET ROLE;`,
      expect: 'pass' },
    { name: 'grants: service_role accepts the sheet date', setup: paper + openLine,
      check: `
        SET ROLE service_role;
        ${status(accept, 'ok', 'service_role accept')}
        RESET ROLE;`,
      expect: 'pass' },
  ],
}
