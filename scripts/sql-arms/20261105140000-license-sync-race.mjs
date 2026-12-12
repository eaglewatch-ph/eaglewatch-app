// scripts/sql-arms/20261105140000-license-sync-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 201 hand Security License write vs the other two writers of employees.license_expiry_date (migration
// 20261105140000_doc201_manual_license_sync.sql): the CROSS-SESSION proofs that the licence sync of public.doc201_manual_record_write
// serializes on the employee row, never deadlocks, and loses nobody's update silently except in the one documented case. The
// functional proof (the sync rule, events, CAS, grants, rollback) is supabase/tests/doc201_manual_license_sync.test.sql; this spec holds
// what one session cannot show: the ORDER of two overlapping transactions. A holder session (dblink 'holder') opens a transaction and
// runs its statement; the arm session (dblink 'arm', ASYNC) runs the other and is seen blocked on the holder (pg_blocking_pids); only
// then does the holder commit. Nothing is timed by sleeping: every wait is "until blocked" or "until finished", bounded, and a race
// that did not happen fails the arm ("race did not happen"). Each arm asserts the OUTCOME (error code, record, licence, events), so a
// deadlock (40P01) or a lost update cannot pass.
//
// The other two writers are the REAL code, not re-typed models: doc201_apply_renewal is the function text of 20260911140000, and the
// import is step 3 (licence writes) of doc201_apply_import_writes in 20261031090000, sliced out of the migration and wrapped in a
// minimal function (the wrapper only declares the variables that step uses). The fixture has REAL foreign keys (records / events ->
// employees and document_types), unlike the 20261103120000 fixture: the hand insert's FK KEY SHARE on the employee row must not
// conflict with the import's FOR NO KEY UPDATE.
//
//   a1  import first (holds the employee lock, uncommitted), hand UPDATE waits, then RAISES doc201_license_changed (P0001): the
//       licence is the import's, the record is unchanged (rolled back), no manual_edit event.   a2  same for a hand INSERT (no record).
//       CONTROL: the writer without the CAS raise overwrites the import's newer date (a lost update): proves arm a1 bites.
//   b1  hand UPDATE first (record + employee locks, uncommitted), the import waits at its employee lock and then classifies its
//       licence write 'skipped' (the licence is neither its expected previous value nor its target): licence = the hand date.
//   b2  same for a hand INSERT against a NULL licence (the import's expected previous value is JSON null).
//   c1  renewal approval first, record date UNCHANGED by the approval (record already holds the approved date, licence stale): the hand
//       UPDATE passes the record compare-and-swap, finds the licence moved and RAISES doc201_license_changed.
//   c2  approval first, approval MOVES the record date: the hand UPDATE misses the record compare-and-swap: {"row": null}, no raise,
//       licence = the approved date, the approval's single event.
//   c3  approval first, no record yet: the hand INSERT waits on the unique key and fails 23505 after the commit; licence = approved date.
//   c4  hand UPDATE first, approval second: the approval OVERWRITES the hand date (the documented asymmetry: doc201_apply_renewal has no
//       licence CAS); its renewed event keeps the old_expiry it was handed (the stale read), not the hand date.
//   c5  same with a hand INSERT first (the approval's ON CONFLICT DO UPDATE waits on the inserted tuple).
// The fixture models the marker foreign key with a minimal submissions table; nothing here reads it.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261105140000_doc201_manual_license_sync.sql'
const RENEWAL_MIG = 'supabase/migrations/20260911140000_doc201_renewal_issue_date.sql'
const IMPORT_MIG = 'supabase/migrations/20261031090000_doc201_apply_import_writes.sql'

const lines = (file) => fs.readFileSync(file, 'utf8').split('\n')
// first line containing `from` .. first later line containing `to` (inclusive), or up to but excluding the `to` line when exclusive
const slice = (file, from, to, exclusive = false) => {
  const ls = lines(file)
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i > a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, exclusive ? b : b + 1).join('\n')
}
const payload = slice(MIG, '-- BEGIN doc201-license-writer', '-- END doc201-license-writer')
const applyRenewal = slice(RENEWAL_MIG, 'CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(', '$$;')
const importStep3 = slice(IMPORT_MIG, '-- 3. Licence writes', '-- 4. Unbound events', true)
if (!importStep3.includes('FOR NO KEY UPDATE') || !importStep3.includes("'skipped'")) throw new Error('import step 3 slice does not look right')

// Each mutation throws if its target is absent, so a control can never silently become a no-op after the migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, () => to)
}
// control for arm a1: the licence compare-and-swap removed (the writer then overwrites a licence it never saw)
const withoutCas = mutate(payload, /RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';/, 'NULL;', 'the doc201_license_changed raise')

const id = (n) => `d0c20602-0000-4000-8000-${String(n).padStart(12, '0')}`
const TL = id(9100) // security_license
const TA = id(9001) // a record-backed 201 type (the only id the app lists in doc201_type_ids)
const BATCH = id(9300)
const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=20000'`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA fx;
-- Minimal tables with the REAL constraints: primary / unique keys, the foreign keys to employees and document_types, the marker's
-- foreign key, and the events CHECKs (20261031120000). The audit trigger and the other columns are left out: nothing here uses them.
CREATE TABLE public.employees (id uuid PRIMARY KEY, license_expiry_date date);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text NOT NULL UNIQUE, label text NOT NULL);
INSERT INTO public.document_types VALUES ('${TL}', 'security_license', 'Security License (LESC)'), ('${TA}', 'pgtap_lsr_a', 'A');
CREATE TABLE public.doc201_renewal_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id), document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  status text NOT NULL DEFAULT 'pending');
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id), document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  document_number text, issue_date date, expiry_date date,
  file_path text, file_name text, file_size int, mime_type text, remarks text,
  reminded_thresholds int[] NOT NULL DEFAULT '{}',
  pending_renewal_id uuid REFERENCES public.doc201_renewal_submissions(id) ON DELETE SET NULL,
  guard_last_nudged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  UNIQUE (employee_id, document_type_id));
CREATE TABLE public.employee_document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid, submission_id uuid,
  employee_id uuid NOT NULL REFERENCES public.employees(id), document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  kind text NOT NULL,
  old_expiry date, new_expiry date, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_document_events_kind_check CHECK (kind IN ('renewed', 'newly_expired', 'new_record', 'manual_edit')),
  CONSTRAINT chk_ede_source CHECK ((kind = 'manual_edit' AND batch_id IS NULL AND submission_id IS NULL)
                                OR (kind <> 'manual_edit' AND (batch_id IS NOT NULL OR submission_id IS NOT NULL))));
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKE must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

-- The REAL renewal approval writer (20260911140000): record upsert, then UPDATE employees, then its event. No licence CAS.
${applyRenewal}
-- The REAL import licence write (step 3 of doc201_apply_import_writes, 20261031090000), wrapped: it locks the employee rows FOR NO
-- KEY UPDATE, classifies each write by compare-and-swap on prevExpiry, writes the licence and its event.
CREATE FUNCTION fx.import_step3(p jsonb) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE
  v_batch   uuid := (p->>'batchId')::uuid;
  v_lesc    uuid := NULLIF(p->>'lescTypeId', '')::uuid;
  v_applied int := 0; v_already int := 0; v_skipped int := 0; v_missing int := 0; v_events int := 0;
  n_applied int; n_already int; n_skipped int; n_missing int; n_events int;
BEGIN
${importStep3}
  RETURN format('applied=%s already=%s skipped=%s missing=%s events=%s', v_applied, v_already, v_skipped, v_missing, v_events);
END $f$;

CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.eid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20602-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.rid(emp int) RETURNS uuid LANGUAGE sql AS
  $f$ SELECT id FROM public.employee_document_records WHERE employee_id = fx.eid(emp) AND document_type_id = '${TL}' $f$;
CREATE FUNCTION fx.ids() RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$ SELECT jsonb_build_array('${TA}'::uuid) $f$;
-- seed: an employee with a licence and (optionally) its Security License record
CREATE FUNCTION fx.seed(emp int, lic date, rec_exp date, with_rec boolean) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.employees VALUES (fx.eid(emp), lic);
  IF with_rec THEN
    INSERT INTO public.employee_document_records (employee_id, document_type_id, document_number, expiry_date)
    VALUES (fx.eid(emp), '${TL}', 'OLD', rec_exp);
  END IF;
END $f$;
-- hand payloads (what upsertDocumentRecord sends for a Security License write with edit intent)
CREATE FUNCTION fx.p_upd(emp int, prev_exp date, expiry date, baseline date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'update', 'doc201_type_ids', fx.ids(), 'id', fx.rid(emp), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', fx.eid(emp), 'document_type_id', '${TL}'::uuid, 'expiry_date', prev_exp),
    'prev_license', jsonb_build_object('expiry_date', baseline),
    'row', jsonb_build_object('document_type_id', '${TL}'::uuid, 'document_number', 'N-2', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', null)) $f$;
CREATE FUNCTION fx.p_ins(emp int, expiry date, baseline date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'insert', 'doc201_type_ids', fx.ids(), 'employee_id', fx.eid(emp),
    'prev_license', jsonb_build_object('expiry_date', baseline),
    'row', jsonb_build_object('document_type_id', '${TL}'::uuid, 'document_number', 'N-2', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', null, 'created_by', null)) $f$;
CREATE FUNCTION fx.call_sql(p jsonb) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_manual_record_write(%L::jsonb)::text', p) $f$;
-- the import's licence write for one employee (prev = the value its plan expected; JSON null when NULL)
CREATE FUNCTION fx.imp_sql(emp int, prev date, expiry date) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT fx.import_step3(%L::jsonb)', jsonb_build_object('batchId', '${BATCH}'::uuid, 'lescTypeId', '${TL}'::uuid,
    'licenseWrites', jsonb_build_array(jsonb_build_object('employeeId', fx.eid(emp), 'expiry', expiry, 'prevExpiry', prev,
      'event', jsonb_build_object('kind', 'renewed', 'oldExpiry', prev, 'newExpiry', expiry))))) $f$;
-- the renewal approval for a Security License record (is_lesc: the licence dual-write); old = the licence the approver READ
CREATE FUNCTION fx.ren_sql(emp int, expiry date, old date) RETURNS text LANGUAGE sql AS $f$
  SELECT format('WITH x AS (SELECT public.doc201_apply_renewal(%L::jsonb)) SELECT ''done'' FROM x', jsonb_build_object(
    'employee_id', fx.eid(emp), 'document_type_id', '${TL}'::uuid, 'submission_id', gen_random_uuid(), 'expiry_date', expiry,
    'is_lesc', true, 'event_kind', 'renewed', 'old_expiry', old, 'new_expiry', expiry)) $f$;

-- Holder: a SELECT inside its open transaction (and a plain command).
CREATE FUNCTION fx.hold_q(sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM * FROM dblink('holder', sql) AS t(r text); END $f$;
-- Arm: send a statement asynchronously.
CREATE FUNCTION fx.send_sql(step text, sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query('arm', sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', step; END IF;
  INSERT INTO fx.sent VALUES (step, clock_timestamp());
END $f$;
-- Wait until the arm's backend is blocked behind another session (bounded). A call that never blocks means the race did not happen.
CREATE FUNCTION fx.wait_blocked() RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'lsr_arm' AND cardinality(pg_blocking_pids(a.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: the arm never blocked on the holder';
END $f$;
-- Wait for the arm's statement to finish (bounded) and record its outcome: 'ok' + result text, or SQLSTATE + message.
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

-- observation helpers
CREATE FUNCTION fx.lic(emp int) RETURNS text LANGUAGE sql AS $f$ SELECT coalesce(license_expiry_date::text, 'null') FROM public.employees WHERE id = fx.eid(emp) $f$;
CREATE FUNCTION fx.rec(emp int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce((SELECT coalesce(expiry_date::text, 'null') || '/' || coalesce(document_number, 'null')
                     FROM public.employee_document_records WHERE employee_id = fx.eid(emp) AND document_type_id = '${TL}'), 'none') $f$;
-- the licence-type history, oldest first: 'kind:old>new'
CREATE FUNCTION fx.hist(emp int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(e.kind || ':' || coalesce(e.old_expiry::text, '-') || '>' || coalesce(e.new_expiry::text, '-'), ' ' ORDER BY e.created_at, e.id), '')
    FROM public.employee_document_events e WHERE e.employee_id = fx.eid(emp) AND e.document_type_id = '${TL}' $f$;
`

const connect = `SELECT dblink_connect('holder', ${CONN('lsr_holder')});
SELECT dblink_connect('arm', ${CONN('lsr_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`

// One schedule shared by every arm: the holder runs its statement in an open transaction, the arm sends its own and is seen BLOCKED,
// only then the holder commits, and the arm's outcome is recorded. seed = fixture rows for the arm's employee.
const schedule = (step, seed, holderSql, armSql, finalAssert) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q(${holderSql});
SELECT fx.send_sql('${step}', ${armSql});
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}');
${finalAssert}`

// dates used throughout: L0 = the licence the dialog showed; X = the import's date; Y = the hand date; W = the approval's date
const L0 = '2026-01-01', X = '2026-09-09', Y = '2027-01-01', W = '2027-06-01', Z = '2028-01-01'

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the payload loads; a dated Security License insert with a matching baseline syncs the licence and writes one event; a missing baseline does not; the ACL holds',
      check: `
SELECT fx.seed(90, '${L0}', null, false);
${assert(`(public.doc201_manual_record_write(fx.p_ins(90, '${Y}', '${L0}'))->>'license_synced') = 'true'`, 'smoke: the matching baseline must sync')}
${assert(`fx.lic(90) = '${Y}' AND fx.hist(90) = 'manual_edit:${L0}>${Y}'`, 'smoke: licence and its one event')}
SELECT fx.seed(91, '${L0}', null, false);
${assert(`(public.doc201_manual_record_write(fx.p_ins(91, '${Y}', '${L0}') - 'prev_license')->>'license_synced') = 'false' AND fx.lic(91) = '${L0}'`, 'smoke: no baseline, no sync')}
${assert(`NOT has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')`, 'smoke: service role only')}`,
      expect: 'pass' },

    // ---- a: the import holds the employee lock, the hand edit waits ----
    { name: 'a1. RACE: a hand UPDATE waiting on the import\'s licence write raises doc201_license_changed after the commit (licence = the import\'s, record unchanged, no manual_edit event)',
      check: schedule('a1', `SELECT fx.seed(1, '${L0}', '${L0}', true);`,
        `fx.imp_sql(1, '${L0}', '${X}')`, `fx.call_sql(fx.p_upd(1, '${L0}', '${Y}', '${L0}'))`, `
${assert(`${out('a1')} = 'P0001' AND ${detail('a1')} LIKE '%doc201_license_changed%'`, 'a1: the waiting hand edit must raise doc201_license_changed (P0001), not deadlock or succeed')}
${assert(`fx.lic(1) = '${X}'`, 'a1: the licence must be the import date')}
${assert(`fx.rec(1) = '${L0}/OLD'`, 'a1: the record must be unchanged (rolled back)')}
${assert(`fx.hist(1) = 'renewed:${L0}>${X}'`, 'a1: only the import event may exist')}`),
      expect: 'pass' },
    { name: 'a1. RACE CONTROL: without the licence CAS raise the waiting hand UPDATE overwrites the import\'s newer licence (a lost update)',
      payload: withoutCas,
      check: schedule('a1', `SELECT fx.seed(2, '${L0}', '${L0}', true);`,
        `fx.imp_sql(2, '${L0}', '${X}')`, `fx.call_sql(fx.p_upd(2, '${L0}', '${Y}', '${L0}'))`, `
DO $t$ DECLARE got text := fx.lic(2); BEGIN
  IF got = '${Y}' THEN RAISE EXCEPTION 'lost update: the unguarded hand edit overwrote the import''s licence, as the control predicts';
  ELSE RAISE EXCEPTION 'control did not bite: licence is [%] outcome [%]', got, ${out('a1')}; END IF;
END $t$;`),
      expectError: 'lost update: the unguarded hand edit overwrote the import' },
    { name: 'a2. RACE: a hand INSERT (real FK to the employee) waiting on the import\'s licence write raises doc201_license_changed (no record, licence = the import\'s)',
      check: schedule('a2', `SELECT fx.seed(3, '${L0}', null, false);`,
        `fx.imp_sql(3, '${L0}', '${X}')`, `fx.call_sql(fx.p_ins(3, '${Y}', '${L0}'))`, `
${assert(`${out('a2')} = 'P0001' AND ${detail('a2')} LIKE '%doc201_license_changed%'`, 'a2: the waiting hand insert must raise doc201_license_changed')}
${assert(`fx.lic(3) = '${X}' AND fx.rec(3) = 'none' AND fx.hist(3) = 'renewed:${L0}>${X}'`, 'a2: licence is the import, no record, only the import event')}`),
      expect: 'pass' },

    // ---- b: the hand edit commits first, the import's licence CAS classifies 'skipped' ----
    { name: 'b1. RACE: an import licence write waiting on a hand UPDATE\'s employee lock is classified skipped after the commit (licence = the hand date, only the hand event)',
      check: schedule('b1', `SELECT fx.seed(4, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(4, '${L0}', '${Y}', '${L0}'))`, `fx.imp_sql(4, '${L0}', '${X}')`, `
${assert(`${out('b1')} = 'ok' AND ${detail('b1')} = 'applied=0 already=0 skipped=1 missing=0 events=0'`, 'b1: the import write must be skipped')}
${assert(`fx.lic(4) = '${Y}' AND fx.rec(4) = '${Y}/N-2' AND fx.hist(4) = 'manual_edit:${L0}>${Y}'`, 'b1: licence and record are the hand, one hand event')}`),
      expect: 'pass' },
    { name: 'b2. RACE: the same for a hand INSERT against a NULL licence (the import expected JSON null)',
      check: schedule('b2', `SELECT fx.seed(5, null, null, false);`,
        `fx.call_sql(fx.p_ins(5, '${Y}', null))`, `fx.imp_sql(5, null, '${X}')`, `
${assert(`${out('b2')} = 'ok' AND ${detail('b2')} = 'applied=0 already=0 skipped=1 missing=0 events=0'`, 'b2: the import write must be skipped')}
${assert(`fx.lic(5) = '${Y}' AND fx.rec(5) = '${Y}/N-2' AND fx.hist(5) = 'manual_edit:->${Y}'`, 'b2: licence and record are the hand, one hand event')}`),
      expect: 'pass' },

    // ---- c: the renewal approval (doc201_apply_renewal) against the hand edit, both orders ----
    { name: 'c1. RACE: approval first, record date unchanged by it: the hand UPDATE passes the record CAS, finds the licence moved and raises doc201_license_changed',
      check: schedule('c1', `SELECT fx.seed(6, '${L0}', '${W}', true);`,
        `fx.ren_sql(6, '${W}', '${L0}')`, `fx.call_sql(fx.p_upd(6, '${W}', '${Z}', '${L0}'))`, `
${assert(`${out('c1')} = 'P0001' AND ${detail('c1')} LIKE '%doc201_license_changed%'`, 'c1: the waiting hand edit must raise doc201_license_changed')}
${assert(`fx.lic(6) = '${W}' AND fx.rec(6) <> '${Z}/N-2' AND fx.rec(6) LIKE '${W}/%'`, 'c1: the licence is the approval and the record keeps the approved date (hand write rolled back)')}
${assert(`fx.hist(6) = 'renewed:${L0}>${W}'`, 'c1: only the approval event may exist')}`),
      expect: 'pass' },
    { name: 'c2. RACE: approval first, approval MOVES the record date: the hand UPDATE misses the record CAS ({"row": null}), no raise, licence = the approved date',
      check: schedule('c2', `SELECT fx.seed(7, '${L0}', '${L0}', true);`,
        `fx.ren_sql(7, '${W}', '${L0}')`, `fx.call_sql(fx.p_upd(7, '${L0}', '${Y}', '${L0}'))`, `
${assert(`${out('c2')} = 'ok' AND ${detail('c2')}::jsonb = '{"row": null, "events": 0}'::jsonb`, 'c2: the waiting hand edit must return row null, 0 events')}
${assert(`fx.lic(7) = '${W}' AND fx.rec(7) LIKE '${W}/%' AND fx.hist(7) = 'renewed:${L0}>${W}'`, 'c2: licence and record are the approval, only its event')}`),
      expect: 'pass' },
    { name: 'c3. RACE: approval first, no record yet: the hand INSERT waits on the unique key and fails 23505 after the commit (licence = the approved date)',
      check: schedule('c3', `SELECT fx.seed(8, '${L0}', null, false);`,
        `fx.ren_sql(8, '${W}', '${L0}')`, `fx.call_sql(fx.p_ins(8, '${Y}', '${L0}'))`, `
${assert(`${out('c3')} = '23505'`, 'c3: the waiting hand insert must fail with a unique violation')}
${assert(`fx.lic(8) = '${W}' AND fx.rec(8) LIKE '${W}/%' AND fx.hist(8) = 'renewed:${L0}>${W}'`, 'c3: licence and record are the approval, only its event')}`),
      expect: 'pass' },
    { name: 'c4. RACE: hand UPDATE first, approval second: the approval OVERWRITES the hand date (documented asymmetry) and its event keeps the stale old_expiry it was handed',
      check: schedule('c4', `SELECT fx.seed(9, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(9, '${L0}', '${Y}', '${L0}'))`, `fx.ren_sql(9, '${W}', '${L0}')`, `
${assert(`${out('c4')} = 'ok'`, 'c4: the approval must complete (no deadlock)')}
${assert(`fx.lic(9) = '${W}' AND fx.rec(9) LIKE '${W}/%'`, 'c4: the approval overwrote the hand licence and record')}
${assert(`fx.hist(9) = 'manual_edit:${L0}>${Y} renewed:${L0}>${W}'`, 'c4: the hand event, then the approval event whose old_expiry is the stale read (L0), not the hand date')}`),
      expect: 'pass' },
    { name: 'c5. RACE: hand INSERT first, approval second (ON CONFLICT DO UPDATE waits on the inserted tuple): the approval overwrites, same stale old_expiry',
      check: schedule('c5', `SELECT fx.seed(10, '${L0}', null, false);`,
        `fx.call_sql(fx.p_ins(10, '${Y}', '${L0}'))`, `fx.ren_sql(10, '${W}', '${L0}')`, `
${assert(`${out('c5')} = 'ok'`, 'c5: the approval must complete (no deadlock)')}
${assert(`fx.lic(10) = '${W}' AND fx.rec(10) LIKE '${W}/%'`, 'c5: the approval overwrote the hand licence and record')}
${assert(`fx.hist(10) = 'manual_edit:${L0}>${Y} renewed:${L0}>${W}'`, 'c5: the hand event, then the approval event with the stale old_expiry')}`),
      expect: 'pass' },
  ],
}
