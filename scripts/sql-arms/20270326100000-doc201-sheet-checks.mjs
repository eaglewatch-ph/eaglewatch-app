// scripts/sql-arms/20270326100000-doc201-sheet-checks.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 201 "To check" list (migration 20270326100000_doc201_sheet_checks.sql, #596): the sync, the two decisions and the grants.
//
// THE REAL CODE. The payload is the whole migration. The accept goes through the REAL wrapper (20270108100300) and the REAL writer
// (20270227100200), and doc201_doc_keys() is the real one (20270228090000), all sliced from their files, as are the receipt ledger
// table (20261109150000) and its lock and latest-row functions (20261109150100). The fixture holds the other tables
// with the columns that update path touches, a resignation_letter_type_id() that finds no letter, and a stub of doc201_tracker_dates
// (20270322100100, #593: same columns and primary key).
import fs from 'node:fs'

const MIG = 'supabase/migrations/20270326100000_doc201_sheet_checks.sql'
const slice = (file, head, close = '\n$$;') => {
  const sql = fs.readFileSync(file, 'utf8')
  const start = sql.indexOf(head)
  const end = sql.indexOf(close, start) + close.length
  if (start < 0 || end < start) throw new Error(`${head} was not found in ${file}`)
  return sql.slice(start, end)
}
const WRITER = slice('supabase/migrations/20270227100200_doc201_marker_leftovers.sql', 'CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(p jsonb)')
const WRAPPER = slice('supabase/migrations/20270108100300_resignation_filing.sql', 'CREATE OR REPLACE FUNCTION public.doc201_manual_record_write_as(p jsonb, p_actor uuid)')
const DOC_KEYS = slice('supabase/migrations/20270228090000_doc201_training_certificate.sql', 'CREATE OR REPLACE FUNCTION public.doc201_doc_keys()')
const LEDGER = slice('supabase/migrations/20261109150000_doc201_copy_tables.sql', 'CREATE TABLE public.doc201_hard_copy_receipts (', '\n);')
const WRITERS = 'supabase/migrations/20261109150100_doc201_copy_writers.sql'
const HC_LOCK = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_hard_copy_lock(')
const HC_LATEST = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_hard_copy_latest(')

const E = (n) => `e5960000-0000-4000-8000-00000000000${n}`
const GEN = '96000000-0000-4000-8000-000000000001'
const ACTOR = '96000000-0000-4000-8000-0000000000ff'
const UP1 = '96000000-0000-4000-8000-0000000000a1'
const UP2 = '96000000-0000-4000-8000-0000000000a2'
const NBI = '96000000-0000-4000-8000-0000000000b1'
const DRUG = '96000000-0000-4000-8000-0000000000b2'

const fixture = `
-- as on Supabase: service_role passes row level security, so what is refused below is refused by the grants
ALTER ROLE service_role BYPASSRLS;
CREATE TABLE public.employees (id uuid PRIMARY KEY, license_expiry_date date, license_generation uuid);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text NOT NULL UNIQUE, requires_expiry boolean NOT NULL DEFAULT true);
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id), document_number text, issue_date date, expiry_date date, remarks text,
  file_path text, file_name text, file_size int, mime_type text, created_by uuid, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(),
  generation uuid, file_generation uuid, file_license_generation uuid, reminded_thresholds int[] NOT NULL DEFAULT '{}',
  guard_last_nudged_at timestamptz, pending_renewal_id uuid, UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid, submission_id uuid,
  employee_id uuid, document_type_id uuid, kind text, old_expiry date, new_expiry date, new_issue_date date, created_at timestamptz NOT NULL DEFAULT now());
-- stub of 20270322100100 (#593)
CREATE TABLE public.doc201_tracker_dates (employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id), expiry date NOT NULL, replaced_expiry date, batch_id uuid,
  marked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (employee_id, document_type_id));
CREATE FUNCTION public.resignation_letter_type_id() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
${DOC_KEYS}
${WRITER}
${WRAPPER}
${LEDGER}
${HC_LOCK}
${HC_LATEST}
`

const setup = `
INSERT INTO public.document_types (id, key) VALUES ('${NBI}', 'nbi_clearance'), ('${DRUG}', 'drug_test');
INSERT INTO public.employees (id) VALUES ('${E(1)}'), ('${E(2)}'), ('${E(3)}');
INSERT INTO public.employee_document_records (employee_id, document_type_id, document_number, issue_date, expiry_date, remarks, file_path, generation, reminded_thresholds)
VALUES ('${E(1)}', '${NBI}', 'SYN-1', '2026-01-10', '2027-01-10', 'synthetic remark', 'synthetic/scan.pdf', '${GEN}', '{60}');
`

const line = (n, sheet, app, reason = 'expiry_differs', key = 'nbi_clearance') =>
  ({ employee_id: E(n), doc_key: key, reason, sheet_expiry: sheet, sheet_original_date: '2026-03-01', app_expiry: app })
// the fixture's record (guard 1, NBI) expires 2027-01-10; nobody else has one
const paper = (n, key = 'nbi_clearance', app = n === 1 && key === 'nbi_clearance' ? '2027-01-10' : null) =>
  ({ employee_id: E(n), doc_key: key, app_expiry: app })
// `seen` = what that upload's preview read: by default the latest sync, as a file picked just now
const LATEST = '(SELECT COALESCE(max(id), 0) FROM public.doc201_sheet_check_syncs)'
const sync = (upload, rows, scope, seen = LATEST) =>
  `SELECT public.doc201_sheet_checks_sync('${upload}', '${JSON.stringify(rows)}', '${JSON.stringify(scope)}', '${ACTOR}', ${seen})`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const counts = (call, want, msg) => assert(`(${call}) = '${JSON.stringify({ status: 'ok', ...want })}'::jsonb`, msg)

const LINE = `(SELECT id FROM public.doc201_sheet_checks WHERE employee_id = '${E(1)}' AND closed_at IS NULL)`
const accept = (gen, sheet = '2027-03-01') => `public.doc201_sheet_check_accept(${LINE}, '${gen}', '${sheet}', '${ACTOR}')`
const sqlDate = (d) => (d === null ? 'NULL::date' : `'${d}'`)
const keepApp = (sheet = '2027-03-01', app = '2027-01-10', actor = ACTOR) =>
  `public.doc201_sheet_check_keep_app(${LINE}, ${sqlDate(sheet)}, ${sqlDate(app)}, '${actor}')`
const keep = keepApp()
const OTHER = '96000000-0000-4000-8000-0000000000fe'
const editApp = (date) => `UPDATE public.employee_document_records SET expiry_date = '${date}' WHERE employee_id = '${E(1)}';`
const syncs = '(SELECT count(*) FROM public.doc201_sheet_check_syncs)'
const status = (call, want, msg) => assert(`(${call}) ->> 'status' = '${want}'`, msg)
const lineOf = (n, col) => `(SELECT ${col} FROM public.doc201_sheet_checks WHERE employee_id = '${E(n)}' ORDER BY id DESC LIMIT 1)`
const record = (col) => `(SELECT ${col} FROM public.employee_document_records WHERE employee_id = '${E(1)}')`
const marks = `(SELECT count(*) FROM public.doc201_tracker_dates)`
const seed = `${sync(UP1, [line(1, '2027-03-01', '2027-01-10')], [paper(1)])};`
// the original of guard 1's NBI, marked received for the record version `gen`
const received = (gen) => `INSERT INTO public.doc201_hard_copy_receipts
  (employee_id, document_type_id, doc_key, for_record_id, for_generation, action, received_on, note, recorded_by)
  SELECT employee_id, document_type_id, 'nbi_clearance', id, '${gen}', 'received', '2026-03-02', 'synthetic note', '${OTHER}'
    FROM public.employee_document_records WHERE employee_id = '${E(1)}';`
const receipts = '(SELECT count(*) FROM public.doc201_hard_copy_receipts)'
const nothingWritten = `
${assert(`${record('expiry_date')} = '2027-01-10' AND ${record('generation')} = '${GEN}'`, 'the record must be unchanged')}
${assert(`${marks} = 0`, 'no date may be marked')}
${assert(`${lineOf(1, 'closed_at')} IS NULL`, 'the line must stay open')}
${assert(`(SELECT count(*) FROM public.employee_document_events) = 0`, 'no history entry')}`

// a session role is refused (42501) on both tables and on each of the three functions
const refused = (role) => `
SET ROLE ${role};
DO $t$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY[
    'SELECT 1 FROM public.doc201_sheet_checks',
    'DELETE FROM public.doc201_sheet_checks',
    'SELECT 1 FROM public.doc201_sheet_check_syncs',
    'DELETE FROM public.doc201_sheet_check_syncs',
    $q$SELECT public.doc201_sheet_checks_sync('${UP1}', '[]', '[]', '${ACTOR}', 0)$q$,
    $q$SELECT public.doc201_sheet_check_accept(1, '${GEN}', '2027-03-01', '${ACTOR}')$q$,
    $q$SELECT public.doc201_sheet_check_keep_app(1, '2027-03-01', '2027-01-10', '${ACTOR}')$q$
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
  fixture,
  payload: fs.readFileSync(MIG, 'utf8'),
  arms: [
    { name: 'sync: opens lines, keeps first_seen_at on a re-upload, closes what now agrees, leaves a paper outside the sheet, closes a deleted guard as gone',
      setup,
      check: `
        ${counts(sync(UP1, [line(1, '2027-03-01', '2027-01-10'), line(2, '2027-04-01', null), line(3, '2027-05-01', null, 'doubted')], [paper(1), paper(2), paper(3)]),
          { opened: 3, updated: 0, agreed: 0, gone: 0 }, 'first upload must open three lines')}
        CREATE TABLE public.seen AS SELECT id, employee_id, first_seen_at FROM public.doc201_sheet_checks;
        -- upload 2: guard 1 still differs (listed twice: the first row wins), guard 2 now agrees, guard 3 is not in the sheet
        ${counts(sync(UP2, [line(1, '2027-03-02', '2027-01-10'), line(1, '2027-09-09', '2027-01-10', 'doubted')], [paper(1), paper(2)]),
          { opened: 0, updated: 1, agreed: 1, gone: 0 }, 'second upload: one updated, one agreed')}
        ${assert(`${lineOf(1, 'sheet_expiry')} = '2027-03-02' AND ${lineOf(1, 'first_seen_at')} = (SELECT first_seen_at FROM public.seen WHERE employee_id = '${E(1)}')`, 'the line keeps first_seen_at and takes the new date')}
        ${assert(`${lineOf(2, 'closed_reason')} = 'agreed'`, 'the agreed paper closes')}
        ${assert(`${lineOf(3, 'closed_at')} IS NULL AND ${lineOf(3, 'last_seen_at')} = ${lineOf(3, 'first_seen_at')}`, 'a paper outside the sheet is left alone')}
        DELETE FROM public.employees WHERE id = '${E(3)}';
        ${counts(sync(UP2, [line(1, '2027-03-02', '2027-01-10')], [paper(1)]), { opened: 0, updated: 0, agreed: 0, gone: 1 }, 'a deleted guard must not block and closes as gone')}`,
      expect: 'pass' },

    { name: 'sync: a second identical sync changes nothing',
      setup,
      check: `
        ${seed}
        SELECT ${keep};
        CREATE TABLE public.before AS SELECT * FROM public.doc201_sheet_checks;
        SELECT pg_sleep(0.05);
        ${counts(sync(UP1, [line(1, '2027-03-01', '2027-01-10')], [paper(1)]), { opened: 0, updated: 0, agreed: 0, gone: 0 }, 'a replay must report nothing')}
        ${assert(`NOT EXISTS (SELECT * FROM public.doc201_sheet_checks EXCEPT SELECT * FROM public.before) AND (SELECT count(*) FROM public.doc201_sheet_checks) = 1`, 'a replay must change no row')}`,
      expect: 'pass' },

    { name: 'sync: an upload previewed before another one synced writes nothing; a retry of the latest upload is accepted',
      setup,
      check: `
        ${sync(UP1, [line(1, '2027-03-01', '2027-01-10')], [paper(1)], 0)};
        -- its response was lost and it is sent again, still the latest
        ${counts(sync(UP1, [line(1, '2027-03-01', '2027-01-10')], [paper(1)], 0), { opened: 0, updated: 0, agreed: 0, gone: 0 }, 'a retry of the latest upload')}
        ${sync(UP2, [line(1, '2027-04-01', '2027-01-10')], [paper(1)])};
        CREATE TABLE public.before AS SELECT * FROM public.doc201_sheet_checks;
        ${status(sync(UP1, [], [paper(1)], 0), 'superseded', 'an older agreeing upload must not close the newer line')}
        ${status(sync(UP1, [line(1, '2027-03-01', '2027-01-10')], [paper(1)], 'NULL'), 'superseded', 'nor replace its date, also when the preview read nothing')}
        ${assert(`NOT EXISTS (SELECT * FROM public.doc201_sheet_checks EXCEPT SELECT * FROM public.before)`, 'the newer line is untouched')}
        ${assert(`${syncs} = 3`, 'a superseded upload is not recorded')}`,
      expect: 'pass' },

    { name: 'sync: a paper it would close was edited after the upload read it: nothing is written, and a fresh plan updates or closes its line',
      setup,
      check: `
        ${sync(UP1, [line(1, '2027-03-01', '2027-01-10'), line(2, '2027-03-01', null)], [paper(1), paper(2)])};
        -- the upload read 04-01 for guard 1 (agreeing with its sheet), then the record was edited; guard 2 has no record either way
        ${editApp('2027-05-01')}
        CREATE TABLE public.before AS SELECT * FROM public.doc201_sheet_checks;
        ${status(sync(UP2, [line(3, '2027-06-01', null)], [paper(1, 'nbi_clearance', '2027-04-01'), paper(2), paper(3)]), 'moved', 'the edited record must answer moved')}
        ${assert(`NOT EXISTS (SELECT * FROM public.doc201_sheet_checks EXCEPT SELECT * FROM public.before) AND (SELECT count(*) FROM public.doc201_sheet_checks) = 2 AND ${syncs} = 1`, 'a moved sync writes nothing')}
        ${counts(sync(UP2, [line(1, '2027-04-01', '2027-05-01')], [paper(1, 'nbi_clearance', '2027-05-01'), paper(2)]), { opened: 0, updated: 1, agreed: 1, gone: 0 }, 'planned again: one updated, one agreed')}
        ${assert(`${lineOf(1, 'closed_at')} IS NULL AND ${lineOf(1, 'sheet_expiry')} = '2027-04-01' AND ${lineOf(2, 'closed_reason')} = 'agreed'`, 'the line takes the latest sheet date')}
        ${editApp('2027-04-01')}
        ${counts(sync(UP2, [], [paper(1, 'nbi_clearance', '2027-04-01')]), { opened: 0, updated: 0, agreed: 1, gone: 0 }, 'it closes once the dates agree')}`,
      expect: 'pass' },

    { name: 'sync: a paper with no open line was edited after the upload read it (an accept in between): moved, and a fresh plan lists it',
      setup,
      check: `
        ${seed}
        -- the next upload's sheet and the app both say 01-10; before it syncs, someone accepts 03-01 from the old line
        ${status(accept(GEN), 'ok', 'accept must succeed')}
        ${status(sync(UP2, [], [paper(1)]), 'moved', 'the accepted record must answer moved')}
        ${assert(`${syncs} = 1 AND (SELECT count(*) FROM public.doc201_sheet_checks) = 1 AND ${lineOf(1, 'closed_reason')} = 'sheet_right'`, 'a moved sync writes nothing')}
        ${counts(sync(UP2, [line(1, '2027-01-10', '2027-03-01')], [paper(1, 'nbi_clearance', '2027-03-01')]), { opened: 1, updated: 0, agreed: 0, gone: 0 }, 'planned again: the disagreement is listed')}
        ${assert(`${lineOf(1, 'closed_at')} IS NULL AND ${lineOf(1, 'sheet_expiry')} = '2027-01-10'`, 'an open line holds the latest sheet date')}
        -- a listed paper the plan could not match to the app has no app date: not compared, or every retry would answer moved
        ${counts(sync(UP2, [line(1, '2027-01-10', null, 'name_differs')], [paper(1, 'nbi_clearance', null)]), { opened: 0, updated: 1, agreed: 0, gone: 0 }, 'a listed paper is not compared with its record')}`,
      expect: 'pass' },

    { name: '"the app is right": only about the two dates shown, and it records that app date, so the next upload keeps it',
      setup,
      check: `
        ${seed}
        ${status(keepApp('2027-04-01'), 'sheet_moved', 'a sheet date that is not the line date')}
        ${editApp('2027-02-01')}
        ${status(keep, 'stale', 'an app date that moved since it was shown')}
        ${assert(`${lineOf(1, 'decision')} IS NULL AND ${lineOf(1, 'app_expiry')} = '2027-01-10'`, 'a refused answer writes nothing')}
        ${status(keepApp('2027-03-01', '2027-02-01'), 'ok', 'the dates shown')}
        ${assert(`${lineOf(1, 'app_expiry')} = '2027-02-01'`, 'the line takes the app date the answer was about')}
        ${status(keepApp('2027-03-01', '2027-02-01', OTHER), 'ok', 'a repeat')}
        ${assert(`${lineOf(1, 'decided_by')} = '${ACTOR}'`, 'a repeat keeps the first decider')}
        ${sync(UP2, [line(1, '2027-03-01', '2027-02-01')], [paper(1, 'nbi_clearance', '2027-02-01')])};
        ${assert(`${lineOf(1, 'decision')} = 'app_right'`, 'the next upload of the same two dates does not ask again')}
        ${editApp('2027-02-15')}
        ${status(keepApp('2027-03-01', '2027-02-15', OTHER), 'ok', 'an answer about a new app date')}
        ${assert(`${lineOf(1, 'decided_by')} = '${OTHER}' AND ${lineOf(1, 'app_expiry')} = '2027-02-15'`, 'is recorded with its own decider')}`,
      expect: 'pass' },

    { name: '"the app is right": the line stays open; a re-upload keeps the decision until the sheet date or the app date changes',
      setup,
      check: `
        ${seed}
        ${status(keep, 'ok', 'keep_app must succeed')}
        ${assert(`${lineOf(1, 'decision')} = 'app_right' AND ${lineOf(1, 'closed_at')} IS NULL`, 'the decision is recorded on an open line')}
        ${sync(UP2, [line(1, '2027-03-01', '2027-01-10')], [paper(1)])};
        ${assert(`${lineOf(1, 'decision')} = 'app_right'`, 'same dates keep the decision')}
        ${sync(UP1, [line(1, '2027-03-05', '2027-01-10')], [paper(1)])};
        ${assert(`${lineOf(1, 'decision')} IS NULL AND ${lineOf(1, 'decided_by')} IS NULL`, 'a new sheet date clears the decision')}`,
      expect: 'pass' },

    { name: 'accept: the sheet date, the history entry, the tracker mark and the close are written together; the rest of the record is kept',
      setup,
      check: `
        ${seed}
        ${status(accept(GEN), 'ok', 'accept must succeed')}
        ${assert(`${record('expiry_date')} = '2027-03-01' AND ${record('generation')} <> '${GEN}' AND ${record('reminded_thresholds')} = '{}'`, 'the record takes the sheet date, a new version and fresh reminders')}
        ${assert(`${record('document_number')} = 'SYN-1' AND ${record('issue_date')} = '2026-01-10' AND ${record('remarks')} = 'synthetic remark' AND ${record('file_path')} = 'synthetic/scan.pdf'`, 'number, issue date, remarks and scan are kept')}
        ${assert(`(SELECT count(*) FROM public.employee_document_events WHERE kind = 'manual_edit' AND old_expiry = '2027-01-10' AND new_expiry = '2027-03-01') = 1`, 'one history entry')}
        ${assert(`(SELECT count(*) FROM public.doc201_tracker_dates WHERE employee_id = '${E(1)}' AND expiry = '2027-03-01' AND replaced_expiry = '2027-01-10' AND batch_id IS NULL) = 1`, 'the date is marked')}
        ${assert(`${lineOf(1, 'closed_reason')} = 'sheet_right' AND ${lineOf(1, 'decided_by')} = '${ACTOR}'`, 'the line closes')}
        ${status(`public.doc201_sheet_check_accept((SELECT id FROM public.doc201_sheet_checks), '${GEN}', '2027-03-01', '${ACTOR}')`, 'closed', 'a repeat finds the line closed')}
        ${assert(`(SELECT count(*) FROM public.employee_document_events) = 1`, 'a repeat writes nothing')}`,
      expect: 'pass' },

    { name: 'accept: a stale version writes none of the three',
      setup,
      check: `
        ${seed}
        ${status(accept('96000000-0000-4000-8000-000000000009'), 'stale', 'a moved version must answer stale')}
        ${nothingWritten}`,
      expect: 'pass' },

    { name: 'accept: a current received receipt is kept for the new record version',
      setup: setup + received(GEN),
      check: `
        ${seed}
        ${status(accept(GEN), 'ok', 'accept must succeed')}
        ${assert(`(SELECT (l.action, l.received_on, l.note, l.recorded_by) = ('received', '2026-03-02'::date, 'synthetic note', '${OTHER}'::uuid) AND l.for_generation = ${record('generation')} AND l.for_generation <> '${GEN}' FROM public.doc201_hard_copy_latest('${E(1)}', 'nbi_clearance') l)`, 'the receipt counts for the new version')}
        ${assert(`(SELECT n.for_record_id = ${record('id')} FROM public.doc201_hard_copy_receipts n JOIN public.doc201_hard_copy_receipts o ON o.id = n.carried_from_id WHERE o.for_generation = '${GEN}') AND ${receipts} = 2`, 'one new row, carried from the old one')}`,
      expect: 'pass' },

    { name: 'accept: a cleared receipt is not carried',
      setup: setup + received(GEN) + `
        INSERT INTO public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, clears_id, recorded_by)
          SELECT employee_id, document_type_id, doc_key, for_generation, 'cleared', id, '${ACTOR}' FROM public.doc201_hard_copy_receipts;`,
      check: `
        ${seed}
        ${status(accept(GEN), 'ok', 'accept must succeed')}
        ${assert(`${receipts} = 2`, 'no new row')}`,
      expect: 'pass' },

    { name: 'accept: a receipt of an older record version is not carried',
      setup: setup + received('96000000-0000-4000-8000-000000000008'),
      check: `
        ${seed}
        ${status(accept(GEN), 'ok', 'accept must succeed')}
        ${assert(`${receipts} = 1`, 'no new row')}`,
      expect: 'pass' },

    { name: 'accept: a stale accept adds no receipt',
      setup: setup + received(GEN),
      check: `
        ${seed}
        UPDATE public.employee_document_records SET generation = '96000000-0000-4000-8000-000000000007';
        ${status(accept(GEN), 'stale', 'a moved version must answer stale')}
        ${assert(`${receipts} = 1`, 'no new row')}`,
      expect: 'pass' },

    { name: 'accept: a sheet date replaced by a newer upload since the list was shown is not written',
      setup,
      check: `
        ${seed}
        ${sync(UP2, [line(1, '2027-04-01', '2027-01-10')], [paper(1)])};
        ${status(accept(GEN, '2027-03-01'), 'sheet_moved', 'the date shown is no longer the line date')}
        ${nothingWritten}`,
      expect: 'pass' },

    { name: 'accept: a mark that fails rolls the record write back',
      setup,
      inject: `ALTER TABLE public.doc201_tracker_dates ADD CONSTRAINT sabotage CHECK (false);`,
      check: `
        ${seed}
        DO $t$ BEGIN PERFORM ${accept(GEN)}; RAISE EXCEPTION 'the sabotaged mark did not fail'; EXCEPTION WHEN check_violation THEN NULL; END $t$;
        ${nothingWritten}`,
      expect: 'pass' },

    { name: 'accept: a sheet date on or before the issue date of the record is not written',
      setup,
      check: `
        ${sync(UP1, [line(1, '2026-01-10', '2027-01-10')], [paper(1)])};
        ${status(accept(GEN, '2026-01-10'), 'not_allowed', 'the document would expire the day it was issued')}
        ${nothingWritten}`,
      expect: 'pass' },

    { name: 'accept: a line with any other reason is not allowed, whatever the dates',
      setup,
      check: `
        ${sync(UP1, [line(1, '2027-03-01', '2027-01-10', 'verify_expiry')], [paper(1)])};
        ${status(accept(GEN), 'not_allowed', 'only expiry_differs takes the sheet date')}
        ${nothingWritten}`,
      expect: 'pass' },

    { name: 'grants: anon is refused on both tables and all three functions', setup, check: refused('anon'), expect: 'pass' },
    { name: 'grants: authenticated is refused on both tables and all three functions', setup, check: refused('authenticated'), expect: 'pass' },
    { name: 'grants: service_role runs all three functions and reads both tables',
      setup,
      check: `
        SET ROLE service_role;
        ${seed}
        ${status(keep, 'ok', 'service_role keep_app')}
        ${status(accept(GEN), 'ok', 'service_role accept')}
        ${assert(`(SELECT count(*) FROM public.doc201_sheet_checks) = 1 AND ${syncs} = 1`, 'service_role reads both tables')}
        RESET ROLE;`,
      expect: 'pass' },
  ],
}
