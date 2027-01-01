// scripts/sql-arms/20270411200000-doc201-sheet-date-apply.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// One upload of HR's tracker sheet loads its new expiry dates (migration 20270411200000_doc201_sheet_date_apply.sql, #595):
// what doc201_sheet_date_apply writes, what it refuses, who may call it and, in two sessions, what waits for it; and the same for
// doc201_sheet_original_receive, the upload's receipt of an original, after which that upload writes no more dates.
//
// THE REAL CODE, as 20270326100000-doc201-sheet-checks.mjs takes it. The payload is the whole migration. The record write goes
// through the REAL wrapper (20270108100300) and the REAL writer (20270227100200) under the REAL version trigger function
// (20261109150000), and doc201_doc_keys() is the real one (20270228090000), all sliced from their files, as are the To check
// and sync tables (20270326100000), the receipt ledger table (20261109150000) and the receipt writer with its lock, latest-row,
// current-version and stub functions (20261109150100). The
// fixture holds the other tables with the columns those paths touch, a resignation_letter_type_id() that finds no letter and a
// stub of doc201_tracker_dates (20270322100100).
import fs from 'node:fs'

const MIG = 'supabase/migrations/20270411200000_doc201_sheet_date_apply.sql'
const slice = (file, head, close = '\n$$;') => {
  const sql = fs.readFileSync(file, 'utf8')
  const start = sql.indexOf(head)
  const end = sql.indexOf(close, start) + close.length
  if (start < 0 || end < start) throw new Error(`${head} was not found in ${file}`)
  return sql.slice(start, end)
}
const COPY_TABLES = 'supabase/migrations/20261109150000_doc201_copy_tables.sql'
const WRITERS = 'supabase/migrations/20261109150100_doc201_copy_writers.sql'
const WRITER = slice('supabase/migrations/20270227100200_doc201_marker_leftovers.sql', 'CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(p jsonb)')
const WRAPPER = slice('supabase/migrations/20270108100300_resignation_filing.sql', 'CREATE OR REPLACE FUNCTION public.doc201_manual_record_write_as(p jsonb, p_actor uuid)')
const DOC_KEYS = slice('supabase/migrations/20270228090000_doc201_training_certificate.sql', 'CREATE OR REPLACE FUNCTION public.doc201_doc_keys()')
const CHECKS = slice('supabase/migrations/20270326100000_doc201_sheet_checks.sql', 'CREATE TABLE IF NOT EXISTS public.doc201_sheet_checks (', '\n);')
const SYNCS = slice('supabase/migrations/20270326100000_doc201_sheet_checks.sql', 'CREATE TABLE IF NOT EXISTS public.doc201_sheet_check_syncs (', '\n);')
const STAMP = slice(COPY_TABLES, 'CREATE OR REPLACE FUNCTION public.edr_stamp_generation()')
const LEDGER = slice(COPY_TABLES, 'CREATE TABLE public.doc201_hard_copy_receipts (', '\n);')
const HC_LOCK = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_hard_copy_lock(')
const HC_LATEST = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_hard_copy_latest(')
const STUB = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_is_pending_stub(')
const HC_CURRENT = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_hard_copy_current(')
const HC_WRITER = slice(WRITERS, 'CREATE OR REPLACE FUNCTION public.doc201_record_hard_copy(')

const E = (n) => `e5950000-0000-4000-8000-00000000000${n}`
const GEN = '95000000-0000-4000-8000-000000000001'
const ACTOR = '95000000-0000-4000-8000-0000000000ff'
const OTHER = '95000000-0000-4000-8000-0000000000fe'
const NBI = '95000000-0000-4000-8000-0000000000b1'
const DRUG = '95000000-0000-4000-8000-0000000000b2'
const IMPORT = '95000000-0000-4000-8000-0000000000c1'
const IMPORT_2 = '95000000-0000-4000-8000-0000000000c2'
const GEN_2 = '95000000-0000-4000-8000-000000000003'

const fixture = `
-- as on Supabase: service_role passes row level security, so what is refused below is refused by the grants
ALTER ROLE service_role BYPASSRLS;
CREATE TABLE public.employees (id uuid PRIMARY KEY, status text, license_expiry_date date, license_generation uuid);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text NOT NULL UNIQUE, requires_expiry boolean NOT NULL DEFAULT true);
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id), document_number text, issue_date date, expiry_date date, remarks text,
  file_path text, file_name text, file_size int, mime_type text, created_by uuid, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(),
  generation uuid NOT NULL DEFAULT gen_random_uuid(), file_generation uuid, file_license_generation uuid,
  reminded_thresholds int[] NOT NULL DEFAULT '{}', guard_last_nudged_at timestamptz, pending_renewal_id uuid, UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid, submission_id uuid,
  employee_id uuid, document_type_id uuid, kind text, old_expiry date, new_expiry date, new_issue_date date, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.doc201_renewal_submissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE, document_type_id uuid NOT NULL, status text NOT NULL, proposed_expiry date NOT NULL, approved_expiry date, claim_id uuid, decided_at timestamptz);
-- stub of 20270322100100 (#593)
CREATE TABLE public.doc201_tracker_dates (employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id), expiry date NOT NULL, replaced_expiry date, batch_id uuid,
  marked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (employee_id, document_type_id));
CREATE TABLE public.profiles (id uuid PRIMARY KEY);
INSERT INTO public.profiles (id) VALUES ('${ACTOR}');
CREATE FUNCTION public.resignation_letter_type_id() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
${STAMP}
CREATE TRIGGER trg_edr_generation BEFORE INSERT OR UPDATE OF expiry_date, document_type_id, issue_date, file_path, generation, file_generation
  ON public.employee_document_records FOR EACH ROW EXECUTE FUNCTION public.edr_stamp_generation();
${DOC_KEYS}
${WRITER}
${WRAPPER}
${CHECKS}
${SYNCS}
${LEDGER}
${HC_LOCK}
${HC_LATEST}
${STUB}
${HC_CURRENT}
${HC_WRITER}
-- as on Supabase: a new public table is born with every privilege, so only the migration's own REVOKE closes what it creates
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
`

// guard 1 has an NBI clearance (issued 2026-01-10, expires 2027-01-10, a scan); guard 2 has none
const setup = `
INSERT INTO public.document_types (id, key) VALUES ('${NBI}', 'nbi_clearance'), ('${DRUG}', 'drug_test');
INSERT INTO public.employees (id, status) VALUES ('${E(1)}', 'deployed'), ('${E(2)}', 'deployed');
INSERT INTO public.employee_document_records (employee_id, document_type_id, document_number, issue_date, expiry_date, remarks, file_path, generation, reminded_thresholds)
VALUES ('${E(1)}', '${NBI}', 'SYN-1', '2026-01-10', '2027-01-10', 'synthetic remark', 'synthetic/scan.pdf', '${GEN}', '{60}');
`

const sqlValue = (v) => (v === null ? 'NULL' : `'${v}'`)
const apply = ({ guard = 1, key = 'nbi_clearance', generation = GEN, expiry = '2027-01-10', sheet = '2027-03-01', tiers = '{}', seen = 0, importId = IMPORT } = {}) =>
  `public.doc201_sheet_date_apply('${E(guard)}', '${key}', ${sqlValue(generation)}, ${sqlValue(expiry)}, '${sheet}', '${tiers}', '${ACTOR}', '${importId}', ${sqlValue(seen)})`
const receive = ({ guard = 1, generation = GEN, seen = 0 } = {}) =>
  `public.doc201_sheet_original_receive('${E(guard)}', 'nbi_clearance', '2026-03-02', 'synthetic note', '${generation}', '2026-12-29', '${ACTOR}', '${IMPORT}', ${sqlValue(seen)})`
const synced = (importId) => `INSERT INTO public.doc201_sheet_check_syncs (import_id, actor) VALUES ('${importId}', '${ACTOR}');`
const noRecord = { guard: 2, generation: null, expiry: null }
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const status = (call, want, msg) => assert(`(${call}) ->> 'status' = '${want}'`, msg)
const record = (col, n = 1) => `(SELECT ${col} FROM public.employee_document_records WHERE employee_id = '${E(n)}')`
const events = '(SELECT count(*) FROM public.employee_document_events)'
const marks = '(SELECT count(*) FROM public.doc201_tracker_dates)'
const receipts = '(SELECT count(*) FROM public.doc201_hard_copy_receipts)'
const nothingWritten = `
${assert(`${record('expiry_date')} = '2027-01-10' AND ${record('generation')} = '${GEN}' AND ${record('reminded_thresholds')} = '{60}'`, 'the record must be unchanged')}
${assert(`(SELECT count(*) FROM public.employee_document_records) = 1 AND ${events} = 0 AND ${marks} = 0`, 'no record, history entry or mark')}`
const openLine = (sheet, app, decision) => `INSERT INTO public.doc201_sheet_checks
  (employee_id, document_type_id, doc_key, reason, sheet_expiry, app_expiry, import_id, decision)
  VALUES ('${E(1)}', '${NBI}', 'nbi_clearance', 'expiry_differs', '${sheet}', '${app}', '${OTHER}', ${sqlValue(decision)});`
const approval = (proposed, approved, decidedAt) => `INSERT INTO public.doc201_renewal_submissions
  (employee_id, document_type_id, status, proposed_expiry, approved_expiry, decided_at)
  VALUES ('${E(1)}', '${NBI}', 'approved', '${proposed}', ${sqlValue(approved)}, '${decidedAt}');`
// the original of guard 1's NBI, marked received for the record version GEN
const received = `INSERT INTO public.doc201_hard_copy_receipts
  (employee_id, document_type_id, doc_key, for_record_id, for_generation, action, received_on, note, recorded_by)
  SELECT employee_id, document_type_id, 'nbi_clearance', id, '${GEN}', 'received', '2026-03-02', 'synthetic note', '${OTHER}'
    FROM public.employee_document_records WHERE employee_id = '${E(1)}';`
// and that receipt undone again
const undone = `INSERT INTO public.doc201_hard_copy_receipts
  (employee_id, document_type_id, doc_key, for_record_id, for_generation, action, clears_id, recorded_by)
  SELECT employee_id, document_type_id, doc_key, for_record_id, for_generation, 'cleared', id, '${OTHER}'
    FROM public.doc201_hard_copy_receipts;`
const NEWER = '95000000-0000-4000-8000-000000000002'
const stillReceived = assert(
  `(SELECT (l.action, l.received_on, l.note, l.recorded_by) = ('received', '2026-03-02'::date, 'synthetic note', '${OTHER}'::uuid)
          AND l.for_generation = ${record('generation')} AND l.for_generation <> '${GEN}'
     FROM public.doc201_hard_copy_latest('${E(1)}', 'nbi_clearance') l) AND ${receipts} = 2`,
  'the receipt counts for the new version, one new row')

// the statuses the preview treats as left (EMPLOYEE_INACTIVE_STATUSES in lib/employee-statuses.ts)
const LEFT = ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']

// a second paper of the same upload: guard 2's NBI clearance, with no date to change
const paperB = `INSERT INTO public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date, generation)
  VALUES ('${E(2)}', '${NBI}', '2026-01-10', '2027-01-10', '${GEN_2}');`
const tableRefused = (role, sql) => `
SET ROLE ${role};
DO $t$
BEGIN
  ${sql};
  RAISE EXCEPTION '${role} was not refused';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $t$;
RESET ROLE;`
const READ_STARTS = 'PERFORM 1 FROM public.doc201_sheet_upload_originals'
const WRITE_STARTS = `INSERT INTO public.doc201_sheet_upload_originals (import_id, actor) VALUES ('${IMPORT_2}', '${ACTOR}')`
const DELETE_STARTS = 'DELETE FROM public.doc201_sheet_upload_originals'

// Two sessions. s1 keeps its transaction open until s2 is seen waiting for it; s2 starts its write only once s1 holds the
// advisory key that says "my locks are taken".
const HOLDING = 595001
const waitForS2 = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.02);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never waited for s1';
END $w$;`
const afterS1 = (sql) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND objid = ${HOLDING}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took its locks';
END $g$;
${sql}`
const applyThenHold = `BEGIN; ${status(apply(), 'ok', 'apply must succeed')} SELECT pg_advisory_xact_lock(${HOLDING}); ${waitForS2} COMMIT;`
// s1 stays open until the record s2 creates is committed: it never is when s2 has to wait for s1
const waitForRecord2 = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..300 LOOP
    IF EXISTS (SELECT 1 FROM public.employee_document_records WHERE employee_id = '${E(2)}') THEN RETURN; END IF;
    PERFORM pg_sleep(0.02);
  END LOOP;
  RAISE EXCEPTION 's2 did not finish while s1 was still open';
END $w$;`

const refused = (role, call = apply()) => `
SET ROLE ${role};
DO $t$
BEGIN
  PERFORM ${call};
  RAISE EXCEPTION '${role} was not refused';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $t$;
RESET ROLE;
${nothingWritten}
${assert(`${receipts} = 0`, 'no receipt')}`

// called from a transaction that keeps one snapshot: refused with the function's own isolation error, and nothing is written
const isolationRefused = (fn, call) => `
BEGIN ISOLATION LEVEL REPEATABLE READ;
DO $t$
BEGIN
  PERFORM ${call};
  RAISE EXCEPTION '${fn} was not refused under REPEATABLE READ';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> '${fn}_isolation' THEN RAISE; END IF;
END $t$;
COMMIT;
${nothingWritten}
${assert(`${receipts} = 0 AND (SELECT count(*) FROM public.doc201_sheet_upload_originals) = 0`, 'no receipt, and the upload keeps its dates open')}`

export default {
  fixture,
  payload: fs.readFileSync(MIG, 'utf8'),
  arms: [
    // Failure caught: the new date is written without its history entry or tracker mark, floods reminders, or drops the scan.
    { name: 'update: the sheet date, history, tracker mark and reminder tiers are written; number, issue date, remarks and scan are kept',
      setup,
      check: `
        ${openLine('2027-03-01', '2027-01-10', null)}
        ${status(apply({ tiers: '{60,30}' }), 'ok', 'apply must succeed')}
        ${assert(`${record('expiry_date')} = '2027-03-01' AND ${record('generation')} <> '${GEN}' AND ${record('reminded_thresholds')} = '{60,30}'`, 'the record takes the sheet date, a new version and the crossed tiers')}
        ${assert(`${record('document_number')} = 'SYN-1' AND ${record('issue_date')} = '2026-01-10' AND ${record('remarks')} = 'synthetic remark' AND ${record('file_path')} = 'synthetic/scan.pdf' AND ${record('updated_by')} = '${ACTOR}'`, 'the rest is kept')}
        ${assert(`(SELECT count(*) FROM public.employee_document_events WHERE kind = 'manual_edit' AND old_expiry = '2027-01-10' AND new_expiry = '2027-03-01') = 1`, 'one history entry')}
        ${assert(`(SELECT count(*) FROM public.doc201_tracker_dates WHERE employee_id = '${E(1)}' AND expiry = '2027-03-01' AND replaced_expiry = '2027-01-10' AND batch_id IS NULL) = 1`, 'the date is marked')}
        ${assert(`(SELECT closed_at IS NULL FROM public.doc201_sheet_checks)`, 'the To check line is left to the sync')}
        ${assert(`${receipts} = 0`, 'no receipt for a paper that had none')}`,
      expect: 'pass' },

    // Failure caught: a paper the app does not hold cannot take the sheet date, or is created without its history or tiers.
    { name: 'insert: a guard with no record gets one, with history, tracker mark and reminder tiers',
      setup,
      check: `
        ${status(apply({ ...noRecord, tiers: '{-1}', sheet: '2026-06-01' }), 'ok', 'apply must succeed')}
        ${assert(`${record('expiry_date', 2)} = '2026-06-01' AND ${record('reminded_thresholds', 2)} = '{-1}' AND ${record('created_by', 2)} = '${ACTOR}' AND ${record('updated_by', 2)} = '${ACTOR}' AND ${record('file_path', 2)} IS NULL`, 'the record is created, with no file')}
        ${assert(`(SELECT count(*) FROM public.employee_document_events WHERE kind = 'manual_edit' AND old_expiry IS NULL AND new_expiry = '2026-06-01') = 1`, 'one history entry')}
        ${assert(`(SELECT count(*) FROM public.doc201_tracker_dates WHERE employee_id = '${E(2)}' AND expiry = '2026-06-01' AND replaced_expiry IS NULL) = 1`, 'the date is marked')}`,
      expect: 'pass' },

    // Failure caught: the upload cannot tell the version it made from a later replacement, and marks a paper nobody saw.
    { name: 'ok answers the version the write made, for an update and for a new record',
      setup,
      check: `
        CREATE TABLE public.answer AS SELECT 1 AS guard, ${apply()} AS a;
        INSERT INTO public.answer SELECT 2, ${apply(noRecord)};
        ${assert(`(SELECT a ->> 'generation' FROM public.answer WHERE guard = 1) = ${record('generation')}::text AND ${record('generation')} <> '${GEN}'`, 'the new version of the updated record')}
        ${assert(`(SELECT a ->> 'generation' FROM public.answer WHERE guard = 2) = ${record('generation', 2)}::text`, 'the version of the new record')}`,
      expect: 'pass' },

    // Failure caught: changing the date silently un-receives an original HR holds.
    { name: 'a received original stays received after its date changes',
      setup: setup + received,
      check: `
        ${status(apply(), 'ok', 'apply must succeed')}
        ${stillReceived}`,
      expect: 'pass' },
    { name: 'a received original stays received when the new date is already past',
      setup: setup + received,
      check: `
        ${status(apply({ sheet: '2026-02-01', tiers: '{-1}' }), 'ok', 'apply must succeed')}
        ${stillReceived}`,
      expect: 'pass' },

    // Failure caught: a retry after a lost answer writes a second history entry, or reports the saved date as changed by someone.
    { name: 'a repeat of a call that landed answers already and writes nothing',
      setup: setup + received,
      check: `
        ${status(apply(), 'ok', 'apply must succeed')}
        CREATE TABLE public.before AS SELECT * FROM public.employee_document_records;
        ${assert(`(${apply()}) = '{"status":"already"}'::jsonb`, 'the same call again, with the old version: already, and no version to mark')}
        ${assert(`NOT EXISTS (SELECT * FROM public.employee_document_records EXCEPT SELECT * FROM public.before) AND ${events} = 1 AND ${receipts} = 2 AND ${marks} = 1`, 'a repeat writes nothing')}`,
      expect: 'pass' },

    // Failure caught: a date edited after the preview is overwritten.
    { name: 'a record that moved since the preview answers stale and writes nothing',
      setup,
      check: `
        ${status(apply({ generation: '95000000-0000-4000-8000-000000000009' }), 'stale', 'another version')}
        ${status(apply({ expiry: '2027-01-09' }), 'stale', 'another date')}
        ${status(apply({ generation: null, expiry: null }), 'stale', 'a record the preview did not see')}
        ${status(apply({ ...noRecord, generation: GEN }), 'stale', 'a record that is gone')}
        ${status(apply({ ...noRecord, guard: 3 }), 'stale', 'a guard that is gone')}
        ${nothingWritten}`,
      expect: 'pass' },

    // Failure caught: a preview left open while a newer upload was saved puts the older sheet's date back.
    { name: 'another upload synced since the preview: superseded, nothing written',
      setup: setup + synced(OTHER),
      check: `
        ${status(apply(), 'superseded', 'synced after a preview that saw none')}
        ${status(apply({ seen: null }), 'superseded', 'a preview that could not read the syncs')}
        ${nothingWritten}`,
      expect: 'pass' },
    // Failure caught: a retry of this upload is refused because of its own sync, or of one the preview already saw.
    { name: 'a sync seen at the preview and this upload\'s own sync are allowed',
      setup: setup + synced(OTHER) + synced(IMPORT),
      check: `
        ${status(apply({ seen: 1 }), 'ok', 'apply must succeed')}`,
      expect: 'pass' },

    // Failure caught: an upload marks an original received although a newer upload was saved, one that may have withdrawn it.
    { name: 'receipt: another upload synced since the preview: superseded, no row written',
      setup: setup + synced(OTHER),
      check: `
        ${status(receive(), 'superseded', 'synced after a preview that saw none')}
        ${status(receive({ seen: null }), 'superseded', 'a preview that could not read the syncs')}
        ${assert(`${receipts} = 0`, 'no receipt')}`,
      expect: 'pass' },
    { name: 'receipt: written after a sync seen at the preview and this upload\'s own sync',
      setup: setup + synced(OTHER) + synced(IMPORT),
      check: `
        ${status(receive({ seen: 1 }), 'ok', 'the receipt must be written')}
        ${assert(`(SELECT (l.action, l.received_on, l.note, l.recorded_by, l.for_generation) = ('received', '2026-03-02'::date, 'synthetic note', '${ACTOR}'::uuid, '${GEN}'::uuid)
             FROM public.doc201_hard_copy_latest('${E(1)}', 'nbi_clearance') l) AND ${receipts} = 1`, 'one received row for this version')}
        ${status(receive({ seen: 1 }), 'stale', 'a repeat finds the receipt and writes nothing')}
        ${assert(`${receipts} = 1`, 'still one row')}`,
      expect: 'pass' },

    // Failure caught: a guard who left after the preview still gets an original marked received.
    { name: 'receipt: a guard who has left since the preview answers stale, no row written',
      setup,
      check: `
        ${LEFT.map((s) => `UPDATE public.employees SET status = '${s}';
        ${status(receive(), 'stale', s)}`).join('\n')}
        ${assert(`${receipts} = 0`, 'no receipt')}`,
      expect: 'pass' },
    // Failure caught: HR receives a paper and undoes it while the preview is open, and the upload marks it received again.
    { name: 'receipt: one entered and undone since the preview stays undone',
      setup: setup + received + undone,
      check: `
        ${status(receive(), 'stale', 'undone for this version')}
        ${assert(`${receipts} = 2`, 'no new row')}`,
      expect: 'pass' },
    // Failure caught: one undo blocks the upload from ever marking a later version of the paper.
    { name: 'receipt: an undo of an older version does not block the new one',
      setup: setup + received + undone,
      check: `
        UPDATE public.employee_document_records SET generation = '${NEWER}';
        ${status(receive({ generation: NEWER }), 'ok', 'the new version takes a receipt')}
        ${assert(`${receipts} = 3`, 'one new row')}`,
      expect: 'pass' },

    // Failure caught: an old call replayed with a made-up, huge sync number gets past a newer upload.
    { name: 'a sync number above the latest sync is refused by both functions',
      setup: setup + synced(OTHER),
      check: `
        ${status(apply({ seen: 2 }), 'superseded', 'dates')}
        ${status(receive({ seen: 2 }), 'superseded', 'originals')}
        ${nothingWritten}
        ${assert(`${receipts} = 0`, 'no receipt')}`,
      expect: 'pass' },
    { name: 'with no sync at all, a sync number above 0 is refused by both functions',
      setup,
      check: `
        ${status(apply({ seen: 1 }), 'superseded', 'dates')}
        ${status(receive({ seen: 1 }), 'superseded', 'originals')}
        ${nothingWritten}
        ${assert(`${receipts} = 0`, 'no receipt')}`,
      expect: 'pass' },
    // Failure caught: a receipt checks for a newer upload while that upload's sync is still being written, sees none and writes.
    { name: 'a receipt waits for a sync in progress, then is superseded',
      setup,
      race: {
        s1: `BEGIN; SELECT pg_advisory_xact_lock(hashtext('ew_doc201_sheet_checks_sync')); ${synced(OTHER)}
          SELECT pg_advisory_xact_lock(${HOLDING}); ${waitForS2} COMMIT;`,
        s2: afterS1(status(receive(), 'superseded', 'the sync that was in progress is seen')),
      },
      check: assert(`${receipts} = 0`, 'no receipt'),
      expect: 'pass' },

    // Failure caught: a date answered "held" counts as settled, so another paper's original is recorded; the renewal is then
    // rejected (the record version does not move), the same signed date item is sent again and written after the originals.
    { name: 'a held date sent again after the upload recorded an original answers stale and writes nothing',
      setup: setup + paperB + `INSERT INTO public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry)
        VALUES ('${E(1)}', '${NBI}', 'pending', '2027-02-02');`,
      check: `
        ${status(apply(), 'pending_renewal', 'held')}
        ${status(receive({ guard: 2, generation: GEN_2 }), 'ok', 'the other paper is received')}
        UPDATE public.doc201_renewal_submissions SET status = 'rejected';
        ${status(apply(), 'stale', 'the same item sent again')}
        ${assert(`${record('expiry_date')} = '2027-01-10' AND ${record('generation')} = '${GEN}' AND ${record('reminded_thresholds')} = '{60}'`, 'the held paper is unchanged')}
        ${assert(`${events} = 0 AND ${marks} = 0`, 'no history entry or mark')}`,
      expect: 'pass' },
    // Failure caught: one upload's originals close every later upload's dates.
    { name: "another upload's dates are not closed by it",
      setup,
      check: `
        ${status(receive(), 'ok', 'the receipt must be written')}
        ${status(apply({ importId: IMPORT_2 }), 'ok', 'another upload still loads its dates')}`,
      expect: 'pass' },
    // Failure caught: the dates of one upload run one at a time, and a full chunk runs into the lock time limit.
    { name: 'dates of one upload do not wait for each other',
      setup,
      race: {
        s1: `BEGIN; ${status(apply(), 'ok', 'apply must succeed')} SELECT pg_advisory_xact_lock(${HOLDING}); ${waitForRecord2} COMMIT;`,
        s2: afterS1(status(apply(noRecord), 'ok', 'the second date is written meanwhile')),
      },
      check: assert(`${record('expiry_date')} = '2027-03-01' AND ${record('expiry_date', 2)} = '2027-03-01'`, 'both are in'),
      expect: 'pass' },
    // Failure caught: an original is recorded while a date of the same upload is still being written.
    { name: 'an original waits for a date of the same upload still in flight',
      setup,
      race: {
        s1: `BEGIN; ${status(apply(noRecord), 'ok', 'apply must succeed')} SELECT pg_advisory_xact_lock(${HOLDING}); ${waitForS2} COMMIT;`,
        s2: afterS1(status(receive(), 'ok', 'then the receipt is written')),
      },
      check: assert(`${record('expiry_date', 2)} = '2027-03-01' AND ${receipts} = 1`, 'both are in, the date first'),
      expect: 'pass' },
    // Failure caught: a date arriving while the first original is still being written sees none and is written after it.
    { name: 'a date that waited behind the first original answers stale',
      setup,
      race: {
        s1: `BEGIN; ${status(receive(), 'ok', 'the receipt must be written')} SELECT pg_advisory_xact_lock(${HOLDING}); ${waitForS2} COMMIT;`,
        s2: afterS1(status(apply(noRecord), 'stale', 'the original that was in progress is seen')),
      },
      check: assert(`(SELECT count(*) FROM public.employee_document_records) = 1 AND ${events} = 0 AND ${receipts} = 1`, 'no date, one receipt'),
      expect: 'pass' },

    // Failure caught: "the app is right" is overridden by the next upload of the same sheet.
    { name: '"the app is right" about these two dates holds the paper',
      setup,
      check: `
        ${openLine('2027-03-01', '2027-01-10', 'app_right')}
        ${status(apply(), 'app_right', 'held')}
        ${nothingWritten}`,
      expect: 'pass' },
    { name: 'the same answer does not hold another sheet date',
      setup,
      check: `
        ${openLine('2027-03-01', '2027-01-10', 'app_right')}
        ${status(apply({ sheet: '2027-04-01' }), 'ok', 'HR has a new date: it is loaded')}`,
      expect: 'pass' },

    // Failure caught: the sheet overwrites a date HR approved on a scan, because the proposed date is compared, or only for an
    // earlier sheet date, or an older approval is read.
    { name: 'the date of the latest approved renewal (as corrected on approval) is kept against a later and an earlier sheet date',
      setup: setup + approval('2026-09-09', null, '2026-01-01T00:00:00Z') + approval('2027-02-02', '2027-01-10', '2026-02-01T00:00:00Z'),
      check: `
        ${status(apply({ sheet: '2027-03-01' }), 'approved_renewal', 'a later sheet date')}
        ${status(apply({ sheet: '2026-12-01' }), 'approved_renewal', 'an earlier sheet date')}
        ${nothingWritten}`,
      expect: 'pass' },
    { name: 'a record that no longer holds the approved date takes the sheet date',
      setup: setup + approval('2027-01-10', null, '2026-01-01T00:00:00Z') + approval('2027-01-10', '2027-05-05', '2026-02-01T00:00:00Z'),
      check: `
        ${status(apply(), 'ok', 'only the latest approval counts')}`,
      expect: 'pass' },

    // Failure caught: the date changes under a renewal HR has not decided, or one being applied right now.
    { name: 'a renewal waiting for review holds the paper',
      setup: setup + `INSERT INTO public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry)
        VALUES ('${E(1)}', '${NBI}', 'pending', '2027-02-02');`,
      check: `
        ${status(apply(), 'pending_renewal', 'held')}
        ${nothingWritten}`,
      expect: 'pass' },
    { name: 'an approval still being applied holds the paper',
      setup: setup + `INSERT INTO public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry, claim_id, decided_at)
        VALUES ('${E(1)}', '${NBI}', 'approved', '2027-02-02', '${OTHER}', now());`,
      check: `
        ${status(apply(), 'pending_renewal', 'held')}
        ${nothingWritten}`,
      expect: 'pass' },

    // Failure caught: a renewal a guard files (or HR reopens) while the date is being written lands before the write commits,
    // so the date changes under a renewal nobody has decided.
    { name: 'a new renewal waits for the date write to commit',
      setup,
      race: {
        s1: applyThenHold,
        s2: afterS1(`INSERT INTO public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry)
          VALUES ('${E(1)}', '${NBI}', 'pending', '2027-02-02');`),
      },
      check: assert(`${record('expiry_date')} = '2027-03-01' AND (SELECT count(*) FROM public.doc201_renewal_submissions) = 1`, 'both are in, the date first'),
      expect: 'pass' },
    { name: 'a reopened renewal waits for the date write to commit',
      setup: setup + `INSERT INTO public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry)
        VALUES ('${E(1)}', '${NBI}', 'rejected', '2027-02-02');`,
      race: { s1: applyThenHold, s2: afterS1(`UPDATE public.doc201_renewal_submissions SET status = 'pending';`) },
      check: assert(`${record('expiry_date')} = '2027-03-01' AND (SELECT status FROM public.doc201_renewal_submissions) = 'pending'`, 'both are in'),
      expect: 'pass' },

    // Failure caught: an approval (it takes the guard's row, then the record) and the date write wait for each other and the
    // database kills the approval. The date write must be the one that gives up.
    { name: 'the date write gives up rather than deadlock a writer that holds the guard and wants the record',
      setup,
      race: {
        s1: `BEGIN; SELECT 1 FROM public.employees WHERE id = '${E(1)}' FOR KEY SHARE; SELECT pg_advisory_xact_lock(${HOLDING});
          ${waitForS2}
          SELECT 1 FROM public.employee_document_records WHERE employee_id = '${E(1)}' FOR NO KEY UPDATE; COMMIT;`,
        s2: afterS1(`SELECT ${apply()};`),
      },
      check: nothingWritten,
      expectError: 'canceling statement due to lock timeout' },

    // Failure caught: a guard who left after the preview gets a date written (or a record created).
    { name: 'a guard who has left since the preview answers stale and gets nothing written',
      setup,
      check: `
        ${LEFT.map((s) => `UPDATE public.employees SET status = '${s}';
        ${status(apply(), 'stale', s)}
        ${status(apply(noRecord), 'stale', `${s}, no record`)}`).join('\n')}
        ${nothingWritten}`,
      expect: 'pass' },

    // Failure caught: a document is made to expire on or before the day it was issued.
    { name: 'a sheet date on or before the issue date is not written',
      setup,
      check: `
        ${status(apply({ sheet: '2026-01-10' }), 'before_issue', 'held')}
        ${nothingWritten}`,
      expect: 'pass' },

    // Failure caught: a signed-in user rewrites any guard's dates directly, or the app's own role cannot.
    { name: 'grants: anon is refused', setup, check: refused('anon'), expect: 'pass' },
    { name: 'grants: authenticated is refused', setup, check: refused('authenticated'), expect: 'pass' },
    { name: 'grants: service_role is allowed',
      setup,
      check: `
        SET ROLE service_role;
        ${status(apply(), 'ok', 'service_role must be allowed')}
        RESET ROLE;
        ${assert(`${record('expiry_date')} = '2027-03-01'`, 'and the date is written')}`,
      expect: 'pass' },
    // Failure caught: a signed-in user marks any guard's original received directly, or the app's own role cannot.
    { name: 'grants: anon cannot call the receipt function', setup, check: refused('anon', receive()), expect: 'pass' },
    { name: 'grants: authenticated cannot call the receipt function', setup, check: refused('authenticated', receive()), expect: 'pass' },
    { name: 'grants: service_role may call the receipt function',
      setup,
      check: `
        SET ROLE service_role;
        ${status(receive(), 'ok', 'service_role must be allowed')}
        RESET ROLE;
        ${assert(`${receipts} = 1`, 'and the receipt is written')}`,
      expect: 'pass' },
    // Failure caught: a signed-in user deletes an upload's row and reopens its dates, or writes one and closes another upload's.
    { name: 'grants: no session role reads or writes which uploads started recording originals',
      setup,
      check: `
        SELECT ${receive()};
        ${['anon', 'authenticated'].map((role) => [READ_STARTS, WRITE_STARTS, DELETE_STARTS].map((sql) => tableRefused(role, sql)).join('')).join('')}
        ${tableRefused('service_role', WRITE_STARTS)}
        ${tableRefused('service_role', DELETE_STARTS)}
        SET ROLE service_role;
        ${assert(`(SELECT count(*) FROM public.doc201_sheet_upload_originals WHERE import_id = '${IMPORT}' AND actor = '${ACTOR}') = 1`, 'service_role reads the one row the receipt made')}
        RESET ROLE;`,
      expect: 'pass' },

    // Failure caught: a caller with one snapshot per transaction waits behind the upload's first original, does not see it and
    // writes a date after it (or records an original against a sync it cannot see).
    { name: 'isolation: the date function refuses REPEATABLE READ and writes nothing',
      setup, check: isolationRefused('doc201_sheet_date_apply', apply()), expect: 'pass' },
    { name: 'isolation: the receipt function refuses REPEATABLE READ and writes nothing',
      setup, check: isolationRefused('doc201_sheet_original_receive', receive()), expect: 'pass' },
  ],
}
