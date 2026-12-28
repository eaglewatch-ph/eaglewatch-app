// scripts/sql-arms/20270309110000-supervisor-exit-snapshots.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// supervisor_exit_snapshots (20270309110000): a supervisor / SA who leaves permanently has their detachment_supervisors rows deleted by
// clear_supervisor_assignment_on_permanent_out, which now saves what it deletes. The world is the minimal tables that function touches, the
// REAL trigger migration (20260722160000) as the starting state, the REAL role helpers the read policy calls, and the REAL new migration.
// For the two-session race (the dblink pattern of 20261112100000-reclassify-employee-race.mjs) it also loads the REAL roster save
// (sync_detachment_supervisors, 20270203090000) and the REAL BEFORE STATEMENT lock triggers of detachment_supervisors (20261005120000,
// 20261121110000). No client has gapless_store_groups there, so only the unconditional 'sa_territory_write' lock serialises the two.
import fs from 'node:fs'
import { asAuth, asPostgres, asService, assert, id, slice } from './lib/kit.mjs'

const OLD_MIG = fs.readFileSync('supabase/migrations/20260722160000_clear_supervisor_assignment_on_permanent_out.sql', 'utf8')
const MIG = fs.readFileSync('supabase/migrations/20270309110000_supervisor_exit_snapshots.sql', 'utf8')
const helpers = [
  slice('supabase/migrations/20260604140001_rls_p0_is_active_user_and_rpc_guards.sql', 'create or replace function public.is_active_user()', '$$;'),
  slice('supabase/migrations/20261012200000_admin_tier_helpers.sql', 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[])', '$fn$;'),
  slice('supabase/migrations/20261128090000_rls_inactive_sweep_a_helpers.sql', 'CREATE OR REPLACE FUNCTION public.is_admin_tier()', '$fn$;'),
].join('\n')
// the real roster save and the real lock triggers, for the race
const rosterSave = slice('supabase/migrations/20270203090000_sa_join_on_supervisors_save.sql', 'CREATE OR REPLACE FUNCTION public.sync_detachment_supervisors(', '$$;')
const SG_MIG = 'supabase/migrations/20261005120000_store_group_names_schema.sql'
const assignmentLocks = [
  slice(SG_MIG, 'CREATE OR REPLACE FUNCTION public.store_groups_lock_first()', 'RETURN NULL;') + '\nEND $$;',
  slice(SG_MIG, 'CREATE TRIGGER store_groups_lock_sup BEFORE', 'EXECUTE FUNCTION public.store_groups_lock_first();'),
  slice('supabase/migrations/20261121110000_sa_territory_apply.sql', 'CREATE OR REPLACE FUNCTION public.sa_territory_write_lock()',
    'FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_write_lock();'),
].join('\n')
const EFFECTS_CHECK = slice('supabase/migrations/20270309110000_supervisor_exit_snapshots.sql', 'DO $check$', '$check$;')

// Each mutation must hit exactly once, or a control could silently become the real migration.
export function mutate(sql, from, to) {
  if (sql.split(from).length !== 2) throw new Error(`control: expected exactly one "${from}"`)
  return sql.replace(from, () => to)
}
const MIG_ANY_DATE = mutate(MIG, 'AND x.effective_from <= v_today', '')
const MIG_ANY_END = mutate(MIG, 'AND (x.effective_to IS NULL OR x.effective_to >= v_today)', '')
const MIG_NO_LOCK_FIRST = mutate(MIG, 'DELETE FROM public.detachment_supervisors WHERE false;', '')

export const D1 = id(101), D2 = id(102)
export const SA = 1, SUP = 2, GUARD = 3, SA2 = 4
export const ADMIN = 900, PLAIN = 901, GONE_ADMIN = 902, MANAGER = 903
export const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=exit_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $f$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
ALTER ROLE service_role BYPASSRLS;
-- the old Supabase default: a new table is born open to every API role, so the migration's own REVOKE has to close it
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.employees (id uuid PRIMARY KEY, employee_type text NOT NULL, status text NOT NULL DEFAULT 'on_duty');
CREATE TABLE public.detachment_supervisors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  position text, promotion_order_label text, shift text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.detachment_supervisor_allowance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  client_subsidized text, agency_subsidized text, effective_from date NOT NULL, effective_to date, updated_at timestamptz NOT NULL DEFAULT now());
${helpers}
${OLD_MIG}
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $f$;
CREATE TABLE public.clients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), gapless_store_groups boolean NOT NULL DEFAULT false);
CREATE FUNCTION public.can_edit_admin_section(p_section text) RETURNS boolean LANGUAGE sql STABLE AS 'SELECT false';
${assignmentLocks}
${rosterSave}

INSERT INTO public.detachments VALUES ('${D1}', 'Det One'), ('${D2}', 'Det Two');
INSERT INTO public.employees (id, employee_type) VALUES ('${id(SA)}', 'sa'), ('${id(SUP)}', 'supervisor'), ('${id(GUARD)}', 'guard'), ('${id(SA2)}', 'sa');
INSERT INTO public.profiles VALUES ('${id(ADMIN)}', '{admin}', 'active'), ('${id(PLAIN)}', '{guard,sa,supervisor}', 'active'),
  ('${id(GONE_ADMIN)}', '{admin}', 'inactive'), ('${id(MANAGER)}', '{department_manager}', 'active');

CREATE SCHEMA fx;
GRANT USAGE ON SCHEMA fx TO anon, authenticated, service_role;
-- run a statement as the current role and say how it ended: 'ok <rows>' or the SQLSTATE
CREATE FUNCTION fx.try(p_sql text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE n bigint;
BEGIN
  EXECUTE p_sql;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN 'ok ' || n;
EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE;
END $f$;
-- the dblink sessions of the race
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
-- wait until p_waiter's backend is blocked behind p_holder's (bounded); a race that did not happen fails the arm
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'exit_' || p_waiter AND h.application_name = 'exit_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- wait for p_label's sent statement to finish (bounded); its error, if any, fails the arm
CREATE FUNCTION fx.finish(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_label; END IF;
  PERFORM * FROM dblink_get_result(p_label) AS t(r text);
END $f$;
`

export const assign = (emp, det, position = 'Security Assistant', shift = 'DS') =>
  `INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift) VALUES ('${det}', '${id(emp)}', '${position}', '${shift}');`
export const rate = (emp, det, client, from, updatedAt = 'now()', to = 'NULL') =>
  `INSERT INTO public.detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, agency_subsidized, effective_from, effective_to, updated_at)
   VALUES ('${det}', '${id(emp)}', '${client}', 'agency ${client}', ${from}, ${to}, ${updatedAt});`
export const setStatus = (emp, status) => `UPDATE public.employees SET status = '${status}' WHERE id = '${id(emp)}';`
export const snaps = (emp, extra = 'true') => `(SELECT count(*) FROM public.supervisor_exit_snapshots WHERE employee_id = '${id(emp)}' AND ${extra})`
export const slots = (emp) => `(SELECT count(*) FROM public.detachment_supervisors WHERE employee_id = '${id(emp)}')`
export const bare = 'detachment_id IS NULL AND detachment_name IS NULL AND position IS NULL AND shift IS NULL AND client_subsidized IS NULL AND agency_subsidized IS NULL AND allowance_effective_from IS NULL'
export const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
export const visible = '(SELECT count(*) FROM public.supervisor_exit_snapshots)'

// the session time zone is far behind Manila on purpose: a "today" taken from the session date would drop today's rate
const rateArm = `
SET TimeZone = 'Etc/GMT+12';
${assign(SA, D1)}
${rate(SA, D1, 'old', `DATE '2020-01-01'`)}
${rate(SA, D1, 'superseded', TODAY, `now() - interval '1 hour'`)}
${rate(SA, D1, 'current', TODAY)}
${rate(SA, D1, 'future', `${TODAY} + 1`)}
${rate(SA, D2, 'other store', TODAY, `now() + interval '1 hour'`)}
${setStatus(SA, 'resigned')}
${assert(`${slots(SA)} = 0`, 'exit: the assignment row must still be deleted')}
${assert(`${snaps(SA)} = 1 AND ${snaps(SA, `exit_status = 'resigned' AND detachment_id = '${D1}' AND detachment_name = 'Det One' AND position = 'Security Assistant' AND shift = 'DS' AND exited_at IS NOT NULL`)} = 1`, 'exit: the deleted post must be saved')}
${assert(`${snaps(SA, `client_subsidized = 'current' AND agency_subsidized = 'agency current' AND allowance_effective_from = ${TODAY}`)} = 1`, 'exit: the saved rate must be the latest one of this store in force today')}`

// only closed or not yet started ranges at exit: nothing is in force, so no rate; a range ending today still is
const endedRateArm = `
SET TimeZone = 'Etc/GMT+12';
${assign(SA, D1)}
${assign(SA2, D1)}
${assign(SUP, D1)}
${rate(SA, D1, 'expired', `DATE '2020-01-01'`, 'now()', `${TODAY} - 1`)}
${rate(SA2, D1, 'before the gap', `DATE '2020-01-01'`, 'now()', `${TODAY} - 10`)}
${rate(SA2, D1, 'after the gap', `${TODAY} + 1`)}
${rate(SUP, D1, 'last day', `DATE '2020-01-01'`, 'now()', TODAY)}
${setStatus(SA, 'resigned')}
${setStatus(SA2, 'resigned')}
${setStatus(SUP, 'resigned')}
${assert(`${snaps(SA, `detachment_name = 'Det One' AND client_subsidized IS NULL AND agency_subsidized IS NULL AND allowance_effective_from IS NULL`)} = 1`, 'ended rate: an expired rate must not be saved')}
${assert(`${snaps(SA2, `detachment_name = 'Det One' AND client_subsidized IS NULL AND agency_subsidized IS NULL AND allowance_effective_from IS NULL`)} = 1`, 'ended rate: an exit in the gap before a future rate saves no rate')}
${assert(`${snaps(SUP, `client_subsidized = 'last day'`)} = 1`, 'ended rate: a range that ends today is still in force')}`

const newest = (emp) => `FROM public.supervisor_exit_snapshots WHERE employee_id = '${id(emp)}' ORDER BY exited_at DESC LIMIT 1`

// The roster save replaces the SA's assignment (delete + reinsert, shift DS to NS) and is still uncommitted when the SA is offboarded.
const raceRosterSave = `
${assign(SA, D1)}
SELECT fx.conn('holder');
SELECT fx.conn('arm');
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.call('holder', 'SELECT set_config(''request.jwt.claims'', ''{"role":"service_role"}'', false)');
SELECT fx.call('holder', 'SELECT ''saved'' FROM (SELECT public.sync_detachment_supervisors(''${D1}'', ''[{"employee_id":"${id(SA)}","position":"Security Assistant","shift":"NS"}]''::jsonb)) s');
SELECT dblink_send_query('arm', 'UPDATE public.employees SET status = ''resigned'' WHERE id = ''${id(SA)}''');
SELECT fx.wait_blocked('arm', 'holder');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('arm');
${assert(`(SELECT status FROM public.employees WHERE id = '${id(SA)}') = 'resigned'`, 'race setup: the offboarding must commit')}`

const readArm = `
${assign(SA, D1)}
${setStatus(SA, 'resigned')}
${asAuth(ADMIN)}
${assert(`${visible} = 1`, 'read: an active admin must see the row')}
${asAuth(MANAGER)}
${assert(`${visible} = 1`, 'read: an active department manager must see the row')}
${asAuth(PLAIN)}
${assert(`${visible} = 0`, 'read: a non-admin must see zero rows')}
${asAuth(GONE_ADMIN)}
${assert(`${visible} = 0`, 'read: a deactivated admin must see zero rows')}
${asAnon}
${assert(`fx.try('SELECT 1 FROM public.supervisor_exit_snapshots') = '42501'`, 'read: anon must be refused')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    // catches: a migration that fails on apply, or leaves the table open to the API roles it was born granted to
    { name: 'the migration applies and its effects check passes, undoing the born-open table grants', check: '', expect: 'pass' },

    // catches: the post being deleted and lost; a future-dated, superseded or other store's rate being saved as the last one
    { name: 'EXIT: the assignment is deleted AND saved with this store\'s rate in force today', check: rateArm, expect: 'pass' },
    { name: 'EXIT CONTROL: without the date filter the future rate is saved', payload: MIG_ANY_DATE, check: rateArm,
      expectError: 'exit: the saved rate must be the latest one of this store' },

    // catches: a rate that already ended (or has not started) being saved for good as the one in force at the exit
    { name: 'EXIT: an expired rate and a gap before a future rate save no rate; a range ending today is saved', check: endedRateArm, expect: 'pass' },
    { name: 'EXIT CONTROL: without the end-date filter the expired rate is saved', payload: MIG_ANY_END, check: endedRateArm,
      expectError: 'ended rate: an expired rate must not be saved' },

    // catches: only one of two posts being kept; a post with no allowance row being deleted but not saved
    { name: 'two assignments give two rows with one exited_at, the one with no allowance included', check: `
${assign(SUP, D1, 'Detachment Commander', 'DS')}
${assign(SUP, D2, 'Assistant Commander', 'NS')}
${rate(SUP, D1, 'one', `DATE '2025-01-01'`)}
${setStatus(SUP, 'dismissed')}
${assert(`${slots(SUP)} = 0 AND ${snaps(SUP)} = 2`, 'two posts: both must be deleted and saved')}
${assert(`(SELECT count(DISTINCT exited_at) FROM public.supervisor_exit_snapshots) = 1`, 'two posts: one exit must share one exited_at')}
${assert(`${snaps(SUP, `detachment_name = 'Det One' AND position = 'Detachment Commander' AND client_subsidized = 'one'`)} = 1`, 'two posts: the first post and its rate')}
${assert(`${snaps(SUP, `detachment_name = 'Det Two' AND position = 'Assistant Commander' AND shift = 'NS' AND client_subsidized IS NULL AND agency_subsidized IS NULL AND allowance_effective_from IS NULL`)} = 1`, 'two posts: the post with no allowance keeps an empty rate')}`,
      expect: 'pass' },

    // catches: an exit with no post leaving nothing behind (an older exit's post then reads as this one's), or every guard exit adding a row
    { name: 'no assignment: an SA and a supervisor get one row with no post, a guard gets none', check: `
${setStatus(SA, 'backout')}
${setStatus(SUP, 'deceased')}
${setStatus(GUARD, 'resigned')}
${assert(`${snaps(SA)} = 1 AND ${snaps(SA, `exit_status = 'backout' AND exited_at IS NOT NULL AND ${bare}`)} = 1`, 'bare: the SA needs one row with no post')}
${assert(`${snaps(SUP)} = 1 AND ${snaps(SUP, `exit_status = 'deceased' AND ${bare}`)} = 1`, 'bare: the supervisor needs one row with no post')}
${assert(`${snaps(GUARD)} = 0`, 'bare: a guard with no assignment gets no row')}`,
      expect: 'pass' },

    // catches: a status correction (resigned to dismissed) adding an empty row that hides the post saved at the exit
    { name: 'permanent-out to permanent-out with nothing to delete adds nothing', check: `
${assign(SA, D1)}
${setStatus(SA, 'resigned')}
${setStatus(SA, 'dismissed')}
${assert(`${snaps(SA)} = 1 AND ${snaps(SA, `exit_status = 'resigned' AND detachment_name = 'Det One'`)} = 1`, 'correction: only the row of the exit itself')}
${setStatus(SA2, 'awol_permanent')}
${setStatus(SA2, 'dismissed')}
${assert(`${snaps(SA2)} = 1`, 'correction: a bare exit stays one row')}`,
      expect: 'pass' },

    // catches: a status correction after a stale roster save re-added the person replacing the exit's saved posts with the re-added one
    { name: 'a correction after a stale roster re-add deletes the assignment and leaves the exit\'s rows as they were', check: `
${assign(SA, D1)}
${setStatus(SA, 'resigned')}
${setStatus(SA2, 'resigned')}
CREATE TEMP TABLE first_exit AS SELECT * FROM public.supervisor_exit_snapshots;
${assign(SA, D2, 'Security Assistant', 'NS')}
${assign(SA2, D2, 'Security Assistant', 'NS')}
${setStatus(SA, 'dismissed')}
${setStatus(SA2, 'dismissed')}
${assert(`${slots(SA)} = 0 AND ${slots(SA2)} = 0`, 're-add: the re-added assignment must still be deleted')}
${assert(`NOT EXISTS (SELECT * FROM public.supervisor_exit_snapshots EXCEPT SELECT * FROM first_exit) AND ${visible} = 2`, 're-add: the first exit rows must be unchanged, with nothing newer')}`,
      expect: 'pass' },

    // catches: skipping the save on every correction, which would lose the post of someone who left before the table existed
    { name: 'a stuck assignment with no saved row is saved on a status correction',
      setup: `UPDATE public.employees SET status = 'resigned' WHERE id = '${id(SA)}';\n${assign(SA, D1)}`,
      check: `
${setStatus(SA, 'dismissed')}
${assert(`${slots(SA)} = 0 AND ${snaps(SA)} = 1 AND ${snaps(SA, `exit_status = 'dismissed' AND detachment_name = 'Det One' AND position = 'Security Assistant'`)} = 1`, 'stuck: the post must be deleted and saved')}`,
      expect: 'pass' },

    // catches: two exits of one transaction sharing exited_at, so the first exit's post is read as the second's
    { name: 'out, back and out again in one transaction are two exits, the later one newest', check: `
${assign(SA, D1)}
BEGIN;
${setStatus(SA, 'resigned')}
${setStatus(SA, 'on_duty')}
${setStatus(SA, 'resigned')}
COMMIT;
${assert(`${snaps(SA)} = 2 AND (SELECT count(DISTINCT exited_at) FROM public.supervisor_exit_snapshots) = 2`, 'one transaction: the two exits must have different exited_at')}
${assert(`(SELECT detachment_name IS NULL ${newest(SA)})`, 'one transaction: the second exit, with no post, must be the newest')}`,
      expect: 'pass' },

    // catches: an offboarding that runs while a roster save is uncommitted missing the re-inserted row (the person stays assigned, no post saved)
    { name: 'RACE: offboarding behind an uncommitted roster save deletes AND saves the replacement assignment', check: `
${raceRosterSave}
${assert(`${slots(SA)} = 0`, 'race: the replacement assignment must be deleted')}
${assert(`${snaps(SA)} = 1 AND ${snaps(SA, `detachment_name = 'Det One' AND position = 'Security Assistant' AND shift = 'NS'`)} = 1`, 'race: the replacement must be saved, with no bare row')}`,
      expect: 'pass' },
    { name: 'RACE CONTROL: without the no-op statement the replacement stays assigned and a bare row is written', payload: MIG_NO_LOCK_FIRST, check: `
${raceRosterSave}
${assert(`${slots(SA)} = 1`, 'race control: the replacement assignment should have survived')}
${assert(`${snaps(SA)} = 1 AND ${snaps(SA, bare)} = 1`, 'race control: a bare row should have been written')}`,
      expect: 'pass' },

    // catches: a rehired SA's second exit being swallowed, so HR reads the first exit's post
    { name: 'a second exit after a return gets its own newer row, with or without a post', check: `
${assign(SA, D1)}
${setStatus(SA, 'resigned')}
${setStatus(SA, 'on_duty')}
${assign(SA, D2, 'Security Assistant', 'NS')}
${setStatus(SA, 'resigned')}
${assert(`${snaps(SA)} = 2 AND (SELECT detachment_name FROM public.supervisor_exit_snapshots WHERE employee_id = '${id(SA)}' ORDER BY exited_at DESC LIMIT 1) = 'Det Two'`, 'return: the newest row must be the second post')}
${setStatus(SA, 'on_duty')}
${setStatus(SA, 'resigned')}
${assert(`${snaps(SA)} = 3 AND (SELECT detachment_name IS NULL FROM public.supervisor_exit_snapshots WHERE employee_id = '${id(SA)}' ORDER BY exited_at DESC LIMIT 1)`, 'return: an exit with no post must be the newest row')}`,
      expect: 'pass' },

    // catches: leave or suspension stripping the post, or being recorded as an exit
    { name: 'a non-permanent status change does nothing', check: `
${assign(SA, D1)}
${setStatus(SA, 'on_leave')}
${setStatus(SA2, 'on_leave')}
${assert(`${slots(SA)} = 1 AND (SELECT count(*) FROM public.supervisor_exit_snapshots) = 0`, 'leave: the post stays and nothing is saved')}`,
      expect: 'pass' },

    // catches: a store merge (which deletes the old store row) erasing the saved row or being blocked by it
    { name: 'deleting the store keeps the saved row and its store name', check: `
${assign(SA, D1)}
${setStatus(SA, 'resigned')}
DELETE FROM public.detachments WHERE id = '${D1}';
${assert(`${snaps(SA, `detachment_id IS NULL AND detachment_name = 'Det One' AND position = 'Security Assistant'`)} = 1`, 'store delete: the row and its name must survive')}`,
      expect: 'pass' },

    // catches: the saved pay rates being readable by guards, supervisors, deactivated admins or the public key; HR unable to read them
    { name: 'READ: active admin tier reads; non-admin and deactivated admin see zero rows; anon is refused', check: readArm, expect: 'pass' },
    { name: 'READ CONTROL: with an open policy a non-admin sees the row', check: readArm,
      inject: `ALTER POLICY "supervisor_exit_snapshots: admin tier read" ON public.supervisor_exit_snapshots USING (true);`,
      expectError: 'read: a non-admin must see zero rows' },

    // catches: a signed-in session rewriting the saved history; the trigger losing SECURITY DEFINER, which would block the status change itself
    { name: 'WRITE: a signed-in admin cannot insert, update or delete; service_role can; a session\'s status change still saves the row', check: `
${assign(SA, D1)}
${asAuth(ADMIN)}
${setStatus(SA, 'resigned')}
${assert(`${visible} = 1`, 'write: the status change from a session must save the row')}
${assert(`fx.try('INSERT INTO public.supervisor_exit_snapshots (employee_id, exited_at, exit_status) VALUES (''${id(SA)}'', now(), ''resigned'')') = '42501'`, 'write: a session insert must be refused')}
${assert(`fx.try('UPDATE public.supervisor_exit_snapshots SET position = ''x''') = '42501'`, 'write: a session update must be refused')}
${assert(`fx.try('DELETE FROM public.supervisor_exit_snapshots') = '42501'`, 'write: a session delete must be refused')}
${asService}
${assert(`fx.try('INSERT INTO public.supervisor_exit_snapshots (employee_id, exited_at, exit_status) VALUES (''${id(SA)}'', now(), ''resigned'')') = 'ok 1'`, 'write: service_role must be able to insert')}
${assert(`fx.try('UPDATE public.supervisor_exit_snapshots SET position = ''x''') = 'ok 2'`, 'write: service_role must be able to update')}
${assert(`fx.try('DELETE FROM public.supervisor_exit_snapshots') = 'ok 2'`, 'write: service_role must be able to delete')}
${asPostgres}`,
      expect: 'pass' },

    // catches: the effects check going quiet, so a bad grant or RLS state on a live apply passes unnoticed
    { name: 'EFFECTS CHECK CONTROL: a session write grant and RLS off are both reported in one raise',
      inject: `GRANT INSERT ON public.supervisor_exit_snapshots TO authenticated;\nALTER TABLE public.supervisor_exit_snapshots DISABLE ROW LEVEL SECURITY;`,
      check: EFFECTS_CHECK, expectError: '2 supervisor_exit_snapshots problem(s)' },
  ],
}
