// scripts/sql-arms/20261227100100-licence-posting-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Expired-licence duty block, migrations A (20261227100000, the foundation) and B (20261227100100, the wired paths); plan
// docs/superpowers/plans/2026-11-17-licence-duty-block.md, Task 3 step 8 (rev 5, F6). The functional proof (roles, modes, every writer) is the pgTAP files
// supabase/tests/licence_posting_foundation.test.sql, licence_wired_paths.test.sql, licence_guard_request_override.test.sql and licence_hr_posting.test.sql;
// this spec holds what one transaction cannot show: two sessions on one employee.
//
// WORLD: the pre-PR-4 world of 20261108120000-gm-file-movement-race.mjs (imported: employees, movements, the status-audit trigger, the dblink helpers
// fx.conn / fx.send / fx.wait_blocked / fx.finish), plus the few tables the licence code reads and this world lacks (profiles, section restrictions, the
// document tables, the cron result tables). PAYLOAD: migration A as written, then the three B functions the arms call and the CURRENT licence_grant_override (the label gate of
// 20261229100000, which replaced A's body), sliced from the migration files (their bodies are the real ones). RLS is NOT modelled (the sessions are the table owner): the trigger, the grants and the locks do not depend on it.
// Every wait is "until blocked" or "until finished"; a race that did not happen fails the arm.
//
//   L1   a grant issued in session 1 and COMMITTED does not match session 2's later write of the same employee (it is bound to session 1's transaction id):
//        session 2's posting is refused (EWL01) in enforce; CONTROL L1c: the same grant and write in ONE transaction passes.
//   L2   an `op` note committed by session 1 (the INVOKER writers' note) attaches to nothing in session 2's later change of the same employee: no ledger
//        row appears and the note stays unspent; CONTROL L2c: note and change in one transaction write exactly one ledger row, naming the movement.
//   L3   HR concurrent transfer: session 1 transfers the guard to another store (uncommitted); session 2's status-only hr_apply_employee_posting is seen
//        blocked on the guard row, then answers `conflict` after the commit and writes nothing (the transfer is not overwritten);
//        CONTROL L3c: with no transfer in between the same call commits.
//   L4   session 1 holds an OPEN licence_posting_prune() (its old grant rows locked, deleted, uncommitted): session 2's issuer, op note and reversal issuer
//        complete at once (no wait on the pruner); after the commit the prune has removed exactly the old rows.
//   L5   the nightly auto-return skips a guard whose row another session holds (SKIP LOCKED) without aborting the run: the free guard is returned, the run
//        result says skipped 1 / errors 0, and the next night returns the skipped one; L5b: the same for a guard whose open loan row is held.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG_A = 'supabase/migrations/20261227100000_licence_posting_foundation.sql'
const MIG_B = 'supabase/migrations/20261227100100_licence_posting_wired_paths.sql'
const MIG_GATE = 'supabase/migrations/20261229100000_licence_grant_label_gate.sql'
const A = fs.readFileSync(MIG_A, 'utf8')
const B_FUNCTIONS = [
  slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_grant_reversal(', '$$;'),
  slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.hr_apply_employee_posting(', '$$;'),
  slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()', '$function$;'),
].join('\n')
// the label gate restates licence_grant_override WHOLE (same signature, ACL and grants): it goes after A, whose version it replaces
const GATE_FUNCTION = slice(MIG_GATE, 'CREATE OR REPLACE FUNCTION public.licence_grant_override(', '$$;')
const payload = `${A}\n${B_FUNCTIONS}\n${GATE_FUNCTION}`

const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const FAR = '2099-01-01'
const EXPIRED = '2020-01-01'

// what the licence code reads and the pre-PR-4 world lacks, built BEFORE the payload
const world = `
ALTER TABLE public.employees ADD COLUMN is_placeholder boolean NOT NULL DEFAULT false, ADD COLUMN license_expiry_date date;
ALTER TABLE public.guard_movement_reports ADD COLUMN returned_at timestamptz, ADD COLUMN return_status_audit_id bigint;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text, section_key text, restricted_action text);
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, subject_guard_id uuid, request_type text, status text, start_date date);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, key text);
CREATE TABLE public.employee_document_records (employee_id uuid, document_type_id uuid, pending_renewal_id uuid);
CREATE TABLE public.doc201_renewal_submissions (id uuid PRIMARY KEY, employee_id uuid, document_type_id uuid, status text, old_expiry date, created_at timestamptz DEFAULT now());
CREATE TABLE public.cron_run_results (job_name text PRIMARY KEY, run_started_at timestamptz, run_finished_at timestamptz, returned int, skipped int, errors int, first_sqlstate text, updated_at timestamptz);
CREATE TABLE public.cron_run_result_history (job_name text, run_started_at timestamptz, run_finished_at timestamptz, returned int, skipped int, errors int, first_sqlstate text, updated_at timestamptz, PRIMARY KEY (job_name, run_started_at));
CREATE TABLE public.notification_registry (source text, key text, enabled boolean, PRIMARY KEY (source, key));
CREATE TABLE public.admin_notifications (id bigserial PRIMARY KEY, type text, priority text, title text, body text, resource_type text, resource_id uuid, status text, payload jsonb);
INSERT INTO public.profiles (id, status, roles) VALUES ('${ADMIN}', 'active', ARRAY['super_admin']);
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(r && ARRAY['super_admin', 'admin', 'department_manager']::text[], false) $$;
CREATE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
-- the label gate (20261229100000) reads the API role next to auth.uid(): both come from the session's claims, like the fixture's auth.uid()
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $$;
-- the closed-store helper (20261111210000) is not in this world: no store is ever closed here
CREATE FUNCTION public.gm_closed_store_conflict(p_cs text, p_cd uuid, p_ns text, p_nd uuid, p_unassign boolean DEFAULT false) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT NULL::jsonb $$;
`

// a guard (n) with a licence expiring on p_expiry
const guard = (n, p_status, p_expiry) => `SELECT fx.mk(${n}, '${p_status}');
UPDATE public.employees SET license_expiry_date = '${p_expiry}' WHERE id = fx.g(${n});`
// an open loan of guard n: due yesterday, prior status on duty at D1, borrowed to D2; the guard sits at D2 as borrowed
const loan = (n) => `SELECT fx.mk(${n}, 'on_duty');
UPDATE public.employees SET status = 'borrowed', detachment_id = '${D2}', license_expiry_date = '${FAR}' WHERE id = fx.g(${n});
INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, expected_return,
                                          prior_status, prior_detachment_id, borrowed_to_detachment_id, notes)
VALUES (fx.m(${n}, 1), fx.g(${n}), '${D2}', 'on_duty_borrowed', (now() AT TIME ZONE 'Asia/Manila')::date - 5, 'borrowed', '${ADMIN}',
        (now() AT TIME ZONE 'Asia/Manila')::date - 1, 'on_duty', '${D1}', '${D2}', 'licence race fixture');`

const as = (label, claims = CLAIMS) => `SELECT fx.conn('${label}', ${claims === null ? 'NULL' : `'${claims}'`});`
const begin = (label) => `SELECT fx.exec('${label}', 'BEGIN');`
const commit = (label) => `SELECT fx.exec('${label}', 'COMMIT');`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const ms = (step) => `(SELECT ms FROM fx.out WHERE step = '${step}')`
const enforce = `UPDATE public.licence_posting_settings SET mode = 'enforce';`
const status = (n) => `(SELECT status FROM public.employees WHERE id = fx.g(${n}))`
const det = (n) => `(SELECT detachment_id FROM public.employees WHERE id = fx.g(${n}))`
const grantSql = (n, st) => `format('SELECT public.licence_grant_override(%L, %L, %L, %L, %L)', fx.g(${n}), '${st}', '${D1}'::uuid, 'race reason', 'licence_race')`
const writeSql = (n, st) => `format('UPDATE public.employees SET status = %L WHERE id = %L RETURNING status', '${st}', fx.g(${n}))`
const noteSql = (n) => `format('SELECT public.licence_note_applied_op(%L, NULL, %L)', fx.m(${n}, 1), fx.g(${n}))`
const grants = (n, kind) => `(SELECT count(*)::int FROM public.licence_posting_grants WHERE employee_id = fx.g(${n}) AND kind = '${kind}')`
const ledger = (n) => `(SELECT count(*)::int FROM public.licence_applied_ops WHERE employee_id = fx.g(${n}))`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    {
      name: 'L1. a committed grant of session 1 does not match session 2\'s write of the same employee (enforce): refused EWL01, nothing written',
      setup: `${world}\n${guard(1, 'on_sick_leave', EXPIRED)}`,
      check: `${enforce}
${as('s1')}
${as('s2')}
SELECT fx.call('s1', ${grantSql(1, 'on_duty')});
${assert(`${grants(1, 'override')} = 1`, 'L1: the override grant of session 1 must be committed and still present')}
SELECT fx.send('s2', 'w', ${writeSql(1, 'on_duty')});
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'EWL01'`, 'L1: session 2 must be refused with EWL01 (the grant is bound to the transaction that issued it)')}
${assert(`${status(1)} = 'on_sick_leave'`, 'L1: nothing may be written')}
${assert(`${grants(1, 'override')} = 1`, 'L1: the stale grant is neither spent nor matched')}`,
      expect: 'pass',
    },
    {
      name: 'L1c. control: the same grant and write in ONE transaction passes (the refusal above is the transaction binding, not the fixture)',
      setup: `${world}\n${guard(1, 'on_sick_leave', EXPIRED)}`,
      check: `${enforce}
${as('s1')}
${begin('s1')}
SELECT fx.call('s1', ${grantSql(1, 'on_duty')});
SELECT fx.call('s1', ${writeSql(1, 'on_duty')});
${commit('s1')}
${assert(`${status(1)} = 'on_duty'`, 'L1c: grant and write in one transaction must pass')}
${assert(`(SELECT count(*) FROM public.licence_posting_events WHERE employee_id = fx.g(1) AND outcome = 'overridden') = 1`, 'L1c: the override is logged once')}`,
      expect: 'pass',
    },
    {
      name: 'L2. an op note committed by session 1 attaches to nothing in session 2\'s later change of the same employee: no ledger row, the note stays unspent',
      setup: `${world}\n${guard(2, 'on_duty', FAR)}\nSELECT fx.mv(2, 1, 'on_sick_leave', 'on_duty', now() - interval '1 hour');`,
      check: `${as('s1')}
${as('s2')}
SELECT fx.call('s1', ${noteSql(2)});
${assert(`${grants(2, 'op')} = 1`, 'L2: the op note of session 1 must be committed and still present')}
SELECT fx.send('s2', 'w', ${writeSql(2, 'on_sick_leave')});
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok'`, 'L2: session 2 own change must succeed')}
${assert(`${status(2)} = 'on_sick_leave'`, 'L2: the change was written')}
${assert(`${ledger(2)} = 0`, 'L2: a note of another transaction must not give session 2 change a ledger row')}
${assert(`${grants(2, 'op')} = 1`, 'L2: the note of session 1 stays unspent')}`,
      expect: 'pass',
    },
    {
      name: 'L2c. control: note and change in ONE transaction write exactly one ledger row, naming the movement',
      setup: `${world}\n${guard(2, 'on_duty', FAR)}\nSELECT fx.mv(2, 1, 'on_sick_leave', 'on_duty', now() - interval '1 hour');`,
      check: `${as('s1')}
${begin('s1')}
SELECT fx.call('s1', ${noteSql(2)});
SELECT fx.call('s1', ${writeSql(2, 'on_sick_leave')});
${commit('s1')}
${assert(`${ledger(2)} = 1`, 'L2c: exactly one ledger row')}
${assert(`(SELECT movement_id FROM public.licence_applied_ops WHERE employee_id = fx.g(2)) = fx.m(2, 1)`, 'L2c: the ledger row names the noted movement')}
${assert(`${grants(2, 'op')} = 0`, 'L2c: the note is spent')}`,
      expect: 'pass',
    },
    {
      name: 'L3. HR status-only save vs a concurrent transfer: blocked on the guard row, then `conflict`, the transfer is not overwritten',
      setup: `${world}\n${guard(3, 'on_duty', FAR)}`,
      check: `${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', format('UPDATE public.employees SET detachment_id = %L WHERE id = %L RETURNING status', '${D2}', fx.g(3)));
SELECT fx.send('s2', 'hr', format('SELECT public.hr_apply_employee_posting(%L, %L::jsonb, %L::jsonb)::text', fx.g(3),
  jsonb_build_object('status', 'on_sick_leave'), jsonb_build_object('status', 'on_duty', 'detachment_id', '${D1}'::uuid)));
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'hr');
${assert(`${out('hr')} = 'ok' AND (${detail('hr')})::jsonb->>'status' = 'conflict'`, 'L3: the save must answer conflict after the transfer committed')}
${assert(`${status(3)} = 'on_duty' AND ${det(3)} = '${D2}'`, 'L3: nothing is written: the transfer to D2 stays and the status is not changed')}`,
      expect: 'pass',
    },
    {
      name: 'L3c. control: the same HR save with no transfer in between commits',
      setup: `${world}\n${guard(3, 'on_duty', FAR)}`,
      check: `${as('s2')}
SELECT fx.send('s2', 'hr', format('SELECT public.hr_apply_employee_posting(%L, %L::jsonb, %L::jsonb)::text', fx.g(3),
  jsonb_build_object('status', 'on_sick_leave'), jsonb_build_object('status', 'on_duty', 'detachment_id', '${D1}'::uuid)));
SELECT fx.finish('s2', 'hr');
${assert(`(${detail('hr')})::jsonb->>'status' = 'committed'`, 'L3c: no concurrent change: the save commits')}
${assert(`${status(3)} = 'on_sick_leave' AND ${det(3)} = '${D1}'`, 'L3c: status changed, store untouched')}`,
      expect: 'pass',
    },
    {
      name: 'L4. an issuer, an op note and the reversal issuer complete at once while session 1 holds an open licence_posting_prune()',
      setup: `${world}\n${guard(4, 'on_sick_leave', EXPIRED)}\nSELECT fx.mv(4, 1, 'on_sick_leave', 'on_duty', now() - interval '1 hour');`,
      check: `${enforce}
INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, path, created_at)
SELECT 'label', fx.g(4), 'on_duty', 'old_label', now() - interval '3 days' FROM generate_series(1, 3);
${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'SELECT public.licence_posting_prune()::text');
-- the race is real: the old rows are locked (and deleted, uncommitted) by session 1
DO $t$ BEGIN
  PERFORM 1 FROM public.licence_posting_grants WHERE path = 'old_label' FOR UPDATE NOWAIT;
  RAISE EXCEPTION 'L4: the old grant rows must be held by session 1';
EXCEPTION WHEN lock_not_available THEN NULL; END $t$;
SELECT fx.send('s2', 'iss', format('SELECT (SELECT public.licence_grant_override(%L, ''on_duty'', %L, ''race reason'', ''licence_race''))::text || '' '' ||
    (SELECT count(*) FROM (SELECT public.licence_note_applied_op(%L, NULL, %L)) x)::text || '' '' ||
    (SELECT public.licence_grant_reversal(%L, NULL, %L, ''on_duty'', %L, NULL, ''licence_race''))',
    fx.g(4), '${D1}'::uuid, fx.m(4, 1), fx.g(4), fx.m(4, 1), fx.g(4), '${D1}'::uuid));
SELECT fx.finish('s2', 'iss');
${assert(`${out('iss')} = 'ok'`, 'L4: the issuers must complete (no wait on the pruner, no lock timeout)')}
${assert(`${ms('iss')} < 3000`, 'L4: and at once, not after the 5 s lock timeout')}
${assert(`${grants(4, 'override')} = 1 AND ${grants(4, 'op')} = 1`, 'L4: the override grant and the op note were written')}
${commit('s1')}
${assert(`(SELECT count(*) FROM public.licence_posting_grants WHERE path = 'old_label') = 0`, 'L4: the prune removed the old rows after its commit')}
${assert(`${grants(4, 'override')} = 1`, 'L4: and left the fresh grant')}`,
      expect: 'pass',
    },
    {
      name: 'L5. nightly auto-return: a guard whose row session 1 holds is skipped, the free guard is returned, the run completes; the next night returns the skipped one',
      setup: `${world}\n${loan(5)}\n${loan(6)}`,
      check: `${enforce}
${as('s1')}
${as('s2', null)}
${begin('s1')}
SELECT fx.call('s1', format('UPDATE public.employees SET full_name = full_name || %L WHERE id = %L RETURNING status', ' x', fx.g(5)));
SELECT fx.send('s2', 'cron', 'SELECT public.cron_return_due_borrowed()::text');
SELECT fx.finish('s2', 'cron');
${assert(`${out('cron')} = 'ok' AND ${detail('cron')} = '1'`, 'L5: the run must complete and return exactly the free guard')}
${assert(`${ms('cron')} < 3000`, 'L5: without waiting for the held row')}
${assert(`${status(5)} = 'borrowed' AND ${det(5)} = '${D2}'`, 'L5: the held guard is untouched')}
${assert(`(SELECT returned_at FROM public.guard_movement_reports WHERE id = fx.m(5, 1)) IS NULL`, 'L5: and its loan is still open')}
${assert(`${status(6)} = 'on_duty' AND ${det(6)} = '${D1}'`, 'L5: the free guard is back on duty at the home store')}
${assert(`(SELECT returned_at FROM public.guard_movement_reports WHERE id = fx.m(6, 1)) IS NOT NULL`, 'L5: and its loan is stamped')}
${assert(`(SELECT skipped = 1 AND errors = 0 AND returned = 1 FROM public.cron_run_results WHERE job_name = 'borrowed-auto-return')`, 'L5: the run result says skipped 1, errors 0, returned 1')}
${commit('s1')}
SELECT fx.send('s2', 'cron2', 'SELECT public.cron_return_due_borrowed()::text');
SELECT fx.finish('s2', 'cron2');
${assert(`${detail('cron2')} = '1' AND ${status(5)} = 'on_duty' AND ${det(5)} = '${D1}'`, 'L5: the next night returns the guard that was skipped')}`,
      expect: 'pass',
    },
    {
      name: 'L5b. the same when the OPEN LOAN row (not the guard row) is held: the guard is skipped as a whole, the other guard is returned',
      setup: `${world}\n${loan(5)}\n${loan(6)}`,
      check: `${enforce}
${as('s1')}
${as('s2', null)}
${begin('s1')}
SELECT fx.call('s1', format('SELECT id::text FROM public.guard_movement_reports WHERE id = %L FOR UPDATE', fx.m(5, 1)));
SELECT fx.send('s2', 'cron', 'SELECT public.cron_return_due_borrowed()::text');
SELECT fx.finish('s2', 'cron');
${assert(`${out('cron')} = 'ok' AND ${detail('cron')} = '1' AND ${ms('cron')} < 3000`, 'L5b: the run completes at once and returns the free guard only')}
${assert(`${status(5)} = 'borrowed' AND ${status(6)} = 'on_duty'`, 'L5b: the guard with the held loan is untouched, the other is back')}
${assert(`(SELECT skipped = 1 AND errors = 0 FROM public.cron_run_results WHERE job_name = 'borrowed-auto-return')`, 'L5b: skipped 1, errors 0')}
${commit('s1')}`,
      expect: 'pass',
    },
  ],
}
