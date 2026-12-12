// scripts/sql-arms/20261104180000-type-change-marker-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 201 type change vs. renewal marker (migration 20261104180000_doc201_renewal_field_and_type_guard.sql): the CROSS-SESSION proofs
// that a Documents-tab type change (public.doc201_manual_record_write) and a renewal submission stamping its pending marker
// (lib/doc201/renewal-server.ts stampPendingMarker) can never leave a marker on a record of another type, whichever commits first.
// The functional proof (the guard itself, events, nudge reset, grants) is the pgTAP file
// supabase/tests/doc201_renewal_field_and_type_guard.test.sql; this spec holds what one session cannot show: the ORDER of two
// overlapping transactions on one record. Both serialize on the record's row lock, and READ COMMITTED re-evaluates the WHERE of the
// statement that waited, against the row the first one committed. A holder session (dblink 'holder') opens a transaction and runs
// its statement; the arm session (dblink 'arm', ASYNC) runs the other and is seen blocked on the holder (pg_blocking_pids); only then
// does the holder commit. Nothing is timed by sleeping: every wait is "until blocked" or "until finished", bounded, and a race that
// did not happen fails the arm ("race did not happen").
//   i   the holder STAMPS the marker (the stamp-shaped UPDATE: where id, employee and the submission's type A), uncommitted; the arm
//       calls the writer with a type change A -> B and waits. After the commit its WHERE re-reads the marked row: no match, so the
//       call returns {"row": null, "events": 0}; the record stays on A with the marker, no event, no row on B.
//       CONTROL: the writer without the new WHERE line moves the marked record to B (the marker follows it): proves arm i bites.
//   ii  the holder runs the TYPE CHANGE A -> B, uncommitted; the arm runs the stamp-shaped UPDATE (same filter as above) and waits.
//       After the commit the filter re-reads type B: 0 rows updated, so the stamp reports a miss; the record on B carries no marker.
//       CONTROL: the stamp without its type filter updates the moved record (the foreign marker): proves arm ii bites.
// The fixture models the marker's real foreign key (records.pending_renewal_id -> doc201_renewal_submissions) with a minimal
// submissions table; the submission is seeded the way the app does (one pending row for the employee and type A).
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261104180000_doc201_renewal_field_and_type_guard.sql'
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
const payload = slice(MIG, '-- BEGIN doc201-type-change-guard', '-- END doc201-type-change-guard')

// Each mutation throws if its target is absent, so a control can never silently become a no-op after the migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, () => to)
}
// control for arm i: the type-change marker guard removed from the UPDATE's WHERE
const withoutGuard = mutate(
  payload,
  /\n\s+AND \(r\.document_type_id = \(v_row->>'document_type_id'\)::uuid OR r\.pending_renewal_id IS NULL\)/,
  '',
  'the marker guard line')

const id = (n) => `d0c20601-0000-4000-8000-${String(n).padStart(12, '0')}`
const TA = id(9001), TB = id(9002)
const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=20000'`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA fx;
-- Minimal tables with the REAL constraints (unique key; the marker's foreign key; the events CHECKs and batch unique index from
-- 20261031120000). The audit trigger and the other foreign keys are left out: nothing here depends on them.
CREATE TABLE public.doc201_renewal_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL, document_type_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn','confirmed_by_import')));
CREATE UNIQUE INDEX uq_drs_pending ON public.doc201_renewal_submissions (employee_id, document_type_id) WHERE status = 'pending';
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL, document_type_id uuid NOT NULL,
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
  employee_id uuid NOT NULL, document_type_id uuid NOT NULL,
  kind text NOT NULL,
  old_expiry date, new_expiry date, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_document_events_kind_check CHECK (kind IN ('renewed', 'newly_expired', 'new_record', 'manual_edit')),
  CONSTRAINT chk_ede_source CHECK ((kind = 'manual_edit' AND batch_id IS NULL AND submission_id IS NULL)
                                OR (kind <> 'manual_edit' AND (batch_id IS NOT NULL OR submission_id IS NOT NULL))));
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKE must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.eid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20601-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.sid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('d0c20601-0000-4000-8000-' || lpad((n + 500)::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.rid(emp int, typ uuid) RETURNS uuid LANGUAGE sql AS
  $f$ SELECT id FROM public.employee_document_records WHERE employee_id = fx.eid(emp) AND document_type_id = typ $f$;
CREATE FUNCTION fx.ids() RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$ SELECT jsonb_build_array('${TA}'::uuid, '${TB}'::uuid) $f$;
CREATE FUNCTION fx.p_upd(emp int, prev_typ uuid, prev_exp date, typ uuid, expiry date) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('op', 'update', 'doc201_type_ids', fx.ids(), 'id', fx.rid(emp, prev_typ), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', fx.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', null)) $f$;
CREATE FUNCTION fx.call_sql(p jsonb) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_manual_record_write(%L::jsonb)::text', p) $f$;
-- The stamp, in the shape lib/doc201/renewal-server.ts stampPendingMarker sends: by record id, employee AND the submission's type.
-- filter_type = false is the CONTROL (the old, id-only stamp).
CREATE FUNCTION fx.stamp_sql(emp int, typ uuid, filter_type boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.employee_document_records SET pending_renewal_id = %L WHERE id = %L AND employee_id = %L',
                fx.sid(emp), fx.rid(emp, typ), fx.eid(emp))
         || CASE WHEN filter_type THEN format(' AND document_type_id = %L', typ) ELSE '' END $f$;
CREATE FUNCTION fx.stamp_count_sql(emp int, typ uuid, filter_type boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT 'WITH u AS (' || fx.stamp_sql(emp, typ, filter_type) || ' RETURNING id) SELECT count(*)::text FROM u' $f$;

-- Seed one record on type A (no marker, dated in the past) and the pending submission a renewal would hold for it.
CREATE FUNCTION fx.seed(emp int) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date) VALUES (fx.eid(emp), '${TA}', '2026-01-01');
  INSERT INTO public.doc201_renewal_submissions (id, employee_id, document_type_id) VALUES (fx.sid(emp), fx.eid(emp), '${TA}');
END $f$;

-- Holder: a statement inside its open transaction (and the writer call).
CREATE FUNCTION fx.hold(p jsonb) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM * FROM dblink('holder', fx.call_sql(p)) AS t(r text); END $f$;
CREATE FUNCTION fx.hold_sql(sql text) RETURNS text LANGUAGE sql AS $f$ SELECT dblink_exec('holder', sql) $f$;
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
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'tcmr_arm' AND cardinality(pg_blocking_pids(a.pid)) > 0) THEN RETURN; END IF;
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

CREATE FUNCTION fx.plain_history(emp int, typ uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(coalesce(e.old_expiry::text, '-') || '>' || coalesce(e.new_expiry::text, '-'), ' ' ORDER BY e.created_at, e.id), '')
    FROM public.employee_document_events e WHERE e.employee_id = fx.eid(emp) AND e.document_type_id = typ AND e.kind = 'manual_edit' $f$;
`

const connect = `SELECT dblink_connect('holder', ${CONN('tcmr_holder')});
SELECT dblink_connect('arm', ${CONN('tcmr_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
// the one record of an employee: type and marker, as text
const rec = (emp) => `(SELECT document_type_id::text || '/' || coalesce(pending_renewal_id::text, 'none') FROM public.employee_document_records WHERE employee_id = fx.eid(${emp}))`

// ---- arm i schedule (shared with its control): the holder stamps the marker, the arm changes the type A -> B ----
const scenarioI = (emp, finalAssert) => `
${connect}
SELECT fx.seed(${emp});
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_sql(fx.stamp_sql(${emp}, '${TA}', true));
SELECT fx.send_sql('i', fx.call_sql(fx.p_upd(${emp}, '${TA}', '2026-01-01', '${TB}', '2026-09-09')));
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('i');
${finalAssert}`

// ---- arm ii schedule (shared with its control): the holder changes the type A -> B, the arm stamps the marker ----
const scenarioII = (emp, filterType, finalAssert) => `
${connect}
SELECT fx.seed(${emp});
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold(fx.p_upd(${emp}, '${TA}', '2026-01-01', '${TB}', '2026-09-09'));
SELECT fx.send_sql('ii', fx.stamp_count_sql(${emp}, '${TA}', ${filterType}));
SELECT fx.wait_blocked();
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('ii');
${finalAssert}`

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the migration payload loads; a type change of an unmarked record moves it and writes two events; a marked one is refused',
      check: `
SELECT fx.seed(9);
${assert(`(public.doc201_manual_record_write(fx.p_upd(9, '${TA}', '2026-01-01', '${TB}', '2026-09-09'))->>'events')::int = 2`, 'smoke: the unmarked type change must write two events')}
${assert(`fx.plain_history(9, '${TA}') = '2026-01-01>-' AND fx.plain_history(9, '${TB}') = '->2026-09-09'`, 'smoke: events are old to null on A, null to new on B')}
SELECT fx.seed(8);
UPDATE public.employee_document_records SET pending_renewal_id = fx.sid(8) WHERE employee_id = fx.eid(8);
${assert(`public.doc201_manual_record_write(fx.p_upd(8, '${TA}', '2026-01-01', '${TB}', '2026-09-09')) = '{"row": null, "events": 0}'::jsonb`, 'smoke: the marked type change must be refused')}
${assert(`NOT has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')`, 'smoke: grants')}`,
      expect: 'pass' },

    // ---- i: the stamp commits first, the type change waits ----
    { name: 'i. RACE: a type change waiting on another session\'s marker stamp returns row null after the commit (record stays on A with the marker, no event, nothing on B)',
      check: scenarioI(1, `
${assert(`${out('i')} = 'ok' AND ${detail('i')}::jsonb = '{"row": null, "events": 0}'::jsonb`, 'i: the waiting type change must return row null, 0 events')}
${assert(`${rec(1)} = '${TA}/' || fx.sid(1)::text`, 'i: the record must stay on A and keep the marker')}
${assert(`fx.rid(1, '${TB}') IS NULL`, 'i: nothing may exist on B')}
${assert(`fx.plain_history(1, '${TA}') = '' AND fx.plain_history(1, '${TB}') = ''`, 'i: no event may exist on either type')}`),
      expect: 'pass' },
    { name: 'i. RACE CONTROL: without the new WHERE line the waiting type change moves the marked record to B (the marker follows it)',
      payload: withoutGuard,
      check: scenarioI(2, `
DO $t$ DECLARE got text := ${rec(2)}; BEGIN
  IF got = '${TB}/' || fx.sid(2)::text THEN RAISE EXCEPTION 'marker followed: the unguarded writer moved the marked record to B, as the control predicts';
  ELSE RAISE EXCEPTION 'control did not bite: got [%]', got; END IF;
END $t$;`),
      expectError: 'marker followed: the unguarded writer moved the marked record to B' },

    // ---- ii: the type change commits first, the stamp waits ----
    { name: 'ii. RACE: a stamp waiting on another session\'s type change updates 0 rows after the commit (the moved record on B carries no marker)',
      check: scenarioII(3, true, `
${assert(`${out('ii')} = 'ok' AND ${detail('ii')} = '0'`, 'ii: the waiting stamp must update 0 rows')}
${assert(`${rec(3)} = '${TB}/none'`, 'ii: the record must be on B with no marker')}
${assert(`fx.plain_history(3, '${TA}') = '2026-01-01>-' AND fx.plain_history(3, '${TB}') = '->2026-09-09'`, 'ii: the type change wrote its two events')}`),
      expect: 'pass' },
    { name: 'ii. RACE CONTROL: the id-only stamp (no type filter) updates the moved record and hands B the marker of the submission for A',
      check: scenarioII(4, false, `
DO $t$ DECLARE got text := ${rec(4)}; n text := ${detail('ii')}; BEGIN
  IF n = '1' AND got = '${TB}/' || fx.sid(4)::text THEN RAISE EXCEPTION 'foreign marker: the id-only stamp updated the moved record, as the control predicts';
  ELSE RAISE EXCEPTION 'control did not bite: updated [%] record [%]', n, got; END IF;
END $t$;`),
      expectError: 'foreign marker: the id-only stamp updated the moved record' },
  ],
}
