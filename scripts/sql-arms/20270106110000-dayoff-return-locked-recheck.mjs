// scripts/sql-arms/20270106110000-dayoff-return-locked-recheck.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Back-to-back day-off return with a provable posting, migration 20270106110000_dayoff_return_posting_provenance.sql (issues #2579, #2558). The functional proof
// (every allow and deny case, the invalidation trigger, the grants) is supabase/tests/licence_guard_request_override.test.sql and licence_posting_foundation.test.sql;
// this spec holds what ONE transaction cannot show: overlapping sessions and separate transactions.
//
// WORLD: the pre-PR-4 world of 20261108120000-gm-file-movement-race.mjs (imported: employees, movements, the dblink helpers fx.conn / fx.send / fx.wait_blocked /
// fx.finish), the tables the licence code reads (as in 20261227100100-licence-posting-race.mjs) and a full guard_requests / guard_request_audit / holds / deferrals /
// overrides set. PAYLOAD: the REAL bodies sliced from the migration files: the licence foundation (20261227100000), the wired-path helpers (20261227100100), the label gate
// (20261229100000), and from the migration under test the posting table, its trigger, materialize_one_request and cron_materialize_due_requests (plus the revert RPC for
// arm D). RLS is not modelled (the sessions are the table owner): row locks, lock order and the ledger do not depend on it. Every wait is "until blocked" or "until
// finished"; a race that did not happen fails the arm.
//
//   L  the locked recheck: session 1 (uncommitted) moves B's start date out of the return window (to a future day, so no other request takes over); the nightly run (session 2) selected B before that, so it blocks on
//      B's request row; after the commit it must skip B: the guard (a VALID licence, so without the recheck the run WOULD return him) stays on the day-off, no
//      auto_returned, no return hold, no blocked_licence_return.
//        CONTROL L1: the window-or-hold predicate removed from the locked recheck -> the run returns him early.
//   T  the production shape, three separate transactions: txn 1 materializes A, txn 2 materializes B onto the unchanged status (pin = A's op), txn 3 is the nightly run
//      in ENFORCE with an expired licence -> B is auto_returned, A's ledger row is spent, B never owned a ledger row.
//        CONTROL T1: the same sequence on the pre-migration bodies leaves B held (EWL01 -> return hold + blocked_licence_return).
//   D  lock order: a bare admin DELETE of B's movement (movement -> the SET NULL on the request) overlaps the real undo of B (request UPDATE -> DELETE movement), the revert
//      parked at its audit INSERT by a third session so the cycle can form: PostgreSQL aborts exactly ONE of them (40P01), the other commits whole, and the final state is
//      consistent (movement gone, link NULL, no posting row; never a row whose request link is not its movement).
//   S  (#2647, migration 20270117100900_materialize_deployment_gate.sql: the payload swaps materialize_one_request for the gate version) the start-date gate is judged from the LOCKED row:
//      an editor's call for a request starting TODAY passes its plain read, blocks on the guard row (held by session h), h moves the start date to tomorrow and commits; the call must
//      raise EWT06, write nothing, and leave the request approved and unlinked.
//        CONTROL S1: the gate moved BEFORE the guard lock (judging the pre-lock read) posts the guard early.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270106110000_dayoff_return_posting_provenance.sql'
const MIG_A = 'supabase/migrations/20261227100000_licence_posting_foundation.sql'
const MIG_B = 'supabase/migrations/20261227100100_licence_posting_wired_paths.sql'
const MIG_GATE = 'supabase/migrations/20261229100000_licence_grant_label_gate.sql'
const MIG_CRON_OLD = 'supabase/migrations/20261231200000_back_to_back_day_off_return.sql'
const MIG_RESTORE = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'

const mutate = (text, from, to) => {
  if (!text.includes(from)) throw new Error(`the control mutation target is gone from the migration: ${from}`)
  return text.split(from).join(to)
}

const A = fs.readFileSync(MIG_A, 'utf8')
const B_FUNCTIONS = [
  slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_grant_reversal(', '$$;'),
  slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(', '$$;'),
].join('\n')
const GATE_FUNCTION = slice(MIG_GATE, 'CREATE OR REPLACE FUNCTION public.licence_grant_override(', '$$;')
const OVERRIDES_TABLE = slice(MIG_B, 'CREATE TABLE IF NOT EXISTS public.guard_request_licence_overrides', ');')
const RESTORE = slice(MIG_RESTORE, 'CREATE OR REPLACE FUNCTION public.gm_restore_guard_after_request_revert(', '$$;')
const REVERT = slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(', '$function$;')
const POSTINGS = slice(MIG, 'CREATE TABLE IF NOT EXISTS public.guard_request_postings', 'EXECUTE FUNCTION public.guard_requests_postings_invalidate();')
const MAT_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', '$function$;')
const CRON_NEW = slice(MIG, 'CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(', '$function$;')
const MIG_DEPLOY = 'supabase/migrations/20270117100900_materialize_deployment_gate.sql'
const MAT_DEPLOY = slice(MIG_DEPLOY, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', '$function$;')
const MAT_OLD = slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', '$function$;')
const CRON_OLD = slice(MIG_CRON_OLD, 'CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(', '$function$;')

const licence = `${A}\n${B_FUNCTIONS}\n${GATE_FUNCTION}`
const payload = `${licence}\n${POSTINGS}\n${MAT_NEW}\n${CRON_NEW}\n${RESTORE}\n${REVERT}`
// control L1: the window-or-hold predicate of the locked recheck removed (everything else the new body)
const CRON_NO_WINDOW = mutate(CRON_NEW, "AND    (   (g2.request_type = 'swap_day_off'        AND g2.start_date BETWEEN", "AND    (   true OR (g2.request_type = 'swap_day_off'        AND g2.start_date BETWEEN")
const payloadNoWindow = `${licence}\n${POSTINGS}\n${MAT_NEW}\n${CRON_NO_WINDOW}\n${RESTORE}\n${REVERT}`
// arm S: the licence-gate version of materialize_one_request on top of the 20270106110000 payload; control S1 judges the start date BEFORE the guard lock
const payloadDeploy = `${payload}\n${MAT_DEPLOY}`
const EARLY_GATE = `  IF r.start_date > v_today THEN
    RAISE EXCEPTION 'Cannot materialize this request before its start date' USING ERRCODE = 'EWT06',
      DETAIL = json_build_object('start_date', r.start_date, 'today', v_today)::text;
  END IF;
`
const MAT_DEPLOY_EARLY = mutate(mutate(MAT_DEPLOY, EARLY_GATE, ''), '  -- The guard row is locked FIRST', `${EARLY_GATE}  -- The guard row is locked FIRST`)
const payloadDeployEarly = `${payload}\n${MAT_DEPLOY_EARLY}`
// control T1: the pre-migration bodies (no posting table at all)
const payloadOld = `${licence}\n${MAT_OLD}\n${CRON_OLD}`

const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`
const EXPIRED = '2020-01-01'
const FAR = '2099-01-01'

const world = `
ALTER TABLE public.employees ADD COLUMN is_placeholder boolean NOT NULL DEFAULT false, ADD COLUMN license_expiry_date date, ADD COLUMN license_generation uuid;
ALTER TABLE public.guard_movement_reports ADD COLUMN returned_at timestamptz, ADD COLUMN return_status_audit_id bigint,
  ADD COLUMN licence_override_reason text, ADD COLUMN licence_override_by uuid, ADD COLUMN licence_override_at timestamptz;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text, section_key text, restricted_action text);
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
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $$;
CREATE FUNCTION public.gm_closed_store_conflict(p_cs text, p_cd uuid, p_ns text, p_nd uuid, p_unassign boolean DEFAULT false) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT NULL::jsonb $$;
-- the Guard Request tables, with every column the payload functions read or write
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, request_type text NOT NULL, subject_guard_id uuid NOT NULL, detachment_id uuid,
                                    admin_assigned_detachment_id uuid, start_date date NOT NULL, end_date date, reason text, status text NOT NULL,
                                    approved_by uuid, approved_at timestamptz, cancelled_at timestamptz, cancelled_by uuid, cancelled_actor_role text,
                                    filing_supervisor_id uuid,
                                    materialized_movement_id uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL);
CREATE TABLE public.guard_request_audit (id bigserial PRIMARY KEY, request_id uuid NOT NULL, from_status text, to_status text, actor_id uuid, actor_role text, reason text);
CREATE TABLE public.guard_request_materialize_deferrals (request_id uuid PRIMARY KEY REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  first_deferred_at timestamptz NOT NULL DEFAULT now(), last_deferred_at timestamptz NOT NULL DEFAULT now(), last_sqlstate text NOT NULL, defer_count integer NOT NULL DEFAULT 1);
CREATE TABLE public.guard_request_licence_holds (request_id uuid PRIMARY KEY REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('materialize', 'return')), first_blocked_at timestamptz NOT NULL DEFAULT now(), last_blocked_at timestamptz NOT NULL DEFAULT now(), notified_at timestamptz);
${OVERRIDES_TABLE}
CREATE FUNCTION fx.rq(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('b9b9b9b9-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
-- request n for guard g: an approved swap day-off starting p_off days from today (PHT); the guard has a licence valid until p_expiry
CREATE FUNCTION fx.rq_mk(n int, g int, p_off int) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.guard_requests (id, request_type, subject_guard_id, detachment_id, start_date, end_date, reason, status, approved_by, filing_supervisor_id)
  VALUES (fx.rq(n), 'swap_day_off', fx.g(g), '${D1}', ${TODAY} + p_off, ${TODAY} + p_off, 'locked recheck fixture', 'approved', '${ADMIN}', '${ADMIN}') $f$;
CREATE FUNCTION fx.mat_sql(n int) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT public.materialize_one_request(%L, ''cron'')::text', fx.rq(n)) $f$;
CREATE FUNCTION fx.cron_sql() RETURNS text LANGUAGE sql AS $f$
  SELECT 'SELECT coalesce(string_agg(out_event || '':'' || out_request_id::text, '','' ORDER BY out_event, out_request_id), '''')::text FROM public.cron_materialize_due_requests(false)' $f$;
CREATE FUNCTION fx.rq_link(n int) RETURNS uuid LANGUAGE sql AS $f$ SELECT materialized_movement_id FROM public.guard_requests WHERE id = fx.rq(n) $f$;
CREATE FUNCTION fx.holds(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_request_licence_holds WHERE request_id = fx.rq(n) $f$;
-- plpgsql: the ledger table is created by the payload, after this world
CREATE FUNCTION fx.ledger(n int) RETURNS int LANGUAGE plpgsql AS $f$
DECLARE v int; BEGIN SELECT count(*)::int INTO v FROM public.licence_applied_ops WHERE request_id = fx.rq(n); RETURN v; END $f$;
CREATE FUNCTION fx.spent(n int) RETURNS boolean LANGUAGE plpgsql AS $f$
DECLARE v boolean; BEGIN SELECT bool_and(superseded_at IS NOT NULL) INTO v FROM public.licence_applied_ops WHERE request_id = fx.rq(n); RETURN v; END $f$;
`
// guard n on duty with a licence expiring p_expiry; A (request 2n-1) started 4 days ago, B (request 2n) yesterday
const seed = (n, p_expiry) => `SELECT fx.mk(${n}, 'on_duty');
UPDATE public.employees SET license_expiry_date = '${p_expiry}' WHERE id = fx.g(${n});
SELECT fx.rq_mk(${2 * n - 1}, ${n}, -4); SELECT fx.rq_mk(${2 * n}, ${n}, -1);`

const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const as = (label) => `SELECT fx.conn('${label}', NULL);`

// ---- L: the locked recheck ----------------------------------------------------------------------------------------------------------------
const checkL = `
${as('s1')}
${as('s2')}
SELECT fx.call('s1', fx.mat_sql(1));
SELECT fx.call('s1', fx.mat_sql(2));
SELECT fx.exec('s1', 'BEGIN');
SELECT fx.exec('s1', format('UPDATE public.guard_requests SET start_date = %L, end_date = %L WHERE id = %L', ${TODAY} + 3, ${TODAY} + 3, fx.rq(2)));
SELECT fx.send('s2', 'w', fx.cron_sql());
SELECT fx.wait_blocked('s2', 's1');
SELECT fx.exec('s1', 'COMMIT');
SELECT fx.finish('s2', 'w');
${assert(`${out('w')} = 'ok'`, 'L: the nightly run must end normally')}
${assert(`fx.status(1) = 'swap_day_off'`, 'L: a date corrected out of the window between the selection and the locks must NOT return the guard (the locked recheck must skip the request)')}
${assert(`${detail('w')} NOT LIKE '%auto_returned%' AND ${detail('w')} NOT LIKE '%blocked_licence_return%'`, 'L: no auto_returned and no notice for the corrected request')}
${assert(`fx.holds(2) = 0`, 'L: no return hold for the corrected request')}`

// ---- T: three real transactions ------------------------------------------------------------------------------------------------------------
const checkT = `
${as('s')}
SELECT fx.call('s', fx.mat_sql(1));
SELECT fx.call('s', fx.mat_sql(2));
UPDATE public.employees SET license_expiry_date = '${EXPIRED}' WHERE id = fx.g(1);
UPDATE public.licence_posting_settings SET mode = 'enforce';
CREATE TEMP TABLE run3 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run3) LIKE '%auto_returned:' || fx.rq(2) || '%'`, 'T: B must be auto_returned by the nightly run in enforce with an expired licence (the borrow, three separate transactions)')}
${assert(`fx.status(1) = 'on_duty' AND fx.holds(2) = 0`, 'T: the guard is back on duty and B left no return hold')}
${assert(`fx.spent(1) AND fx.ledger(2) = 0`, 'T: the ledger row of A is spent as the strict inverse; B never owned a ledger row')}`

// ---- D: delete-vs-revert lock order --------------------------------------------------------------------------------------------------------
const checkD = `
${as('h')}
${as('r')}
${as('d')}
${as('s')}
SELECT fx.call('s', fx.mat_sql(1));
SELECT fx.call('s', fx.mat_sql(2));
CREATE TEMP TABLE mv AS SELECT fx.rq_link(2) AS id;
SELECT fx.exec('h', 'BEGIN');
SELECT fx.exec('h', 'LOCK TABLE public.guard_request_audit IN ACCESS EXCLUSIVE MODE');
SELECT fx.send('r', 'r', format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, %L, true, false)::text',
  fx.rq(2), '{"status":"pending","approved_at":null,"approved_by":null}', '{"actor_id":"${ADMIN}","actor_role":"admin","reason":"arm"}', fx.g(1), '${D1}'));
SELECT fx.wait_blocked('r', 'h');
SELECT fx.send('d', 'd', format('WITH x AS (DELETE FROM public.guard_movement_reports WHERE id = %L RETURNING id) SELECT count(*)::text FROM x', (SELECT id FROM mv)));
SELECT fx.wait_blocked('d', 'r');
SELECT fx.exec('h', 'COMMIT');
SELECT fx.finish('r', 'r');
SELECT fx.finish('d', 'd');
${assert(`(SELECT count(*) FROM fx.out WHERE step IN ('r', 'd') AND outcome = '40P01') = 1`, 'D: exactly ONE of the undo and the bare movement delete must be aborted by the deadlock detector (40P01)')}
${assert(`(SELECT count(*) FROM fx.out WHERE step IN ('r', 'd') AND outcome = 'ok') = 1`, 'D: the other must commit whole')}
${assert(`NOT EXISTS (SELECT 1 FROM public.guard_movement_reports WHERE id = (SELECT id FROM mv)) AND fx.rq_link(2) IS NULL`, 'D: the movement is gone and the request link is NULL (whichever transaction survived)')}
${assert(`NOT EXISTS (SELECT 1 FROM public.guard_request_postings p LEFT JOIN public.guard_requests q ON q.id = p.request_id WHERE q.materialized_movement_id IS DISTINCT FROM p.movement_id) AND NOT EXISTS (SELECT 1 FROM public.guard_request_postings WHERE request_id = fx.rq(2))`, 'D: never a posting row for a request whose link is not its movement')}`

// ---- S: the start-date gate is judged from the locked row (#2647) ---------------------------------------------------------------------------
// guard 2 with request 5 (approved swap day-off starting TODAY): the editor's call passes the plain read, waits for the guard row held by h, h moves the start to tomorrow
const seedS = `SELECT fx.mk(2, 'on_duty'); SELECT fx.rq_mk(5, 2, 0);`
const checkS = `
${as('h')}
SELECT fx.conn('w', '{"sub":"${ADMIN}","role":"authenticated"}');
SELECT fx.exec('h', 'BEGIN');
SELECT fx.call('h', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.g(2)));
SELECT fx.send('w', 'w', format('SELECT public.materialize_one_request(%L, ''admin'')::text', fx.rq(5)));
SELECT fx.wait_blocked('w', 'h');
SELECT fx.exec('h', format('UPDATE public.guard_requests SET start_date = %L, end_date = %L WHERE id = %L', ${TODAY} + 1, ${TODAY} + 1, fx.rq(5)));
SELECT fx.exec('h', 'COMMIT');
SELECT fx.finish('w', 'w');
${assert(`${out('w')} = 'EWT06'`, 'S: a start date moved to tomorrow while the call waited must refuse the posting (EWT06): the gate must judge the locked row, not the plain read')}
${assert(`fx.rq_link(5) IS NULL AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports WHERE guard_id = fx.g(2)) AND fx.status(2) = 'on_duty'`, 'S: the refused call must write nothing (no movement, no link, the guard untouched)')}
${assert(`(SELECT status FROM public.guard_requests WHERE id = fx.rq(5)) = 'approved'`, 'S: the request stays approved')}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    { name: 'L. the locked recheck: a start date moved out of the window between the selection and the locks does not return the guard',
      setup: `${world}\n${seed(1, FAR)}`, check: checkL, expect: 'pass' },
    { name: 'L control: without the window-or-hold predicate the run returns the guard early (the arm bites)',
      setup: `${world}\n${seed(1, FAR)}`, payload: payloadNoWindow, check: checkL, expectError: 'must NOT return the guard' },
    { name: 'T. three transactions: A, then B onto the unchanged status, then the enforce run with an expired licence returns B and spends A\'s ledger row',
      setup: `${world}\n${seed(1, FAR)}`, check: checkT, expect: 'pass' },
    { name: 'T control: the pre-migration bodies leave B held (the arm bites)',
      setup: `${world}\n${seed(1, FAR)}`, payload: payloadOld, check: checkT, expectError: 'B must be auto_returned' },
    { name: 'D. lock order: the undo of B and a bare delete of its movement overlap: exactly one 40P01, the other commits whole, consistent final state',
      setup: `${world}\n${seed(1, FAR)}`, check: checkD, expect: 'pass' },
    { name: 'S. the start-date gate (EWT06) is judged from the LOCKED row: a start date moved to tomorrow while the call waited refuses the posting and writes nothing',
      setup: `${world}\n${seed(1, FAR)}\n${seedS}`, payload: payloadDeploy, check: checkS, expect: 'pass' },
    { name: 'S control: the gate judged BEFORE the guard lock posts the guard early (the arm bites)',
      setup: `${world}\n${seed(1, FAR)}\n${seedS}`, payload: payloadDeployEarly, check: checkS, expectError: 'must refuse the posting' },
  ],
}

// shared with scripts/sql-arms/20270111100300-dayoff-return-bounded-locks.mjs (the same world and payload pieces)
export { world, licence, POSTINGS, MAT_NEW, RESTORE, REVERT, ADMIN, D1, FAR, mutate }
