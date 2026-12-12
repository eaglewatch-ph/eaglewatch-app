// scripts/sql-arms/20270108100300-resignation-tag-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Resignation records PR 1 (migration 20270108100300_resignation_filing.sql, #2607): the CROSS-SESSION proofs of its lock order
// (employee row -> letter row -> advisory lock -> tag rows / epoch row). The functional proof is supabase/tests/resignation_filing.test.sql.
//
// THE REAL CODE. The PAYLOAD is the migration file itself: the wrapper, the triggers, the reconcile, the guards, the unique index. The fixture
// holds only the tables (minimal columns, REAL foreign keys incl. both ON DELETE CASCADEs) and ONE model: doc201_manual_record_write is the
// plain INSERT / UPDATE / DELETE of the register row (the real writer's own statements on a letter row are exactly those; its event / licence
// machinery is not under test). The dblink schedule helpers are sliced from the sibling spec 20270105100000-doc201-import-confirm-lock-order.mjs.
//
// SCHEDULE (no sleeping): a HOLDER session runs one step in an open transaction, the ARM session starts the other step ASYNC and is seen BLOCKED
// in pg_locks / pg_blocking_pids (a call that never blocks fails the arm: "race did not happen"), then the holder commits. Outcomes are told
// apart: ok, 40P01 (deadlock), 55P03 (lock timeout), 23505 / 23503 (clean constraint refusals), 'timeout' (stuck).
//
//   e1a  a staff hand tag (uncommitted) vs the wrapper letter insert: the reconcile waits on the unique index, then finds the hand tag: DO NOTHING; one open tag (the hand one).
//   e1b  the wrapper letter insert (uncommitted, automatic tag) vs a staff hand tag: the staff insert waits, then gets a clean 23505; one open tag (the automatic one).
//   e2a  an exit (uncommitted: epoch bumped, advisory held) vs the wrapper letter insert: the filing waits for the advisory lock, reads the committed exit: filed in
//        the new epoch, NO tag.
//   e2b  the wrapper letter insert (uncommitted) vs an exit: the status trigger waits for the advisory lock, then resolves the tag; the filing is in epoch 0 (dead).
//   e3a / e3b  an employee DELETE vs a staff hand tag, both orders: no 40P01; the delete wins (tags cascade away) or the late tag insert gets a clean 23503.
//   e4   an employee DELETE (uncommitted) vs a wrapper letter edit: the edit waits on the employee row, then finds nothing (row null); nothing is left behind.
//   e5   the NAMED RESIDUAL: a raw SQL letter edit (outside the wrapper) vs an employee DELETE: exactly one side loses with 40P01, nothing is half-written.
//   e6a  the wrapper letter DELETE (uncommitted) vs the wrapper letter INSERT for one employee: no 40P01; the insert comes after, one letter, one open tag.
//   e6b  a delete + re-insert (uncommitted) vs a wrapper delete of the OLD record id: no 40P01; the new letter and its single open tag stand.
import fs from 'node:fs'
import base from './20270105100000-doc201-import-confirm-lock-order.mjs'

const MIG = 'supabase/migrations/20270108100300_resignation_filing.sql'
const payload = fs.readFileSync(MIG, 'utf8')
if (!payload.includes('resignation_lock') || !payload.includes('doc201_manual_record_write_as')) throw new Error('migration does not look right')

// the sibling spec's dblink schedule helpers (tables fx.sent / fx.out / fx.waits and the hold_* / send_sql / wait_blocked / finish functions)
const a = base.fixture.indexOf('-- Holder: a query / command inside its open transaction.')
const b = base.fixture.indexOf('-- observation helpers')
const tablesAt = base.fixture.indexOf('CREATE TABLE fx.sent')
if (a < 0 || b < a || tablesAt < 0) throw new Error('sibling helper slices not found')
const helpers = base.fixture.slice(tablesAt, base.fixture.indexOf('\n', base.fixture.indexOf('CREATE TABLE fx.waits'))) + '\n' + base.fixture.slice(a, b)
if (!helpers.includes('fx.wait_blocked') || !helpers.includes('fx.finish')) throw new Error('sibling helper slices do not look right')

const A = 'e5a00000-0000-4000-b000-000000000001'
const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=30000'`
const q = (sql) => `$q$${sql}$q$`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA fx;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT NULL::uuid $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
-- stand-ins for the objects the migration's section 8b (letter-only read policies) replaces / reads: the audit table's jsonb snapshots,
-- storage.objects + storage.foldername, and profiles.roles. The policies are not under test here (the functional test is); they must only load.
CREATE SCHEMA storage;
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text);
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT string_to_array(name, '/') $f$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.employee_document_records_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), new_row jsonb, old_row jsonb);
CREATE TABLE public.employees (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'on_duty', detachment_id uuid);
CREATE TABLE public.document_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), key text NOT NULL UNIQUE, label text NOT NULL, default_validity_months int,
  requires_expiry boolean NOT NULL DEFAULT true, is_required boolean NOT NULL DEFAULT false, applies_to text NOT NULL DEFAULT 'all',
  reminder_days int[] NOT NULL DEFAULT '{60,30,7}', sort_order int NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true);
CREATE TABLE public.employee_document_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid NOT NULL REFERENCES public.document_types(id),
  expiry_date date, updated_by uuid, UNIQUE (employee_id, document_type_id));
CREATE TABLE public.non_conforming_tag_labels (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text NOT NULL UNIQUE, active boolean NOT NULL DEFAULT true, system_key text UNIQUE);
INSERT INTO public.non_conforming_tag_labels (label, system_key) VALUES ('Pending Resignation', 'demand_pending_resignation');
CREATE TABLE public.non_conforming_tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  label_id uuid NOT NULL REFERENCES public.non_conforming_tag_labels(id),
  tag_date date NOT NULL DEFAULT current_date, tagged_by uuid NOT NULL, remarks text, resolved_at timestamptz, resolved_by uuid);

-- MODEL: the register write of doc201_manual_record_write, reduced to its statements on the row
CREATE FUNCTION public.doc201_manual_record_write(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_id uuid;
BEGIN
  IF p->>'op' = 'insert' THEN
    INSERT INTO public.employee_document_records (employee_id, document_type_id, expiry_date, updated_by)
    VALUES ((p->>'employee_id')::uuid, (p->'row'->>'document_type_id')::uuid, (p->'row'->>'expiry_date')::date, (p->'row'->>'updated_by')::uuid) RETURNING id INTO v_id;
  ELSIF p->>'op' = 'update' THEN
    UPDATE public.employee_document_records SET document_type_id = (p->'row'->>'document_type_id')::uuid, expiry_date = (p->'row'->>'expiry_date')::date
     WHERE id = (p->>'id')::uuid RETURNING id INTO v_id;
  ELSE
    DELETE FROM public.employee_document_records WHERE id = (p->>'id')::uuid RETURNING id INTO v_id;
  END IF;
  RETURN jsonb_build_object('row', CASE WHEN v_id IS NULL THEN NULL ELSE jsonb_build_object('id', v_id) END);
END $f$;

${helpers}

CREATE FUNCTION fx.eid(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('e5a00000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.lt() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT id FROM public.document_types WHERE key = 'resignation_letter' $f$;
CREATE FUNCTION fx.lbl() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT id FROM public.non_conforming_tag_labels WHERE system_key = 'demand_pending_resignation' $f$;
CREATE FUNCTION fx.emp(n int) RETURNS void LANGUAGE sql AS $f$ INSERT INTO public.employees (id) VALUES (fx.eid(n)) $f$;
CREATE FUNCTION fx.rid(n int) RETURNS uuid LANGUAGE sql AS $f$ SELECT id FROM public.employee_document_records WHERE employee_id = fx.eid(n) $f$;
-- the wrapper calls, as the app sends them (the statement text for a session)
CREATE FUNCTION fx.w_ins(n int, exp date) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_manual_record_write_as(%L::jsonb, %L)::text', jsonb_build_object('op', 'insert', 'employee_id', fx.eid(n),
    'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', exp, 'updated_by', '${A}'::uuid)), '${A}'::uuid) $f$;
CREATE FUNCTION fx.w_upd(n int, exp date) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_manual_record_write_as(%L::jsonb, %L)::text', jsonb_build_object('op', 'update', 'id', fx.rid(n),
    'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', exp)), '${A}'::uuid) $f$;
CREATE FUNCTION fx.w_del(rec uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_manual_record_write_as(%L::jsonb, %L)::text', jsonb_build_object('op', 'delete', 'id', rec), '${A}'::uuid) $f$;
CREATE FUNCTION fx.hand_tag(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('INSERT INTO public.non_conforming_tags (employee_id, label_id, tagged_by) VALUES (%L, %L, %L) RETURNING id::text', fx.eid(n), fx.lbl(), '${A}'::uuid) $f$;
-- observation
CREATE FUNCTION fx.open_tags(n int) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.non_conforming_tags WHERE employee_id = fx.eid(n) AND resolved_at IS NULL $f$;
CREATE FUNCTION fx.all_tags(n int) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.non_conforming_tags WHERE employee_id = fx.eid(n) $f$;
CREATE FUNCTION fx.letters(n int) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.employee_document_records WHERE employee_id = fx.eid(n) $f$;
CREATE FUNCTION fx.has_emp(n int) RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.employees WHERE id = fx.eid(n)) $f$;
-- plpgsql: the epoch table is created by the payload, after the fixture
CREATE FUNCTION fx.epoch(n int) RETURNS int LANGUAGE plpgsql AS $f$ BEGIN RETURN coalesce((SELECT epoch FROM public.employee_resignation_epochs WHERE employee_id = fx.eid(n)), 0); END $f$;
`

const ACTIVATE = `ALTER TABLE public.document_types DISABLE TRIGGER document_types_resignation_guard;
UPDATE public.document_types SET is_active = true WHERE key = 'resignation_letter';
ALTER TABLE public.document_types ENABLE TRIGGER document_types_resignation_guard;`

const connect = `SELECT dblink_connect('holder', ${CONN('rs_holder')});
SELECT dblink_connect('arm', ${CONN('rs_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const FUTURE = `current_date + 20`
const FUTURE2 = `current_date + 30`

// holder step: 'q' = a statement that returns text (a SELECT / RETURNING), 'x' = a plain command
const holderStep = (kind, sql) => (kind === 'q' ? `SELECT fx.hold_q('holder', ${q(sql)});` : `SELECT dblink_exec('holder', ${q(sql)});`)
// holder runs its step in an open transaction; the arm starts ASYNC (a SQL expression yielding the statement text) and must be seen BLOCKED;
// the holder commits; the arm's outcome is recorded.
const race = (step, seed, holder, armExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
${holder}
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'rs_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}', 'arm');
${tail}`
const wrapSeed = (n) => `SELECT fx.emp(${n}); SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'insert', 'employee_id', fx.eid(${n}),
  'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', ${FUTURE}, 'updated_by', '${A}'::uuid)), '${A}'::uuid);`

const wrapSql = (n) => `SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'insert', 'employee_id', fx.eid(${n}), 'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', ${FUTURE2}, 'updated_by', '${A}'::uuid)), '${A}'::uuid)::text`
const HOLDER_TAG = (n) => `INSERT INTO public.non_conforming_tags (employee_id, label_id, tagged_by) VALUES (fx.eid(${n}), fx.lbl(), '${A}')`
const ok = (step, msg) => assert(`${out(step)} = 'ok'`, msg)
// cycle schedule (e5): the holder takes ONE row lock, the arm starts its statement and is seen blocked, then the holder runs its REAL statement
const cycle = (step, seed, holderLock, armExpr, holderExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(holderLock)});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'rs_arm');
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`

export default {
  fixture,
  payload,
  arms: [
    { name: 'SMOKE: the payload loads on the fixture: five triggers are bound, a wrapper save after activation adds exactly one automatic tag',
      inject: ACTIVATE,
      check: `
${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname IN ('edr_resignation_filing', 'edr_resignation_delete_lock', 'edr_resignation_reconcile', 'tr_employees_resignation_epoch', 'nct_source_guard') AND NOT tgisinternal) = 5`, 'smoke: the five triggers are bound')}
${wrapSeed(90)}
${assert(`fx.open_tags(90) = 1 AND fx.letters(90) = 1`, 'smoke: one letter and one open tag')}`,
      expect: 'pass' },

    // ---- e1: a staff hand tag vs the wrapper letter insert, both orders ----
    { name: 'e1a. RACE: a staff hand tag (uncommitted) vs the wrapper letter insert: the reconcile waits on the unique index, then DO NOTHING; one open tag, the hand one',
      inject: ACTIVATE,
      check: race('e1a', `SELECT fx.emp(1);`, holderStep('x', HOLDER_TAG(1)), `fx.w_ins(1, ${FUTURE})`, `
${ok('e1a', 'e1a: the wrapper insert must complete (no deadlock, no timeout)')}
${assert(`fx.letters(1) = 1 AND fx.open_tags(1) = 1 AND (SELECT count(*) FROM public.non_conforming_tags WHERE employee_id = fx.eid(1) AND resolved_at IS NULL AND source_filing_id IS NULL) = 1`, 'e1a: one letter, ONE open tag, the hand one')}`),
      expect: 'pass' },
    { name: 'e1b. RACE: the wrapper letter insert (uncommitted, automatic tag) vs a staff hand tag: the staff insert waits, then gets a clean 23505; one open tag, the automatic one',
      inject: ACTIVATE,
      check: race('e1b', `SELECT fx.emp(2);`, holderStep('q', wrapSql(2)), 'fx.hand_tag(2)', `
${assert(`${out('e1b')} = '23505'`, 'e1b: the staff insert must lose with a clean 23505')}
${assert(`fx.letters(2) = 1 AND fx.open_tags(2) = 1 AND (SELECT count(*) FROM public.non_conforming_tags WHERE employee_id = fx.eid(2) AND resolved_at IS NULL AND source_filing_id IS NOT NULL) = 1`, 'e1b: one letter, ONE open tag, the automatic one')}`),
      expect: 'pass' },

    // ---- e2: exit vs filing, both orders ----
    { name: 'e2a. RACE: an exit (uncommitted: epoch bumped, advisory held) vs the wrapper letter insert: the filing waits, reads the committed exit, is filed in the new epoch with NO tag',
      inject: ACTIVATE,
      check: race('e2a', `SELECT fx.emp(3);`, holderStep('x', `UPDATE public.employees SET status = 'resigned' WHERE id = fx.eid(3)`), `fx.w_ins(3, ${FUTURE})`, `
${ok('e2a', 'e2a: the wrapper insert must complete')}
${assert(`fx.letters(3) = 1 AND fx.all_tags(3) = 0 AND fx.epoch(3) = 1 AND (SELECT filing_epoch FROM public.employee_document_records WHERE employee_id = fx.eid(3)) = 1`, 'e2a: a filing after the exit is in the new epoch and has no tag')}`),
      expect: 'pass' },
    { name: 'e2b. RACE: the wrapper letter insert (uncommitted) vs an exit: the status trigger waits for the advisory lock, then resolves the tag; the filing stays in epoch 0 (dead)',
      inject: ACTIVATE,
      check: race('e2b', `SELECT fx.emp(4);`, holderStep('q', wrapSql(4)), `$q$UPDATE public.employees SET status = 'resigned' WHERE id = fx.eid(4) RETURNING id::text$q$`, `
${ok('e2b', 'e2b: the exit must complete')}
${assert(`fx.letters(4) = 1 AND fx.open_tags(4) = 0 AND fx.all_tags(4) = 1 AND fx.epoch(4) = 1 AND (SELECT filing_epoch FROM public.employee_document_records WHERE employee_id = fx.eid(4)) = 0`, 'e2b: the tag the filing added is resolved by the exit')}`),
      expect: 'pass' },

    // ---- e3: employee delete vs a staff hand tag, both orders ----
    { name: 'e3a. RACE: a staff hand tag (uncommitted, holds the employee key share) vs an employee DELETE: the delete waits, then wins; the tag cascades away; no 40P01',
      inject: ACTIVATE,
      check: race('e3a', `SELECT fx.emp(5);`, holderStep('x', HOLDER_TAG(5)), `$q$DELETE FROM public.employees WHERE id = fx.eid(5) RETURNING id::text$q$`, `
${ok('e3a', 'e3a: the delete must complete')}
${assert(`NOT fx.has_emp(5) AND fx.all_tags(5) = 0`, 'e3a: the guard and its tag are gone')}`),
      expect: 'pass' },
    { name: 'e3b. RACE: an employee DELETE (uncommitted) vs a staff hand tag: the tag insert waits, then gets a clean 23503; nothing is left behind',
      inject: ACTIVATE,
      check: race('e3b', `SELECT fx.emp(6);`, holderStep('x', `DELETE FROM public.employees WHERE id = fx.eid(6)`), 'fx.hand_tag(6)', `
${assert(`${out('e3b')} = '23503'`, 'e3b: the late tag insert must fail with a clean 23503')}
${assert(`NOT fx.has_emp(6) AND fx.all_tags(6) = 0`, 'e3b: nothing left behind')}`),
      expect: 'pass' },

    // ---- e4: employee delete vs a wrapper letter edit ----
    { name: 'e4. RACE: an employee DELETE (uncommitted) vs a wrapper letter edit: the edit waits on the employee row, then finds nothing (row null); no 40P01, nothing left behind',
      inject: ACTIVATE,
      check: race('e4', wrapSeed(7), holderStep('x', `DELETE FROM public.employees WHERE id = fx.eid(7)`), `fx.w_upd(7, ${FUTURE2})`, `
${ok('e4', 'e4: the wrapper edit must complete')}
${assert(`(${detail('e4')}::jsonb)->'row' = 'null'::jsonb`, 'e4: the edit finds nothing (row null)')}
${assert(`NOT fx.has_emp(7) AND fx.letters(7) = 0 AND fx.all_tags(7) = 0 AND fx.epoch(7) = 0`, 'e4: nothing is left behind')}`),
      expect: 'pass' },

    // ---- e5: the named residual ----
    { name: 'e5. RACE (the NAMED RESIDUAL): a raw SQL letter edit outside the wrapper vs an employee DELETE: exactly one side loses with 40P01, nothing is half-written',
      inject: ACTIVATE,
      // the staff hand-resolved the automatic tag (the accepted residual), so the raw edit's reconcile has a tag to INSERT: its FK check needs the employee row the DELETE holds
      check: cycle('e5', wrapSeed(8) + ` UPDATE public.non_conforming_tags SET resolved_at = now() WHERE employee_id = fx.eid(8);`, `SELECT 1::text FROM public.employee_document_records WHERE employee_id = fx.eid(8) FOR NO KEY UPDATE`,
        `$q$DELETE FROM public.employees WHERE id = fx.eid(8) RETURNING id::text$q$`,
        `$q$UPDATE public.employee_document_records SET expiry_date = current_date + 40 WHERE employee_id = fx.eid(8) RETURNING id::text$q$`, `
DO $t$ BEGIN IF NOT ((${out('e5')} = '40P01') <> (${out('e5_h')} = '40P01') AND ${out('e5')} IN ('ok', '40P01') AND ${out('e5_h')} IN ('ok', '40P01')) THEN RAISE EXCEPTION 'e5: exactly one side must lose with 40P01 and the other complete: arm [%] (%), holder [%] (%)', ${out('e5')}, ${detail('e5')}, ${out('e5_h')}, ${detail('e5_h')}; END IF; END $t$;
${assert(`CASE WHEN ${out('e5')} = '40P01'
              THEN fx.has_emp(8) AND fx.letters(8) = 1 AND (SELECT expiry_date FROM public.employee_document_records WHERE employee_id = fx.eid(8)) = current_date + 40
              ELSE NOT fx.has_emp(8) AND fx.letters(8) = 0 AND fx.all_tags(8) = 0 END`, 'e5: half-written state')}`),
      expect: 'pass' },

    // ---- e6: wrapper delete vs wrapper insert for one employee, both orders: no 40P01 ----
    { name: 'e6a. RACE: the wrapper letter DELETE (uncommitted) vs the wrapper letter INSERT for one employee: the insert waits on the advisory lock, then lands; one letter, one open tag, no 40P01',
      inject: ACTIVATE,
      check: race('e6a', wrapSeed(9), holderStep('q', `SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'delete', 'id', fx.rid(9)), '${A}'::uuid)::text`), `fx.w_ins(9, ${FUTURE2})`, `
${ok('e6a', 'e6a: the insert must complete (no deadlock)')}
${assert(`fx.letters(9) = 1 AND fx.open_tags(9) = 1 AND fx.all_tags(9) = 2`, 'e6a: the later commit stands: one letter, one open tag (the first tag was resolved by the delete)')}`),
      expect: 'pass' },
    { name: 'e6b. RACE: a wrapper delete + re-insert (uncommitted) vs a wrapper delete of the OLD record id: the stale delete waits on the advisory lock, then finds nothing; the new letter and its single open tag stand',
      inject: ACTIVATE,
      check: `
${connect}
${wrapSeed(10)}
CREATE TEMP TABLE e6b_old AS SELECT fx.rid(10) AS id;
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(`SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'delete', 'id', fx.rid(10)), '${A}'::uuid)::text`)});
SELECT fx.hold_q('holder', ${q(wrapSql(10))});
SELECT fx.send_sql('e6b', 'arm', fx.w_del((SELECT id FROM e6b_old)));
SELECT fx.wait_blocked('e6b', 'rs_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('e6b', 'arm');
${ok('e6b', 'e6b: the stale delete must complete (no deadlock)')}
${assert(`fx.letters(10) = 1 AND fx.open_tags(10) = 1 AND fx.rid(10) <> (SELECT id FROM e6b_old)`, 'e6b: the new letter and its single open tag stand')}`,
      expect: 'pass' },
  ],
}
