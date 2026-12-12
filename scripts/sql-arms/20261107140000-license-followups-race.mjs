// scripts/sql-arms/20261107140000-license-followups-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 201 licence follow-ups (migration 20261107140000_doc201_license_followups.sql): the CROSS-SESSION proofs that
//   (1) the renewal approval's licence compare-and-swap (doc201_apply_renewal, #1672) turns the lost update and the stale old_expiry of
//       arms c4/c5 of 20261105140000-license-sync-race.mjs into a named raise, and
//   (2) the new hand licence writer (doc201_manual_license_write) serializes against the other writers of employees.license_expiry_date
//       (renewal, hand record write, import) in BOTH orders without a lock cycle (no 40P01), losing nobody's update silently.
// The functional proof (validation order, events, no-op before CAS, grants, counts, view) is supabase/tests/doc201_license_followups.test.sql;
// this spec holds what one session cannot show: the ORDER of two overlapping transactions. A holder session (dblink 'holder') opens a
// transaction and runs its statement; the arm session (dblink 'arm', ASYNC) runs the other and is seen blocked on the holder
// (pg_blocking_pids); only then does the holder commit. Nothing is timed by sleeping: every wait is "until blocked" or "until finished",
// bounded, and a race that did not happen fails the arm ("race did not happen"). Each arm asserts the OUTCOME (error code, record,
// licence, events), so a deadlock (40P01) or a lost update cannot pass.
//
// The OTHER writers are the REAL code, not re-typed models: the pre-migration doc201_apply_renewal is the function text of
// 20260911140000 (the payload REPLACES it), the hand record writer is the payload of 20261105140000, and the import is step 3 (licence
// writes) of doc201_apply_import_writes in 20261031090000, sliced out and wrapped in a minimal function. The fixture has REAL foreign
// keys (records / events -> employees and document_types).
//
//   d1  hand record UPDATE first, approval (prev_license sent) second: the approval waits on the record, then RAISES doc201_license_changed
//       (c4 of the previous spec: it used to overwrite). Licence and record = the hand's, only the hand event. RETRY with the fresh
//       baseline writes the renewal with the CORRECT old_expiry. CONTROL: the payload without the raise reproduces the lost update.
//   d2  same with a hand INSERT first (the approval's ON CONFLICT DO UPDATE waits on the inserted tuple) (c5).
//   d3  the key ABSENT (the old app during the migration-first window): exactly today's behaviour, the approval overwrites.
//   d4  approval first, hand UPDATE second: raises doc201_license_changed (c1 regression with the new payload).
//   e1  licence writer first, approval waits at the employee row lock, then raises.      e2  approval first, writer waits, then raises.
//   e3  approval first MOVES the record, writer with source_record waits on the record: doc201_record_changed.
//   e4  writer with source_record first (FOR SHARE on the record), approval waits at the record upsert, then raises (no lock cycle).
//   f1  hand record write first, writer waits and raises.   f2  writer first, hand record write waits at the employee lock, raises and
//       rolls its record back.   f3  record write first, writer with source_record waits on the record: doc201_record_changed.
//   f4  writer with source_record first, hand record UPDATE waits on the record, then raises at the employee lock.
//   g1  import first, writer waits and raises.   g2  writer first, the import's licence write waits and is classified 'skipped'.
//   g3  the same against a NULL licence.
//   i1-i3  event issue date (addendum A): the hand writer is the REPLACED doc201_manual_record_write of 20261107140000 (the payload
//          loads it over the 20261105140000 body). The event's new_issue_date follows the FORM INTENT (issue_date_original frozen at
//          dialog open), never the interleaving: i1 issue-only edit first, expiry edit second (re-sends the prefilled old issue date =>
//          NULL although the record's issue date changed in between); i2 expiry edit with a typed issue first, issue-only edit second
//          (its CAS misses: row null, no event); i3 licence writer first, hand edit with a typed issue raises and writes no event.
//          No deadlock in any of them (no 40P01).
//   h1-h3  retry arms (no race): identical replay, lost-response retry, supervisor re-save after a failed profile write => one licence
//          event in total; a moved licence between attempts still raises (never a silent overwrite).
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261107140000_doc201_license_followups.sql'
const RECORD_MIG = 'supabase/migrations/20261105140000_doc201_manual_license_sync.sql'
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
// the migration under test: the new renewal body, its comment and grants, then the new writer
const payload =
  slice(MIG, '-- BEGIN doc201-followups-renewal', '-- END doc201-followups-license-writer') +
  '\n' +
  // A: the REPLACED hand record writer (the 20261105140000 body plus the event-issue-date blocks), statement, comment and grants
  slice(MIG, '-- BEGIN doc201-followups-record-writer', '-- END doc201-followups-record-writer')
const recordWriter = slice(RECORD_MIG, '-- BEGIN doc201-license-writer', '-- END doc201-license-writer')
const applyRenewal = slice(RENEWAL_MIG, 'CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(', '$$;')
const importStep3 = slice(IMPORT_MIG, '-- 3. Licence writes', '-- 4. Unbound events', true)
if (!importStep3.includes('FOR NO KEY UPDATE') || !importStep3.includes("'skipped'")) throw new Error('import step 3 slice does not look right')
if (!payload.includes('doc201-renewal-license-cas') || !payload.includes('CREATE OR REPLACE FUNCTION public.doc201_manual_license_write(')
    || !payload.includes('CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(') || !payload.includes('issue_date_original')) {
  throw new Error('payload slice does not look right')
}

// Each mutation throws if its target is absent, so a control can never silently become a no-op after the migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, () => to)
}
// control for arm d1: the renewal's licence compare-and-swap raise removed (the FIRST such raise in the payload is the renewal's)
const withoutRenewalCas = mutate(payload, /RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';/, 'NULL;', 'the renewal doc201_license_changed raise')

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
  new_issue_date date,
  CONSTRAINT employee_document_events_issue_before_expiry CHECK (new_issue_date IS NULL OR new_expiry IS NULL OR new_issue_date < new_expiry),
  CONSTRAINT employee_document_events_kind_check CHECK (kind IN ('renewed', 'newly_expired', 'new_record', 'manual_edit')),
  CONSTRAINT chk_ede_source CHECK ((kind = 'manual_edit' AND batch_id IS NULL AND submission_id IS NULL)
                                OR (kind <> 'manual_edit' AND (batch_id IS NOT NULL OR submission_id IS NOT NULL))));
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKE must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

-- The PRE-migration state of the three writers: the renewal approval of 20260911140000 (no licence CAS; the payload replaces it), and the
-- hand record writer of 20261105140000 (licence sync).
${applyRenewal}
${recordWriter}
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
-- A: a hand UPDATE with an issue date: issue = the row's issue date, orig = issue_date_original frozen when the dialog opened
CREATE FUNCTION fx.p_upd2(emp int, prev_exp date, expiry date, issue date, orig date, baseline date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'update', 'doc201_type_ids', fx.ids(), 'id', fx.rid(emp), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', fx.eid(emp), 'document_type_id', '${TL}'::uuid, 'expiry_date', prev_exp),
    'prev_license', jsonb_build_object('expiry_date', baseline), 'issue_date_original', orig,
    'row', jsonb_build_object('document_type_id', '${TL}'::uuid, 'document_number', 'N-2', 'issue_date', issue, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', null)) $f$;
CREATE FUNCTION fx.call_sql(p jsonb) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_manual_record_write(%L::jsonb)::text', p) $f$;
-- the import's licence write for one employee (prev = the value its plan expected; JSON null when NULL)
CREATE FUNCTION fx.imp_sql(emp int, prev date, expiry date) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT fx.import_step3(%L::jsonb)', jsonb_build_object('batchId', '${BATCH}'::uuid, 'lescTypeId', '${TL}'::uuid,
    'licenseWrites', jsonb_build_array(jsonb_build_object('employeeId', fx.eid(emp), 'expiry', expiry, 'prevExpiry', prev,
      'event', jsonb_build_object('kind', 'renewed', 'oldExpiry', prev, 'newExpiry', expiry))))) $f$;
-- the renewal approval for a Security License record (is_lesc: the licence dual-write); old = the licence the approver READ
-- prevlic: SQL NULL = the key ABSENT (the old app); otherwise the baseline object the new app sends (prev_license = the RAW licence read)
CREATE FUNCTION fx.ren_sql(emp int, expiry date, old date, send_prev boolean DEFAULT false, prev date DEFAULT NULL) RETURNS text LANGUAGE sql AS $f$
  SELECT format('WITH x AS (SELECT public.doc201_apply_renewal(%L::jsonb)) SELECT ''done'' FROM x', jsonb_build_object(
    'employee_id', fx.eid(emp), 'document_type_id', '${TL}'::uuid, 'submission_id', gen_random_uuid(), 'expiry_date', expiry,
    'is_lesc', true, 'event_kind', 'renewed', 'old_expiry', old, 'new_expiry', expiry)
    || CASE WHEN send_prev THEN jsonb_build_object('prev_license', jsonb_build_object('expiry_date', prev)) ELSE '{}'::jsonb END) $f$;
-- the licence writer (F3 / F5): target, baseline, optional source record
CREATE FUNCTION fx.lw_sql(emp int, expiry date, prev date, src_rec boolean DEFAULT false, src_exp date DEFAULT NULL) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_manual_license_write(%L::jsonb)::text', jsonb_build_object(
    'employee_id', fx.eid(emp), 'expiry_date', expiry, 'prev_license', jsonb_build_object('expiry_date', prev))
    || CASE WHEN src_rec THEN jsonb_build_object('source_record', jsonb_build_object('id', fx.rid(emp), 'expiry_date', src_exp)) ELSE '{}'::jsonb END) $f$;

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
-- A: the newest licence-type event's new_issue_date ('null' when NULL, 'none' without an event) and the record's issue date
CREATE FUNCTION fx.nid(emp int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce((SELECT coalesce(e.new_issue_date::text, 'null') FROM public.employee_document_events e
                    WHERE e.employee_id = fx.eid(emp) AND e.document_type_id = '${TL}' ORDER BY e.created_at DESC, e.id DESC LIMIT 1), 'none') $f$;
CREATE FUNCTION fx.recissue(emp int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce((SELECT coalesce(issue_date::text, 'null') FROM public.employee_document_records
                    WHERE employee_id = fx.eid(emp) AND document_type_id = '${TL}'), 'none') $f$;
-- the licence-type history, oldest first: 'kind:old>new'
CREATE FUNCTION fx.hist(emp int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(e.kind || ':' || coalesce(e.old_expiry::text, '-') || '>' || coalesce(e.new_expiry::text, '-'), ' ' ORDER BY e.created_at, e.id), '')
    FROM public.employee_document_events e WHERE e.employee_id = fx.eid(emp) AND e.document_type_id = '${TL}' $f$;

-- sequential helpers for the retry / smoke arms
CREATE FUNCTION fx.try(sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN EXECUTE sql; RETURN 'ok'; EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE || ':' || SQLERRM; END $f$;
CREATE FUNCTION fx.res(sql text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE r text; BEGIN EXECUTE sql INTO r; RETURN r; END $f$;
`

const connect = `SELECT dblink_connect('holder', ${CONN('lsr_holder')});
SELECT dblink_connect('arm', ${CONN('lsr_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`

// One schedule shared by every race arm: the holder runs its statement in an open transaction, the arm sends its own and is seen BLOCKED,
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
// issue dates (addendum A): I0 = the record's issue date when the dialog opened; I1 / I2 = dates typed in a form
const I0 = '2015-10-01', I1 = '2026-11-20', I2 = '2026-12-05'
const raised = (step, name) => assert(`${out(step)} = 'P0001' AND ${detail(step)} LIKE '%${name}%'`, `${step}: the waiting writer must raise ${name} (P0001), not deadlock or succeed`)

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the payload loads; the renewal CAS raises on a moved licence and passes on a match; the writer syncs once; the ACLs hold',
      check: `
SELECT fx.seed(90, '${L0}', '${L0}', true);
${assert(`fx.try(fx.ren_sql(90, '${W}', '${L0}', true, '${X}')) LIKE 'P0001:%doc201_license_changed%'`, 'smoke: a mismatching baseline must raise')}
${assert(`fx.lic(90) = '${L0}' AND fx.hist(90) = ''`, 'smoke: a refused approval writes nothing')}
${assert(`fx.try(fx.ren_sql(90, '${W}', '${L0}', true, '${L0}')) = 'ok' AND fx.lic(90) = '${W}'`, 'smoke: a matching baseline must write')}
SELECT fx.seed(91, '${L0}', null, false);
${assert(`fx.res(fx.lw_sql(91, '${Y}', '${L0}'))::jsonb = '{"synced": true, "events": 1}'::jsonb AND fx.lic(91) = '${Y}' AND fx.hist(91) = 'manual_edit:${L0}>${Y}'`, 'smoke: the writer syncs once')}
${assert(`NOT has_function_privilege('anon', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE')`, 'smoke: writer is service role only')}
${assert(`NOT has_function_privilege('anon', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')`, 'smoke: renewal is service role only')}`,
      expect: 'pass' },

    // ---- d: hand record write against the renewal approval (c4 / c5 of the previous spec, now WITH prev_license) ----
    { name: 'd1. RACE: hand UPDATE first, approval (prev_license sent) waits on the record and RAISES doc201_license_changed; the retry writes with the correct old_expiry',
      check: schedule('d1', `SELECT fx.seed(1, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(1, '${L0}', '${Y}', '${L0}'))`, `fx.ren_sql(1, '${W}', '${L0}', true, '${L0}')`, `
${raised('d1', 'doc201_license_changed')}
${assert(`fx.lic(1) = '${Y}' AND fx.rec(1) = '${Y}/N-2'`, 'd1: licence and record are the hand\'s (the approval rolled back: no lost update)')}
${assert(`fx.hist(1) = 'manual_edit:${L0}>${Y}'`, 'd1: only the hand event exists (no stale-old_expiry renewed event)')}
SELECT fx.try(fx.ren_sql(1, '${W}', '${Y}', true, '${Y}'));
${assert(`fx.lic(1) = '${W}' AND fx.rec(1) LIKE '${W}/%'`, 'd1 retry: the re-read baseline lets the approval write')}
${assert(`fx.hist(1) = 'manual_edit:${L0}>${Y} renewed:${Y}>${W}'`, 'd1 retry: the renewed event carries the hand date as old_expiry')}`),
      expect: 'pass' },
    { name: 'd1. RACE CONTROL: without the renewal CAS raise the waiting approval overwrites the hand licence (the lost update the CAS closes)',
      payload: withoutRenewalCas,
      check: schedule('d1', `SELECT fx.seed(2, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(2, '${L0}', '${Y}', '${L0}'))`, `fx.ren_sql(2, '${W}', '${L0}', true, '${L0}')`, `
DO $t$ DECLARE got text := fx.lic(2); BEGIN
  IF got = '${W}' THEN RAISE EXCEPTION 'lost update: the unguarded approval overwrote the hand licence, as the control predicts';
  ELSE RAISE EXCEPTION 'control did not bite: licence is [%] outcome [%]', got, ${out('d1')}; END IF;
END $t$;`),
      expectError: 'lost update: the unguarded approval overwrote the hand licence' },
    { name: 'd2. RACE: hand INSERT first (the approval\'s ON CONFLICT DO UPDATE waits on the inserted tuple), then the approval RAISES doc201_license_changed',
      check: schedule('d2', `SELECT fx.seed(3, '${L0}', null, false);`,
        `fx.call_sql(fx.p_ins(3, '${Y}', '${L0}'))`, `fx.ren_sql(3, '${W}', '${L0}', true, '${L0}')`, `
${raised('d2', 'doc201_license_changed')}
${assert(`fx.lic(3) = '${Y}' AND fx.rec(3) = '${Y}/N-2' AND fx.hist(3) = 'manual_edit:${L0}>${Y}'`, 'd2: licence, record and history are the hand\'s alone')}`),
      expect: 'pass' },
    { name: 'd3. RACE: the key ABSENT (old app, migration-first window): hand UPDATE first, the approval overwrites exactly as before',
      check: schedule('d3', `SELECT fx.seed(4, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(4, '${L0}', '${Y}', '${L0}'))`, `fx.ren_sql(4, '${W}', '${L0}')`, `
${assert(`${out('d3')} = 'ok'`, 'd3: the approval must complete (no deadlock, no new refusal)')}
${assert(`fx.lic(4) = '${W}' AND fx.rec(4) LIKE '${W}/%' AND fx.hist(4) = 'manual_edit:${L0}>${Y} renewed:${L0}>${W}'`, 'd3: today\'s behaviour is unchanged when prev_license is absent')}`),
      expect: 'pass' },
    { name: 'd4. RACE: approval first (prev_license sent), hand UPDATE second: the hand edit raises doc201_license_changed (c1 regression with the new payload)',
      check: schedule('d4', `SELECT fx.seed(5, '${L0}', '${W}', true);`,
        `fx.ren_sql(5, '${W}', '${L0}', true, '${L0}')`, `fx.call_sql(fx.p_upd(5, '${W}', '${Z}', '${L0}'))`, `
${raised('d4', 'doc201_license_changed')}
${assert(`fx.lic(5) = '${W}' AND fx.rec(5) LIKE '${W}/%' AND fx.hist(5) = 'renewed:${L0}>${W}'`, 'd4: only the approval wrote')}`),
      expect: 'pass' },

    // ---- e: the licence writer against the renewal approval, both orders ----
    { name: 'e1. RACE: licence writer first, the approval waits at the employee row lock and RAISES (licence = the writer\'s, record rolled back)',
      check: schedule('e1', `SELECT fx.seed(6, '${L0}', '${L0}', true);`,
        `fx.lw_sql(6, '${Y}', '${L0}')`, `fx.ren_sql(6, '${W}', '${L0}', true, '${L0}')`, `
${raised('e1', 'doc201_license_changed')}
${assert(`fx.lic(6) = '${Y}' AND fx.rec(6) = '${L0}/OLD' AND fx.hist(6) = 'manual_edit:${L0}>${Y}'`, 'e1: licence is the writer\'s, the approval\'s record upsert rolled back, one event')}`),
      expect: 'pass' },
    { name: 'e2. RACE: approval first, the licence writer waits at the employee row lock and RAISES doc201_license_changed',
      check: schedule('e2', `SELECT fx.seed(7, '${L0}', '${L0}', true);`,
        `fx.ren_sql(7, '${W}', '${L0}', true, '${L0}')`, `fx.lw_sql(7, '${Z}', '${L0}')`, `
${raised('e2', 'doc201_license_changed')}
${assert(`fx.lic(7) = '${W}' AND fx.hist(7) = 'renewed:${L0}>${W}'`, 'e2: licence and history are the approval\'s alone')}`),
      expect: 'pass' },
    { name: 'e3. RACE: approval first MOVES the record; the writer with source_record waits on the record and RAISES doc201_record_changed',
      check: schedule('e3', `SELECT fx.seed(8, '${L0}', '${Y}', true);`,
        `fx.ren_sql(8, '${W}', '${L0}', true, '${L0}')`, `fx.lw_sql(8, '${Y}', '${L0}', true, '${Y}')`, `
${raised('e3', 'doc201_record_changed')}
${assert(`fx.lic(8) = '${W}' AND fx.rec(8) LIKE '${W}/%' AND fx.hist(8) = 'renewed:${L0}>${W}'`, 'e3: the approval stands, nothing else written')}`),
      expect: 'pass' },
    { name: 'e4. RACE: writer with source_record first (record FOR SHARE, then the employee lock), the approval waits at the record upsert and RAISES (no lock cycle)',
      check: schedule('e4', `SELECT fx.seed(9, '${L0}', '${Y}', true);`,
        `fx.lw_sql(9, '${Y}', '${L0}', true, '${Y}')`, `fx.ren_sql(9, '${W}', '${L0}', true, '${L0}')`, `
${raised('e4', 'doc201_license_changed')}
${assert(`fx.lic(9) = '${Y}' AND fx.rec(9) = '${Y}/OLD' AND fx.hist(9) = 'manual_edit:${L0}>${Y}'`, 'e4: the writer\'s sync stands, the approval rolled back')}`),
      expect: 'pass' },

    // ---- f: the licence writer against the hand record write, both orders ----
    { name: 'f1. RACE: hand record UPDATE first, the licence writer waits at the employee row lock and RAISES doc201_license_changed',
      check: schedule('f1', `SELECT fx.seed(10, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(10, '${L0}', '${Y}', '${L0}'))`, `fx.lw_sql(10, '${Z}', '${L0}')`, `
${raised('f1', 'doc201_license_changed')}
${assert(`fx.lic(10) = '${Y}' AND fx.rec(10) = '${Y}/N-2' AND fx.hist(10) = 'manual_edit:${L0}>${Y}'`, 'f1: the hand record write stands alone')}`),
      expect: 'pass' },
    { name: 'f2. RACE: licence writer first, the hand record UPDATE waits at the employee row lock and RAISES doc201_license_changed (its record write rolls back)',
      check: schedule('f2', `SELECT fx.seed(11, '${L0}', '${L0}', true);`,
        `fx.lw_sql(11, '${Y}', '${L0}')`, `fx.call_sql(fx.p_upd(11, '${L0}', '${W}', '${L0}'))`, `
${raised('f2', 'doc201_license_changed')}
${assert(`fx.lic(11) = '${Y}' AND fx.rec(11) = '${L0}/OLD' AND fx.hist(11) = 'manual_edit:${L0}>${Y}'`, 'f2: the writer stands, the record is unchanged (rolled back)')}`),
      expect: 'pass' },
    { name: 'f3. RACE: hand record UPDATE first, the writer with source_record waits on the record and RAISES doc201_record_changed',
      check: schedule('f3', `SELECT fx.seed(12, '${L0}', '${L0}', true);`,
        `fx.call_sql(fx.p_upd(12, '${L0}', '${Y}', '${L0}'))`, `fx.lw_sql(12, '${L0}', '${L0}', true, '${L0}')`, `
${raised('f3', 'doc201_record_changed')}
${assert(`fx.lic(12) = '${Y}' AND fx.rec(12) = '${Y}/N-2' AND fx.hist(12) = 'manual_edit:${L0}>${Y}'`, 'f3: the hand record write stands alone')}`),
      expect: 'pass' },
    { name: 'f4. RACE: writer with source_record first, the hand record UPDATE waits on the record and RAISES at the employee lock (record unchanged)',
      check: schedule('f4', `SELECT fx.seed(13, '${L0}', '${Y}', true);`,
        `fx.lw_sql(13, '${Y}', '${L0}', true, '${Y}')`, `fx.call_sql(fx.p_upd(13, '${Y}', '${Z}', '${L0}'))`, `
${raised('f4', 'doc201_license_changed')}
${assert(`fx.lic(13) = '${Y}' AND fx.rec(13) = '${Y}/OLD' AND fx.hist(13) = 'manual_edit:${L0}>${Y}'`, 'f4: the writer\'s sync stands, the hand record write rolled back')}`),
      expect: 'pass' },

    // ---- g: the licence writer against the import's licence write, both orders ----
    { name: 'g1. RACE: import first, the licence writer waits at the employee row lock and RAISES doc201_license_changed (licence = the import\'s)',
      check: schedule('g1', `SELECT fx.seed(14, '${L0}', null, false);`,
        `fx.imp_sql(14, '${L0}', '${X}')`, `fx.lw_sql(14, '${Y}', '${L0}')`, `
${raised('g1', 'doc201_license_changed')}
${assert(`fx.lic(14) = '${X}' AND fx.hist(14) = 'renewed:${L0}>${X}'`, 'g1: only the import event, licence = the import\'s')}`),
      expect: 'pass' },
    { name: 'g2. RACE: licence writer first, the import\'s licence write waits at the employee row lock and is classified skipped (licence = the writer\'s)',
      check: schedule('g2', `SELECT fx.seed(15, '${L0}', null, false);`,
        `fx.lw_sql(15, '${Y}', '${L0}')`, `fx.imp_sql(15, '${L0}', '${X}')`, `
${assert(`${out('g2')} = 'ok' AND ${detail('g2')} = 'applied=0 already=0 skipped=1 missing=0 events=0'`, 'g2: the import write must be skipped')}
${assert(`fx.lic(15) = '${Y}' AND fx.hist(15) = 'manual_edit:${L0}>${Y}'`, 'g2: licence and the one event are the writer\'s')}`),
      expect: 'pass' },
    { name: 'g3. RACE: the same against a NULL licence (the writer\'s baseline and the import\'s expected previous value are both JSON null)',
      check: schedule('g3', `SELECT fx.seed(16, null, null, false);`,
        `fx.lw_sql(16, '${Y}', null)`, `fx.imp_sql(16, null, '${X}')`, `
${assert(`${out('g3')} = 'ok' AND ${detail('g3')} = 'applied=0 already=0 skipped=1 missing=0 events=0'`, 'g3: the import write must be skipped')}
${assert(`fx.lic(16) = '${Y}' AND fx.hist(16) = 'manual_edit:->${Y}'`, 'g3: licence and the one event are the writer\'s')}`),
      expect: 'pass' },

    // ---- i: A, the event issue date through the REPLACED hand writer (form intent, never the interleaving) ----
    { name: 'i1. RACE: issue-only hand edit first, the expiry edit (re-sending the prefilled old issue date) waits on the record: no deadlock, the licence-sync event carries NO issue date',
      check: schedule('i1', `SELECT fx.seed(40, '${L0}', '${L0}', true); UPDATE public.employee_document_records SET issue_date = '${I0}' WHERE employee_id = fx.eid(40);`,
        `fx.call_sql(fx.p_upd2(40, '${L0}', '${L0}', '${I1}', '${I0}', '${L0}'))`, `fx.call_sql(fx.p_upd2(40, '${L0}', '${Y}', '${I0}', '${I0}', '${L0}'))`, `
${assert(`${out('i1')} = 'ok' AND ${detail('i1')}::jsonb->>'license_synced' = 'true' AND (${detail('i1')}::jsonb->>'events')::int = 1`, 'i1: the expiry edit must complete and sync (no deadlock)')}
${assert(`fx.lic(40) = '${Y}' AND fx.hist(40) = 'manual_edit:${L0}>${Y}'`, 'i1: the licence moved with ONE event')}
${assert(`fx.nid(40) = 'null'`, 'i1: the form re-sent the prefilled old issue date (original = it): NULL, although the record\'s issue date changed in between')}
${assert(`fx.recissue(40) = '${I0}'`, 'i1: the record itself is last-writer-wins on the issue date, as today')}`),
      expect: 'pass' },
    { name: 'i2. RACE: expiry edit with a typed issue date first, the issue-only edit waits on the record and misses its CAS (row null): the event carries the typed date',
      check: schedule('i2', `SELECT fx.seed(41, '${L0}', '${L0}', true); UPDATE public.employee_document_records SET issue_date = '${I0}' WHERE employee_id = fx.eid(41);`,
        `fx.call_sql(fx.p_upd2(41, '${L0}', '${Y}', '${I1}', '${I0}', '${L0}'))`, `fx.call_sql(fx.p_upd2(41, '${L0}', '${L0}', '${I2}', '${I0}', '${L0}'))`, `
${assert(`${out('i2')} = 'ok' AND ${detail('i2')}::jsonb->'row' = 'null'::jsonb`, 'i2: the stale issue-only edit must return row null (its CAS misses), not deadlock or raise')}
${assert(`fx.lic(41) = '${Y}' AND fx.hist(41) = 'manual_edit:${L0}>${Y}' AND fx.nid(41) = '${I1}'`, 'i2: one event, carrying the issue date typed in the winning form')}
${assert(`fx.recissue(41) = '${I1}'`, 'i2: the record holds the winning form\'s issue date')}`),
      expect: 'pass' },
    { name: 'i3. RACE: licence writer first, the hand edit with a typed issue date waits at the employee lock and RAISES doc201_license_changed: no event, record rolled back',
      check: schedule('i3', `SELECT fx.seed(42, '${L0}', '${L0}', true); UPDATE public.employee_document_records SET issue_date = '${I0}' WHERE employee_id = fx.eid(42);`,
        `fx.lw_sql(42, '${X}', '${L0}')`, `fx.call_sql(fx.p_upd2(42, '${L0}', '${Y}', '${I1}', '${I0}', '${L0}'))`, `
${raised('i3', 'doc201_license_changed')}
${assert(`fx.lic(42) = '${X}' AND fx.hist(42) = 'manual_edit:${L0}>${X}' AND fx.nid(42) = 'null'`, 'i3: only the licence writer\'s event (NULL issue date)')}
${assert(`fx.rec(42) = '${L0}/OLD' AND fx.recissue(42) = '${I0}'`, 'i3: the refused hand edit rolled its record write back (expiry and issue date)')}`),
      expect: 'pass' },

    // ---- h: retry arms (sequential) ----
    { name: 'h1. RETRY: an identical replay of the writer (lost response) succeeds as a no-op: one licence event in total',
      check: `
SELECT fx.seed(17, '${L0}', null, false);
${assert(`fx.res(fx.lw_sql(17, '${Y}', '${L0}'))::jsonb = '{"synced": true, "events": 1}'::jsonb`, 'h1: first write syncs')}
${assert(`fx.res(fx.lw_sql(17, '${Y}', '${L0}'))::jsonb = '{"synced": false, "events": 0}'::jsonb`, 'h1: the identical replay is a no-op')}
${assert(`fx.lic(17) = '${Y}' AND fx.hist(17) = 'manual_edit:${L0}>${Y}'`, 'h1: exactly one event')}`,
      expect: 'pass' },
    { name: 'h2. RETRY: supervisor re-save after a failed profile write: A->B committed, a retry to B is a no-op, a retry to C proceeds under the advanced baseline, a retry to A from the OLD baseline never overwrites silently',
      check: `
SELECT fx.seed(18, '${L0}', null, false);
SELECT fx.res(fx.lw_sql(18, '${Y}', '${L0}'));
${assert(`fx.res(fx.lw_sql(18, '${Y}', '${L0}'))::jsonb = '{"synced": false, "events": 0}'::jsonb`, 'h2: retry to B (same target, stale baseline) is a no-op')}
${assert(`fx.try(fx.lw_sql(18, '${L0}', '${Y}')) = 'ok' AND fx.lic(18) = '${L0}'`, 'h2: typing A back with the advanced baseline B is a real change B -> A')}
${assert(`fx.res(fx.lw_sql(18, '${Z}', '${L0}'))::jsonb = '{"synced": true, "events": 1}'::jsonb AND fx.lic(18) = '${Z}'`, 'h2: C from the advanced baseline A proceeds')}
${assert(`fx.try(fx.lw_sql(18, '${W}', '${Y}')) LIKE 'P0001:%doc201_license_changed%'`, 'h2: a stale baseline against a moved licence raises, never a silent overwrite')}
${assert(`fx.lic(18) = '${Z}' AND fx.hist(18) = 'manual_edit:${L0}>${Y} manual_edit:${Y}>${L0} manual_edit:${L0}>${Z}'`, 'h2: three real changes, three events, in write order')}`,
      expect: 'pass' },
    { name: 'h3. RETRY: an external licence change between attempts still raises doc201_license_changed (nothing is lost silently)',
      check: `
SELECT fx.seed(19, '${L0}', null, false);
SELECT fx.res(fx.lw_sql(19, '${Y}', '${L0}'));
UPDATE public.employees SET license_expiry_date = '${X}' WHERE id = fx.eid(19);
${assert(`fx.try(fx.lw_sql(19, '${Z}', '${Y}')) LIKE 'P0001:%doc201_license_changed%'`, 'h3: a retry against a licence moved by someone else must raise')}
${assert(`fx.lic(19) = '${X}' AND fx.hist(19) = 'manual_edit:${L0}>${Y}'`, 'h3: the external date stands, no new event')}`,
      expect: 'pass' },
  ],
}
