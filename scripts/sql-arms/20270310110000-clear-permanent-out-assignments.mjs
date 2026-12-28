// scripts/sql-arms/20270310110000-clear-permanent-out-assignments.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// clear_permanent_out_assignments (20270310110000): the anomalies page's delete of leftover detachment_supervisors rows, which now saves
// into supervisor_exit_snapshots what the trigger never saw. The world is that of the 20270309110000 spec (its migration already applied),
// with the REAL can_edit_admin_section in place of the stub and the two tables it reads, plus the two tables the day a person left is
// read from (minimal columns).
import fs from 'node:fs'
import base, {
  ADMIN, D1, D2, GONE_ADMIN, PLAIN, SA, SA2, SUP, TODAY, asAnon, assign, mutate, rate, setStatus, slots, snaps,
} from './20270309110000-supervisor-exit-snapshots.mjs'
import { asAuth, asPostgres, assert, id, slice } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20270310110000_clear_permanent_out_assignments.sql', 'utf8')
const canEdit = slice('supabase/migrations/20270121130000_movement_write_containment.sql',
  'CREATE OR REPLACE FUNCTION public.can_edit_admin_section(p_key text)',
  'GRANT EXECUTE ON FUNCTION public.can_edit_admin_section(text) TO authenticated, service_role;')
// only the saved rows of the requested assignments, not every assignment the person holds
const MIG_REQUESTED_ONLY = mutate(MIG, 'WHERE t.employee_id = e.id)', 'WHERE t.id = g.id)')

// an active admin whose one classification may not write Deployment
const RESTRICTED = 904

const fixture = `
${base.fixture}
${base.payload}
ALTER TABLE public.profiles ADD COLUMN admin_classifications text[] NOT NULL DEFAULT '{}';
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL);
DROP FUNCTION public.can_edit_admin_section(text);
${canEdit}
CREATE TABLE public.employees_status_audit (id bigserial PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE, new_status text, changed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.employee_employment_episodes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE, end_date date, exit_reason text, source text NOT NULL);
UPDATE public.profiles SET admin_classifications = '{editor}' WHERE id IN ('${id(ADMIN)}', '${id(GONE_ADMIN)}');
INSERT INTO public.profiles (id, roles, status, admin_classifications) VALUES ('${id(RESTRICTED)}', '{admin}', 'active', '{viewer}');
INSERT INTO public.admin_section_restrictions VALUES ('viewer', 'deployment', 'write');
`

const pair = (emp, det) => ({ employee_id: id(emp), detachment_id: det })
const call = (...pairs) => `public.clear_permanent_out_assignments('${JSON.stringify(pairs)}'::jsonb)`
const returns = (...pairs) => `'${JSON.stringify(pairs)}'::jsonb`
// permanently out with no saved row, as someone who left before the snapshot table existed; leftover rows are added after it
const outUnsaved = (emp, status = 'resigned') =>
  `${setStatus(emp, status)}\nDELETE FROM public.supervisor_exit_snapshots WHERE employee_id = '${id(emp)}';`
const exitTimes = '(SELECT count(DISTINCT exited_at) FROM public.supervisor_exit_snapshots)'
const saved = '(SELECT count(*) FROM public.supervisor_exit_snapshots)'
// a status row written at a Manila wall-clock time of the day daysAgo days back
const statusRow = (emp, status, daysAgo, time = '12:00') =>
  `INSERT INTO public.employees_status_audit (employee_id, new_status, changed_at)
   VALUES ('${id(emp)}', '${status}', (${TODAY} - ${daysAgo} + TIME '${time}') AT TIME ZONE 'Asia/Manila');`
const episode = (emp, daysAgo, exitReason = `'resigned'`, source = 'movement') =>
  `INSERT INTO public.employee_employment_episodes (employee_id, end_date, exit_reason, source)
   VALUES ('${id(emp)}', ${daysAgo === null ? 'NULL' : `${TODAY} - ${daysAgo}`}, ${exitReason}, '${source}');`
// the rate that ended on the day daysAgo days back, and the one that started the day after
const rateChange = (emp, det, daysAgo) => `
${rate(emp, det, 'exit day', `${TODAY} - ${daysAgo}`, 'now()', `${TODAY} - ${daysAgo}`)}
${rate(emp, det, 'next day', `${TODAY} - ${daysAgo - 1}`)}`

// the session time zone is far behind Manila on purpose: a "today" taken from the session date would drop today's rate
const oneRowArm = `
SET TimeZone = 'Etc/GMT+12';
${outUnsaved(SA)}
${assign(SA, D1)}
${rate(SA, D1, 'old', `DATE '2020-01-01'`, `now() - interval '1 hour'`)}
${rate(SA, D1, 'current', TODAY)}
${rate(SA, D1, 'future', `${TODAY} + 1`)}
${asAuth(ADMIN)}
${assert(`${call(pair(SA, D1))} = ${returns(pair(SA, D1))}`, 'one row: the deleted pair must be returned')}
${asPostgres}
${assert(`${slots(SA)} = 0`, 'one row: the assignment must be deleted')}
${assert(`${snaps(SA)} = 1 AND ${snaps(SA, `exit_status = 'resigned' AND exited_at IS NOT NULL AND detachment_id = '${D1}' AND detachment_name = 'Det One' AND position = 'Security Assistant' AND shift = 'DS' AND client_subsidized = 'current' AND agency_subsidized = 'agency current' AND allowance_effective_from = ${TODAY}`)} = 1`, 'one row: the post must be saved with the rate in force today')}`

// left 30 days ago, shortly after Manila midnight (the day before in UTC, and in the session time zone)
const statusDayArm = `
SET TimeZone = 'Etc/GMT+12';
${outUnsaved(SA)}
${assign(SA, D1)}
${rate(SA, D1, 'day before', `DATE '2020-01-01'`, 'now()', `${TODAY} - 31`)}
${rateChange(SA, D1, 30)}
${statusRow(SA, 'resigned', 400)}
${statusRow(SA, 'dismissed', 30, '00:30')}
${statusRow(SA, 'on_leave', 5)}
${episode(SA, 29)}
${asAuth(ADMIN)}
${assert(`${call(pair(SA, D1))} = ${returns(pair(SA, D1))}`, 'status day: the deleted pair must be returned')}
${asPostgres}
${assert(`${snaps(SA, `client_subsidized = 'exit day' AND allowance_effective_from = ${TODAY} - 30`)} = 1`, 'status day: the rate of the day the person left must be saved')}`

// no status row: the latest closed stint dates the exit, unless a stint is still open
const historyDayArm = `
SET TimeZone = 'Etc/GMT+12';
${outUnsaved(SUP)}
${assign(SUP, D1)}
${rateChange(SUP, D1, 60)}
${episode(SUP, 200)}
${episode(SUP, 60)}
${episode(SUP, 10, `'unknown_legacy'`, 'legacy_array')}
${outUnsaved(SA2)}
${assign(SA2, D1)}
${rateChange(SA2, D1, 60)}
${episode(SA2, 60)}
${episode(SA2, null, 'NULL')}
${asAuth(ADMIN)}
${assert(`jsonb_array_length(${call(pair(SUP, D1), pair(SA2, D1))}) = 2`, 'history day: both pairs must be returned')}
${asPostgres}
${assert(`${snaps(SUP, `client_subsidized = 'exit day'`)} = 1`, 'history day: the rate on the latest closed end date must be saved')}
${assert(`${snaps(SA2, `client_subsidized = 'next day'`)} = 1`, 'history day: an open stint leaves the day unknown, so the clearing day is used')}`

const twoCallsArm = `
${outUnsaved(SUP, 'dismissed')}
${assign(SUP, D1, 'Detachment Commander', 'DS')}
${assign(SUP, D2, 'Assistant Commander', 'NS')}
${rate(SUP, D2, 'second', `DATE '2025-01-01'`)}
${asAuth(ADMIN)}
${assert(`${call(pair(SUP, D1))} = ${returns(pair(SUP, D1))}`, 'two calls: the first call deletes only its pair')}
${asPostgres}
${assert(`${slots(SUP)} = 1 AND ${snaps(SUP)} = 2`, 'two calls: the first call must save both posts')}
${asAuth(ADMIN)}
${assert(`${call(pair(SUP, D2))} = ${returns(pair(SUP, D2))}`, 'two calls: the second call deletes its pair')}
${asPostgres}
${assert(`${slots(SUP)} = 0 AND ${snaps(SUP)} = 2 AND ${exitTimes} = 1`, 'two calls: no duplicates and one exited_at')}
${assert(`${snaps(SUP, `detachment_name = 'Det One' AND position = 'Detachment Commander' AND exit_status = 'dismissed'`)} = 1 AND ${snaps(SUP, `detachment_name = 'Det Two' AND position = 'Assistant Commander' AND shift = 'NS' AND client_subsidized = 'second'`)} = 1`, 'two calls: each post with its own rate')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    // catches: the page's delete losing the last post, or saving it with a future or older rate
    { name: 'one leftover row with no saved row and no recorded exit day is deleted AND saved with today\'s rate', check: oneRowArm, expect: 'pass' },

    // catches: a late clean-up saving the rate of the clearing day (or of a UTC day) as the one the person left on
    { name: 'a person who left weeks ago keeps the rate of the Manila day of their latest permanent-out status row', check: statusDayArm,
      expect: 'pass' },
    { name: 'with no status row the latest closed stint dates the exit; an open stint leaves today', check: historyDayArm,
      expect: 'pass' },

    // catches: clearing two leftover rows in two clicks losing the second post, or saving either twice
    { name: 'two leftover rows cleared in two calls keep both posts, one exit, no duplicates', check: twoCallsArm, expect: 'pass' },
    { name: 'CONTROL: saving only the requested rows loses the second post', payload: MIG_REQUESTED_ONLY, check: twoCallsArm,
      expectError: 'two calls: the first call must save both posts' },

    // catches: a stale re-add being saved as a newer exit, so HR reads it in place of the real last post
    { name: 'a person with a saved row, or only a bare one, is cleared and the saved rows stay as they were', check: `
${assign(SA, D1)}
${setStatus(SA, 'resigned')}
${setStatus(SUP, 'deceased')}
CREATE TEMP TABLE before_clear AS SELECT * FROM public.supervisor_exit_snapshots;
${assign(SA, D2, 'Security Assistant', 'NS')}
${assign(SUP, D2)}
${asAuth(ADMIN)}
${assert(`jsonb_array_length(${call(pair(SA, D2), pair(SUP, D2))}) = 2`, 'saved already: both pairs must be returned')}
${asPostgres}
${assert(`${slots(SA)} = 0 AND ${slots(SUP)} = 0`, 'saved already: both leftovers must be deleted')}
${assert(`${saved} = 2 AND NOT EXISTS (SELECT * FROM public.supervisor_exit_snapshots EXCEPT SELECT * FROM before_clear)`, 'saved already: the snapshots must be unchanged')}`,
      expect: 'pass' },

    // catches: a tampered or stale request deleting a live assignment, or a pair that is not there writing an exit anyway
    { name: 'a working or on-leave person\'s pair is left alone, and a pair that does not exist saves nothing', check: `
${assign(SA2, D1)}
${assign(SA, D1)}
${setStatus(SA, 'on_leave')}
${outUnsaved(SUP)}
${assign(SUP, D1)}
${asAuth(ADMIN)}
${assert(`${call(pair(SUP, D2))} = '[]'::jsonb`, 'scope: a pair that does not exist returns nothing')}
${asPostgres}
${assert(`${saved} = 0 AND ${slots(SUP)} = 1`, 'scope: a pair that does not exist saves and deletes nothing')}
${asAuth(ADMIN)}
${assert(`${call(pair(SA2, D1), pair(SA, D1), pair(SUP, D1))} = ${returns(pair(SUP, D1))}`, 'scope: only the permanently-out pair is returned')}
${asPostgres}
${assert(`${slots(SA2)} = 1 AND ${slots(SA)} = 1 AND ${snaps(SA2)} = 0 AND ${snaps(SA)} = 0`, 'scope: a working person keeps the post and gets no saved row')}`,
      expect: 'pass' },

    // catches: the definer function deleting assignments for someone the table's own policy or the page's section gate refuses
    { name: 'PERMISSIONS: only an active admin with Deployment edit can clear; everyone else gets 42501 and nothing changes', check: `
${outUnsaved(SA)}
${assign(SA, D1)}
${asAuth(PLAIN)}
${assert(`fx.try($q$SELECT ${call(pair(SA, D1))}$q$) = '42501'`, 'deny: a non-admin must be refused')}
${asAuth(GONE_ADMIN)}
${assert(`fx.try($q$SELECT ${call(pair(SA, D1))}$q$) = '42501'`, 'deny: a deactivated admin must be refused')}
${asAuth(RESTRICTED)}
${assert(`fx.try($q$SELECT ${call(pair(SA, D1))}$q$) = '42501'`, 'deny: an admin without Deployment edit must be refused')}
${asAnon}
${assert(`fx.try($q$SELECT ${call(pair(SA, D1))}$q$) = '42501'`, 'deny: anon must be refused')}
${asPostgres}
${assert(`${slots(SA)} = 1 AND ${saved} = 0`, 'deny: nothing may be deleted or saved')}
${asAuth(ADMIN)}
${assert(`fx.try($q$SELECT ${call(pair(SA, D1))}$q$) = 'ok 1'`, 'allow: an active admin with Deployment edit must succeed')}
${asPostgres}
${assert(`${slots(SA)} = 0 AND ${snaps(SA)} = 1`, 'allow: the row is deleted and saved')}`,
      expect: 'pass' },
  ],
}
