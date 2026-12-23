// scripts/sql-arms/20270309110000-supervisor-exit-snapshots.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// supervisor_exit_snapshots (20270309110000): a supervisor / SA who leaves permanently has their detachment_supervisors rows deleted by
// clear_supervisor_assignment_on_permanent_out, which now saves what it deletes. The world is the minimal tables that function touches, the
// REAL trigger migration (20260722160000) as the starting state, the REAL role helpers the read policy calls, and the REAL new migration.
import fs from 'node:fs'
import { asAuth, asPostgres, asService, assert, id, slice } from './lib/kit.mjs'

const OLD_MIG = fs.readFileSync('supabase/migrations/20260722160000_clear_supervisor_assignment_on_permanent_out.sql', 'utf8')
const MIG = fs.readFileSync('supabase/migrations/20270309110000_supervisor_exit_snapshots.sql', 'utf8')
const helpers = [
  slice('supabase/migrations/20260604140001_rls_p0_is_active_user_and_rpc_guards.sql', 'create or replace function public.is_active_user()', '$$;'),
  slice('supabase/migrations/20261012200000_admin_tier_helpers.sql', 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[])', '$fn$;'),
  slice('supabase/migrations/20261128090000_rls_inactive_sweep_a_helpers.sql', 'CREATE OR REPLACE FUNCTION public.is_admin_tier()', '$fn$;'),
].join('\n')
const EFFECTS_CHECK = slice('supabase/migrations/20270309110000_supervisor_exit_snapshots.sql', 'DO $check$', '$check$;')

// Each mutation must hit exactly once, or a control could silently become the real migration.
function mutate(sql, from, to) {
  if (sql.split(from).length !== 2) throw new Error(`control: expected exactly one "${from}"`)
  return sql.replace(from, () => to)
}
const MIG_ANY_DATE = mutate(MIG, 'AND x.effective_from <= v_today', '')

const D1 = id(101), D2 = id(102)
const SA = 1, SUP = 2, GUARD = 3, SA2 = 4
const ADMIN = 900, PLAIN = 901, GONE_ADMIN = 902, MANAGER = 903
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const fixture = `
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
`

const assign = (emp, det, position = 'Security Assistant', shift = 'DS') =>
  `INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift) VALUES ('${det}', '${id(emp)}', '${position}', '${shift}');`
const rate = (emp, det, client, from, updatedAt = 'now()') =>
  `INSERT INTO public.detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, agency_subsidized, effective_from, updated_at)
   VALUES ('${det}', '${id(emp)}', '${client}', 'agency ${client}', ${from}, ${updatedAt});`
const setStatus = (emp, status) => `UPDATE public.employees SET status = '${status}' WHERE id = '${id(emp)}';`
const snaps = (emp, extra = 'true') => `(SELECT count(*) FROM public.supervisor_exit_snapshots WHERE employee_id = '${id(emp)}' AND ${extra})`
const slots = (emp) => `(SELECT count(*) FROM public.detachment_supervisors WHERE employee_id = '${id(emp)}')`
const bare = 'detachment_id IS NULL AND detachment_name IS NULL AND position IS NULL AND shift IS NULL AND client_subsidized IS NULL AND agency_subsidized IS NULL AND allowance_effective_from IS NULL'
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const visible = '(SELECT count(*) FROM public.supervisor_exit_snapshots)'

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
${assert(`fx.try('INSERT INTO public.supervisor_exit_snapshots (employee_id, exit_status) VALUES (''${id(SA)}'', ''resigned'')') = '42501'`, 'write: a session insert must be refused')}
${assert(`fx.try('UPDATE public.supervisor_exit_snapshots SET position = ''x''') = '42501'`, 'write: a session update must be refused')}
${assert(`fx.try('DELETE FROM public.supervisor_exit_snapshots') = '42501'`, 'write: a session delete must be refused')}
${asService}
${assert(`fx.try('INSERT INTO public.supervisor_exit_snapshots (employee_id, exit_status) VALUES (''${id(SA)}'', ''resigned'')') = 'ok 1'`, 'write: service_role must be able to insert')}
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
