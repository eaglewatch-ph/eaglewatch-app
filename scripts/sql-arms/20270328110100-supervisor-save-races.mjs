// scripts/sql-arms/20270328110100-supervisor-save-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The writes of the Supervisors tab (20270328110000 history + 20270328110100 functions): what one session cannot show, the ORDER of locks
// between overlapping transactions. The one-session proofs (rules, results, history, rights) are supabase/tests/supervisor_position_history.test.sql.
//
// WORLD: the shared store-groups fixture + the real store-group migrations (20261005120000, 20270203090000), the real roster triggers (SA
// uniqueness, territory write lock), the real exit trigger (20260722160000 + 20270309110000), the real allowance table and
// apply_supervisor_allowance, the real reclassify_employee (20261112100000 + 20270124130000) and the real gm_file_movement wrapper, core and
// input list (20270128120000). Stubbed, because none of them takes a lock here: _gm_require, the closed-store and licence helpers. The payload
// is the two migrations. RLS is not modelled (the sessions are the table owner): row and advisory locks do not depend on it.
//
// HARNESS (the dblink holder / arm pattern of 20261108120000-gm-file-movement-race.mjs). Every wait is "until blocked" or "until finished",
// bounded, and a race that did not happen fails the arm. A statement is parked mid-function by a test-only trigger that takes an advisory lock
// the 'bar' session holds (only in the session named sph_parked). Each arm has a CONTROL that runs the same check against a mutated body.
//
//   A   one-person save vs a resignation filed through gm_file_movement, store groups off and on:
//         orders   (1) the save finishes first and stays uncommitted: the filing waits, commits, and removes what the save wrote;
//                  (2) the filing first, uncommitted: the save waits and answers 'departed', no row is written.
//                  CONTROL: the save without its up-front locks writes a row for the person who resigned.
//         window   the save is parked holding the roster locks, the filing takes the employee row and waits for them: the save gives way
//                  ('busy') and the filing commits. CONTROL: the save without NOWAIT waits for the employee row and the filing is the loser.
//   B   the same window against reclassify_employee, store groups off. CONTROL: without NOWAIT reclassify is the deadlock victim.
//   B2  the first list of a new detachment (sync_detachment_supervisors as 20270409100100 leaves it, then 20270417100000) vs reclassify_employee
//       with a slot at that detachment, store groups off: both commit. CONTROL: without 20270417100000 one of them is ended with 40P01.
//   B3  a late first list for a site that already has one, while a resignation holds the named person, store groups on: the list is refused at
//       once and the resignation commits. CONTROL: 20270417100000 without its early refusal waits for the person and the resignation is the loser.
//   C   two first allowances for one person + site: the second waits, one active row. CONTROL: without the advisory lock, 23505.
//   D   the circle of three: a filing for Y, a one-person save for X, a batch for X and Y (save_supervisor_amounts, set_supervisor_since):
//       all three commit. CONTROL: the batch without its up-front people locks closes the circle and one of them fails.
//   E   a cascaded delete of an employee and of a detachment waits for the roster lock another writer holds, and leaves no open history row.
//       CONTROLS: without the territory lock the employee delete does not wait; without the deleted-site step the detachment delete leaves
//       a period open.
import fs from 'node:fs'
import { id, ids, fixture } from '../lib/store-groups-sql-fixture.mjs'
import { assert, slice } from './lib/kit.mjs'

const mig = (name) => `supabase/migrations/${name}`
const read = (name) => fs.readFileSync(mig(name), 'utf8')
const HISTORY = read('20270328110000_supervisor_position_history.sql')
const FNS = read('20270328110100_supervisor_tab_functions.sql')
const CORE = '20270128120000_gm_filing_core.sql'
// only the function patch of 20270409100100: its rights and policies are not what these arms judge
const FIRST_LIST = slice(mig('20270409100100_supervisor_list_function_writes.sql'), 'DO $patch$', '$patch$;')
const PEOPLE_FIRST = read('20270417100000_supervisor_list_people_lock_first.sql')
// the function patch alone (the effects check would refuse it), without the refusal ahead of the people lock
const LATE_LIST_WAITS = once(slice(mig('20270417100000_supervisor_list_people_lock_first.sql'), 'DO $patch$', '$patch$;'),
  'IF NOT v_service AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds', 'IF false AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds')

// ---- control mutations: each must hit exactly the stated number of times, inside one function, or a control could be the real migration ----
function inFunction(name, from, to, times = 1, sql = FNS) {
  const a = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  const b = sql.indexOf('\n$fn$;', a)
  if (a === -1 || b === -1) throw new Error(`control: function ${name} not found`)
  const body = sql.slice(a, b)
  if (body.split(from).length - 1 !== times) throw new Error(`control: expected ${times} x "${from}" in ${name}`)
  return sql.slice(0, a) + body.split(from).join(to) + sql.slice(b)
}
function once(sql, from, to) {
  if (sql.split(from).length !== 2) throw new Error(`control: expected exactly one "${from}"`)
  return sql.replace(from, () => to)
}
const payloadOf = (fns, history = HISTORY) => `${history}\n${fns}`

const SAVE = 'save_supervisor_assignment'
const NO_NOWAIT = payloadOf(inFunction(SAVE, ' NOWAIT;', ';', 3))
// without the advisory lock, the roster statement lock and the employee lock: nothing orders the save behind a filing before it reads
const NO_UP_FRONT = payloadOf([
  "    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));\n",
  "    DELETE FROM public.detachment_supervisors WHERE false;   -- the table's statement locks, the territory lock among them\n",
  "    PERFORM 1 FROM public.employees e WHERE e.id = p_employee_id FOR KEY SHARE NOWAIT;\n    IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;\n",
].reduce((sql, line) => inFunction(SAVE, line, '', 1, sql), FNS))
const NO_ALLOWANCE_LOCK = payloadOf(once(FNS,
  `    || '  PERFORM pg_advisory_xact_lock(hashtextextended(''supervisor_allowance:'' || p_detachment_id::text || '':'' || p_employee_id::text, 0));' || chr(10)\n`, ''))
const AMOUNTS_NO_PEOPLE = payloadOf(inFunction('save_supervisor_amounts', `      PERFORM 1 FROM public.employees x WHERE x.id = r.id FOR KEY SHARE NOWAIT;
      IF NOT FOUND THEN RETURN jsonb_build_object('result', 'stale'); END IF;\n`, '      NULL;\n'))
const SINCE_NO_PEOPLE = payloadOf(inFunction('set_supervisor_since', '      PERFORM 1 FROM public.employees x WHERE x.id = r.id FOR KEY SHARE NOWAIT;\n', '      NULL;\n'))
const NO_DELETED_SITE_STEP = payloadOf(FNS, once(HISTORY, '    PERFORM public.supervisor_history_move(p_employee_id, NULL, NULL, v_day);\n', '    NULL;\n'))

// ---- the world ----------------------------------------------------------------------------------------------------------------------------
const CLIENT = id(900)
const D1 = id(901)
const D2 = id(902)
const CLAIMS = JSON.stringify({ sub: ids.ADMIN, role: 'authenticated' })
const BARRIER = 6740001
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const template = `
CREATE EXTENSION dblink;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $f$;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users VALUES ('${ids.ADMIN}');
ALTER TABLE public.profiles ADD COLUMN admin_classifications text[] NOT NULL DEFAULT '{}';
UPDATE public.profiles SET roles = '{admin,super_admin}' WHERE id = '${ids.ADMIN}';
ALTER TABLE public.employees ADD COLUMN status text NOT NULL DEFAULT 'on_duty', ADD COLUMN start_date date, ADD COLUMN position text,
  ADD COLUMN guard_code text, ADD COLUMN detachment_id uuid;
CREATE TABLE public.admin_section_restrictions (classification text, section_key text, restricted_action text);
CREATE TABLE public.supervisor_profiles (employee_id uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  start_date date, updated_at timestamptz, updated_by uuid);
CREATE TABLE public.employee_employment_episodes (employee_id uuid REFERENCES public.employees(id) ON DELETE CASCADE, end_date date, source text, exit_reason text);
${slice(mig('20261012200000_admin_tier_helpers.sql'), 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[])', '$fn$;')}
${slice(mig('20261128090000_rls_inactive_sweep_a_helpers.sql'), 'CREATE OR REPLACE FUNCTION public.is_admin_tier()', '$fn$;')}
${slice(mig('20270121130000_movement_write_containment.sql'), 'CREATE OR REPLACE FUNCTION public.can_edit_admin_section(p_key text)', '$fn$;')}
${slice(mig('20260812170000_block_materialize_for_terminal_guards.sql'), 'CREATE OR REPLACE FUNCTION public.is_permanent_out_status(', '$function$;')}
${read('20260427080100_employees_status_audit.sql')}
${read('20260521000200_detachment_supervisor_allowance.sql')}
${read('20260521020000_allowance_effective_dates.sql')}
${read('20260604140000_employee_classification_changes.sql')}
${read('20261005120000_store_group_names_schema.sql')}
${read('20270203090000_sa_join_on_supervisors_save.sql')}
${slice(mig('20260504120000_demand_section.sql'), 'CREATE OR REPLACE FUNCTION public.detachment_supervisors_sa_uniqueness()', 'EXECUTE FUNCTION public.detachment_supervisors_sa_uniqueness();')}
${slice(mig('20261121110000_sa_territory_apply.sql'), 'CREATE OR REPLACE FUNCTION public.sa_territory_write_lock()', 'FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_write_lock();')}
${read('20260722160000_clear_supervisor_assignment_on_permanent_out.sql')}
${read('20270309110000_supervisor_exit_snapshots.sql')}
${slice(mig('20270310110000_clear_permanent_out_assignments.sql'), 'CREATE OR REPLACE FUNCTION public.clear_permanent_out_assignments(', '$$;')}
${read('20261112100000_reclassify_employee_atomic.sql')}
${read('20270124130000_reclassify_employee_profiles_lock_first.sql')}

-- the filing: the real wrapper, core and input list; what they call that takes no lock here is a stub
CREATE TABLE public.guard_movement_reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, detachment_id uuid, movement_type text,
  effective_date date, submitted_by uuid, reviewer_id uuid, reviewed_at timestamptz, review_status text, applied_to_status boolean,
  prior_status text, prior_detachment_id uuid, duplicate_of uuid, notes text, reviewer_notes text, ao_control_no text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION public._gm_require(p_right text, p_guard uuid DEFAULT NULL, p_det uuid DEFAULT NULL) RETURNS void LANGUAGE sql AS 'SELECT NULL::void';
CREATE FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean DEFAULT false) RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';
CREATE FUNCTION public.licence_is_posting(text, uuid, text, uuid, boolean) RETURNS boolean LANGUAGE sql AS 'SELECT false';
CREATE FUNCTION public.licence_note_applied_op(uuid, uuid, uuid) RETURNS void LANGUAGE sql AS 'SELECT NULL::void';
${slice(mig(CORE), 'CREATE OR REPLACE FUNCTION public.gm_input_columns(', '$fn$;')}
${slice(mig(CORE), 'CREATE OR REPLACE FUNCTION public._gm_file_movement_core(p jsonb)', '$function$;')}
${slice(mig(CORE), 'CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)', '$function$;')}

INSERT INTO public.clients (id, name) VALUES ('${CLIENT}', 'sph client');
INSERT INTO public.detachments (id, name, status, client_id) VALUES ('${D1}', 'sph one', 'operational', '${CLIENT}'), ('${D2}', 'sph two', 'operational', '${CLIENT}');

CREATE SCHEMA fx;
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text);
CREATE FUNCTION fx.e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('e0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- a supervisor on the day shift at D1
CREATE FUNCTION fx.mk(n int) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employees (id, full_name, employee_type, position, guard_code, start_date, detachment_id)
  VALUES (fx.e(n), 'sph person ' || n, 'supervisor', 'Supervisor', 'SPH' || n, '2020-01-01', '${D1}');
  INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift) VALUES ('${D1}', fx.e(n), 'Supervisor', 'DS') $f$;

-- the statements the sessions send
CREATE FUNCTION fx.save_sql(n int, p_det uuid, p_expected jsonb, p_new jsonb) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.save_supervisor_assignment(%L, %L, %L, %L, NULL)::text', p_det, fx.e(n), p_expected, p_new) $f$;
-- put the person on a second site: the roster insert's foreign keys need the employee row
CREATE FUNCTION fx.add_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT fx.save_sql(n, '${D2}', '{"assigned": false}', '{"position": "Supervisor"}') $f$;
CREATE FUNCTION fx.file_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_file_movement(%L::jsonb)::text', jsonb_build_object('expected_status', 'on_duty',
    'row', jsonb_build_object('guard_id', fx.e(n), 'movement_type', 'resigned', 'detachment_id', '${D1}'::uuid, 'effective_date', ${TODAY}))) $f$;
CREATE FUNCTION fx.reclassify_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.reclassify_employee(%L, ''supervisor'', ''guard'', ''race'')::text', fx.e(n)) $f$;
-- the same person becomes the Security Assistant of D2, which has no list yet
CREATE FUNCTION fx.promote_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.reclassify_employee(%L, ''supervisor'', ''sa'', ''race'', p_detachment_id => %L)::text', fx.e(n), '${D2}') $f$;
CREATE FUNCTION fx.first_list_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT ''done'' FROM (SELECT public.sync_detachment_supervisors(%L, %L)) x', '${D2}',
    jsonb_build_array(jsonb_build_object('employee_id', fx.e(n), 'position', 'Supervisor', 'shift', 'DS'))) $f$;
CREATE FUNCTION fx.allowance_sql(n int, p_amount text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT ''done'' FROM (SELECT public.apply_supervisor_allowance(%L, %L, %L, %L, NULL, NULL)) x', '${D1}', fx.e(n), p_amount, p_amount) $f$;

-- readers
CREATE FUNCTION fx.outcome(p_step text) RETURNS text LANGUAGE sql AS $f$ SELECT outcome FROM fx.out WHERE step = p_step $f$;
CREATE FUNCTION fx.reply(p_step text) RETURNS jsonb LANGUAGE sql AS $f$ SELECT detail::jsonb FROM fx.out WHERE step = p_step AND outcome = 'ok' $f$;
CREATE FUNCTION fx.said() RETURNS text LANGUAGE sql AS $f$ SELECT string_agg(step || '=' || outcome || ' ' || coalesce(detail, ''), ' | ' ORDER BY step) FROM fx.out $f$;
CREATE FUNCTION fx.roster(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.detachment_supervisors WHERE employee_id = fx.e(n) $f$;
CREATE FUNCTION fx.open_periods(n int) RETURNS int LANGUAGE plpgsql AS $f$
BEGIN RETURN (SELECT count(*)::int FROM public.supervisor_position_history WHERE employee_id = fx.e(n) AND ended_on IS NULL); END $f$;
CREATE FUNCTION fx.status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.employees WHERE id = fx.e(n) $f$;

-- the sessions
CREATE FUNCTION fx.conn(p_label text, p_deadlock_timeout text DEFAULT '1s') RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM dblink_connect(p_label, format('dbname=arm user=postgres password=throwaway application_name=sph_%s', p_label));
  PERFORM dblink_exec(p_label, format('SET statement_timeout = ''40s''; SET deadlock_timeout = %L; SET request.jwt.claims = %L', p_deadlock_timeout, '${CLAIMS}'));
END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.send(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_label; END IF; END $f$;
-- a statement run to its end inside the session's open transaction; its result is kept under the session's name
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN INSERT INTO fx.out SELECT p_label, 'ok', r FROM dblink(p_label, p_sql) AS t(r text); END $f$;
-- wait (bounded) until p_waiter's backend is blocked, behind p_holder's when one is named; a statement that ends first did not race
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'sph_' || p_waiter AND (p_holder IS NULL OR h.application_name = 'sph_' || p_holder)) THEN RETURN; END IF;
    EXIT WHEN dblink_is_busy(p_waiter) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, coalesce(p_holder, 'anyone');
END $f$;
-- wait (bounded) for p_label's sent statement and keep how it ended: 'ok' + the result, or the SQLSTATE + message
CREATE FUNCTION fx.finish(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE o text; d text;
BEGIN
  FOR i IN 1..900 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_label; END IF;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_label, o, d);
END $f$;

-- the barrier: in the session named sph_parked only, the named write waits for the lock the 'bar' session holds (its own timeout is long: the
-- function under test sets a 5 s one). A second firing in the same transaction already holds the lock and passes.
CREATE FUNCTION fx.barrier() RETURNS trigger LANGUAGE plpgsql SET lock_timeout = '60s' AS $f$
BEGIN PERFORM pg_advisory_xact_lock(${BARRIER}); RETURN NULL; END $f$;
-- sorts after zz_sa_territory_write_lock: the parked save holds the roster locks
CREATE TRIGGER zzz_fx_barrier BEFORE DELETE ON public.detachment_supervisors FOR EACH STATEMENT
  WHEN (current_setting('application_name') = 'sph_parked') EXECUTE FUNCTION fx.barrier();
CREATE TRIGGER zzz_fx_barrier AFTER INSERT OR UPDATE ON public.detachment_supervisor_allowance FOR EACH ROW
  WHEN (current_setting('application_name') = 'sph_parked') EXECUTE FUNCTION fx.barrier();
CREATE TRIGGER zzz_fx_barrier AFTER INSERT OR UPDATE ON public.supervisor_profiles FOR EACH ROW
  WHEN (current_setting('application_name') = 'sph_parked') EXECUTE FUNCTION fx.barrier();
`

const groups = (on) => (on ? `UPDATE public.clients SET gapless_store_groups = true WHERE id = '${CLIENT}';` : '')
const conn = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const begin = (l) => `SELECT fx.exec('${l}', 'BEGIN');`
const commit = (l) => `SELECT fx.exec('${l}', 'COMMIT');`
const park = `${begin('bar')}\nSELECT fx.exec('bar', 'DO $b$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER}); END $b$');`
const must = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}: %', fx.said(); END IF; END $t$;`

// ---- A, the two arrival orders: person 1 = the save first, person 2 = the filing first -----------------------------------------------------
const checkOrders = `
${conn('save', 'file', 'file2', 'save2')}
${begin('save')}
SELECT fx.call('save', fx.add_sql(1));
SELECT fx.send('file', fx.file_sql(1));
SELECT fx.wait_blocked('file', 'save');
${commit('save')}
SELECT fx.finish('file');
${must(`fx.reply('save') ->> 'result' = 'saved' AND fx.reply('file') ->> 'status' = 'committed'`, 'order 1: the save saves and the filing commits behind it')}
${assert('fx.status(1) = \'resigned\' AND fx.roster(1) = 0 AND fx.open_periods(1) = 0', 'order 1: the filing must remove what the save wrote')}
${begin('file2')}
SELECT fx.call('file2', fx.file_sql(2));
SELECT fx.send('save2', fx.add_sql(2));
SELECT fx.wait_blocked('save2', 'file2');
${commit('file2')}
SELECT fx.finish('save2');
${must(`fx.reply('file2') ->> 'status' = 'committed' AND fx.status(2) = 'resigned' AND fx.roster(2) = 0 AND fx.open_periods(2) = 0`, 'order 2: no row may be left for the person who resigned')}
${assert(`fx.reply('save2') ->> 'result' = 'departed'`, 'order 2: the save must answer departed')}`

// ---- A and B, the window: the parked save holds the roster locks, the other writer takes the employee row and waits for them --------------
// The save's deadlock check is off the table (60 s), so a cycle is always broken at the other writer's expense.
const checkWindow = (otherSql, otherDeadlockTimeout, committed, msg) => `
${conn('bar')}
SELECT fx.conn('parked', '60s');
SELECT fx.conn('other', '${otherDeadlockTimeout}');
${park}
SELECT fx.send('parked', fx.add_sql(1));
SELECT fx.wait_blocked('parked', 'bar');
SELECT fx.send('other', ${otherSql});
SELECT fx.wait_blocked('other', 'parked');
${commit('bar')}
SELECT fx.finish('parked');
SELECT fx.finish('other');
${must(committed, msg)}
${assert(`fx.reply('parked') ->> 'result' = 'busy'`, 'window: the save must give way with busy')}
${assert('fx.roster(1) = 0 AND fx.open_periods(1) = 0', 'window: nothing of the save may be left')}`
const checkFiling = checkWindow('fx.file_sql(1)', '1s', `fx.reply('other') ->> 'status' = 'committed' AND fx.status(1) = 'resigned'`, 'window: the resignation must commit')
const checkReclassify = checkWindow('fx.reclassify_sql(1)', '4s', `fx.outcome('other') = 'ok' AND (SELECT employee_type FROM public.employees WHERE id = fx.e(1)) = 'guard'`, 'window: reclassify must commit')

// ---- B2: the first list is parked at its roster delete (after its row locks), the role change for the same person + site arrives ------------
const checkFirstList = `
${conn('bar')}
SELECT fx.conn('parked', '60s');
SELECT fx.conn('other', '4s');
${park}
SELECT fx.send('parked', fx.first_list_sql(1));
SELECT fx.wait_blocked('parked', 'bar');
SELECT fx.send('other', fx.promote_sql(1));
SELECT fx.wait_blocked('other', 'parked');
${commit('bar')}
SELECT fx.finish('parked');
SELECT fx.finish('other');
${must(`fx.outcome('parked') = 'ok' AND fx.outcome('other') = 'ok'`, 'first list: the list and the role change must both commit')}
${assert(`(SELECT employee_type FROM public.employees WHERE id = fx.e(1)) = 'sa' AND (SELECT array_agg(position) FROM public.detachment_supervisors WHERE employee_id = fx.e(1) AND detachment_id = '${D2}') = ARRAY['Security Assistant']`, 'first list: the later role change must be what is left')}`

// ---- B3: the filing holds person 1, then a first list naming person 1 arrives for D2, which person 2 already leads -------------------------
// The list's own deadlock check is off the table (60 s): if it waits for the person, the resignation is the one that loses.
const checkLateList = `
${conn('file')}
SELECT fx.conn('list', '60s');
${begin('file')}
SELECT fx.exec('file', format('DO $b$ BEGIN PERFORM 1 FROM public.employees WHERE id = %L FOR UPDATE; END $b$', fx.e(1)));
SELECT fx.send('list', fx.first_list_sql(1));
DO $w$ BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN dblink_is_busy('list') = 0
      OR EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'sph_list' AND cardinality(pg_blocking_pids(w.pid)) > 0);
    PERFORM pg_sleep(0.05);
  END LOOP;
END $w$;
SELECT fx.send('file', fx.file_sql(1));
SELECT fx.finish('file');
${commit('file')}
SELECT fx.finish('list');
${must(`fx.reply('file') ->> 'status' = 'committed' AND fx.outcome('list') = 'EWT01'`, 'late list: the resignation must commit and the list must be refused')}
${assert(`fx.status(1) = 'resigned' AND (SELECT array_agg(employee_id) FROM public.detachment_supervisors WHERE detachment_id = '${D2}') = ARRAY[fx.e(2)]`, 'late list: the list that was there must be untouched')}`

// ---- C: two first allowances ---------------------------------------------------------------------------------------------------------------
const checkAllowance = `
${conn('one', 'two')}
${begin('one')}
SELECT fx.call('one', fx.allowance_sql(1, '100'));
SELECT fx.send('two', fx.allowance_sql(1, '200'));
SELECT fx.wait_blocked('two', 'one');
${commit('one')}
SELECT fx.finish('two');
${must(`fx.outcome('one') = 'ok' AND fx.outcome('two') = 'ok'`, 'neither allowance call may fail')}
${assert(`(SELECT count(*) = 1 AND bool_and(effective_to IS NULL AND client_subsidized = '200') FROM public.detachment_supervisor_allowance WHERE employee_id = fx.e(1))`, 'one active row with the later amount')}`

// ---- D: the circle of three. X = person 1 (saved alone and in the batch), Y = person 2 (in the batch, resigning) --------------------------
const circle = (batchSql, saveSql, batchSaved) => `
${conn('bar', 'parked', 'save', 'file')}
${park}
SELECT fx.send('parked', ${batchSql});
SELECT fx.wait_blocked('parked', 'bar');
SELECT fx.send('save', ${saveSql});
SELECT fx.wait_blocked('save', 'parked');
SELECT fx.send('file', fx.file_sql(2));
SELECT fx.wait_blocked('file');
${commit('bar')}
SELECT fx.finish('parked');
SELECT fx.finish('save');
SELECT fx.finish('file');
${must(`fx.reply('file') ->> 'status' = 'committed' AND fx.reply('save') ->> 'result' = 'saved' AND ${batchSaved}`, 'circle: the filing must commit and the save and the batch must both save')}
${assert('fx.status(2) = \'resigned\' AND fx.roster(2) = 0 AND fx.open_periods(2) = 0', 'circle: the resignation must have cleared the roster')}`
const checkCircleAmounts = circle(
  `format('SELECT public.save_supervisor_amounts(%L, %L::jsonb)::text', '${D1}', (SELECT jsonb_agg(jsonb_build_object('employee_id', fx.e(n), 'client_subsidized', '100', 'agency_subsidized', '50', 'expected_client_subsidized', NULL, 'expected_agency_subsidized', NULL) ORDER BY n) FROM generate_series(1, 2) n))`,
  `fx.save_sql(1, '${D1}', '{"shift": "DS"}', '{"shift": "NS"}')`,
  `fx.reply('parked') ->> 'result' = 'saved' AND fx.reply('parked') ->> 'changed' = '2'`)
// X has a date on file (the batch writes it again, which holds the profile row), Y has none (the batch inserts: that needs Y's row)
const checkCircleSince = circle(
  `format('SELECT public.set_supervisor_since(%L::jsonb)::text', jsonb_build_array(
     jsonb_build_object('employee_id', fx.e(1), 'expected', '2021-01-01', 'date', '2021-01-01'),
     jsonb_build_object('employee_id', fx.e(2), 'expected', NULL, 'date', '2021-02-01')))`,
  `fx.save_sql(1, '${D1}', '{"supervisor_since": "2021-01-01"}', '{"supervisor_since": "2021-03-01"}')`,
  `jsonb_path_query_array(fx.reply('parked'), '$[*].result') = '["saved", "saved"]'`)

// ---- E: cascaded deletes against a writer (a save for person 2) that holds the roster lock -------------------------------------------------
const cascade = (deleteSql, after, afterMsg) => `
${conn('writer', 'del')}
${begin('writer')}
SELECT fx.call('writer', fx.add_sql(2));
SELECT fx.send('del', ${deleteSql});
SELECT fx.wait_blocked('del', 'writer');
${assert(`EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'sph_del' AND l.locktype = 'advisory' AND NOT l.granted)`, 'race did not happen: the delete is not waiting on an advisory roster lock')}
${commit('writer')}
SELECT fx.finish('del');
${must(`fx.reply('writer') ->> 'result' = 'saved' AND fx.outcome('del') = 'ok'`, 'cascade: the writer saves and the delete succeeds behind it')}
${assert(after, afterMsg)}`
const checkDeleteEmployee = cascade(
  `format('DELETE FROM public.employees WHERE id = %L', fx.e(1))`,
  `NOT EXISTS (SELECT 1 FROM public.supervisor_position_history WHERE employee_id = fx.e(1)) AND fx.roster(1) = 0`,
  'employee delete: no history row may be left')
const checkDeleteSite = cascade(
  `format('DELETE FROM public.detachments WHERE id = %L', '${D1}')`,
  `(SELECT count(*) = 2 AND bool_and(ended_on IS NOT NULL) FROM public.supervisor_position_history WHERE detachment_id IS NULL AND employee_id IN (fx.e(1), fx.e(2)))`,
  'site delete: no open history row may be left')

const two = 'SELECT fx.mk(1); SELECT fx.mk(2);'
// an arm and its control: the same setup and check; `broken` is what the control changes (a mutated payload, or an inject) and must report
const pair = (name, control, { setup, payload, check, broken, expectError }) => [
  { name, setup, ...(payload && { payload }), check, expect: 'pass' },
  { name: control, setup, check, ...broken, expectError },
]

export default {
  fixture,
  template,
  payload: payloadOf(FNS),
  arms: [
    ...[false, true].flatMap((on) => [
      ...pair(`A. save vs resignation, both arrival orders, store groups ${on ? 'on' : 'off'}: the resignation commits, no row survives it`,
        'A control: the save without its up-front locks writes a row for the person who resigned',
        { setup: `${groups(on)}\n${two}`, check: checkOrders, broken: { payload: NO_UP_FRONT }, expectError: 'order 2: no row may be left' }),
      ...pair(`A. save vs resignation, the filing takes the employee row while the save holds the roster locks, store groups ${on ? 'on' : 'off'}: the save answers busy`,
        'A control: the save without NOWAIT waits for the employee row and the resignation loses',
        { setup: `${groups(on)}\n${two}`, check: checkFiling, broken: { payload: NO_NOWAIT }, expectError: 'window: the resignation must commit' }),
    ]),
    ...pair('B. save vs reclassify_employee, store groups off: no deadlock, reclassify commits, the save answers busy',
      'B control: the save without NOWAIT deadlocks reclassify',
      { setup: two, check: checkReclassify, broken: { payload: NO_NOWAIT }, expectError: 'window: reclassify must commit' }),
    ...pair('B2. first list vs reclassify_employee with a slot at the same new detachment, store groups off: no deadlock, both commit',
      'B2 control: without the people lock first, one of the two is ended as a deadlock (40P01)',
      { setup: two, payload: `${payloadOf(FNS)}\n${FIRST_LIST}\n${PEOPLE_FIRST}`, check: checkFirstList, broken: { payload: `${payloadOf(FNS)}\n${FIRST_LIST}` }, expectError: 'other=40P01' }),
    ...pair('B3. late first list vs a resignation that holds the named person, store groups on: the list is refused at once, the resignation commits',
      'B3 control: without the early refusal the list waits for the person and the resignation is ended as a deadlock (40P01)',
      { setup: `${groups(true)}\n${two}\nINSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift) VALUES ('${D2}', fx.e(2), 'Supervisor', 'DS');`,
        payload: `${payloadOf(FNS)}\n${FIRST_LIST}\n${PEOPLE_FIRST}`, check: checkLateList,
        broken: { payload: `${payloadOf(FNS)}\n${FIRST_LIST}\n${LATE_LIST_WAITS}` }, expectError: 'file=40P01' }),
    ...pair('C. two first allowances for one person + site: the second waits, one active row, neither fails',
      'C control: without the advisory lock the second call fails on the unique index',
      { setup: two, check: checkAllowance, broken: { payload: NO_ALLOWANCE_LOCK }, expectError: 'neither allowance call may fail' }),
    ...pair('D. circle of three with save_supervisor_amounts: all three commit',
      'D control: save_supervisor_amounts without its up-front people locks closes the circle',
      { setup: two, check: checkCircleAmounts, broken: { payload: AMOUNTS_NO_PEOPLE }, expectError: 'circle: the filing must commit and the save and the batch must both save' }),
    ...pair('D. circle of three with set_supervisor_since: all three commit',
      'D control: set_supervisor_since without its up-front people locks closes the circle',
      { setup: `${two}\nINSERT INTO public.supervisor_profiles (employee_id, start_date) VALUES (fx.e(1), '2021-01-01');`, check: checkCircleSince, broken: { payload: SINCE_NO_PEOPLE }, expectError: 'circle: the filing must commit and the save and the batch must both save' }),
    ...pair('E. deleting an employee waits for the roster lock and leaves no history row',
      'E control: without the territory lock the cascade does not wait',
      { setup: two, check: checkDeleteEmployee, broken: { inject: 'DROP TRIGGER zz_sa_territory_write_lock ON public.detachment_supervisors;' }, expectError: 'race did not happen: del never blocked on writer' }),
    ...pair('E. deleting a detachment waits for the roster lock and leaves no open period',
      'E control: without the deleted-site step the periods stay open',
      { setup: two, check: checkDeleteSite, broken: { payload: NO_DELETED_SITE_STEP }, expectError: 'site delete: no open history row may be left' }),
  ],
}
