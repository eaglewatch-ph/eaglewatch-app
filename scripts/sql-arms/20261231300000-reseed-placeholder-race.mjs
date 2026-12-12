// scripts/sql-arms/20261231300000-reseed-placeholder-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The roster import protects a guard's confirmed phone / civil status, migration 20261231300000. Its apply path locks the matched employee rows FIRST and then
// re-checks that none of them became an OPEN placeholder (is_placeholder with no guard code) while it waited for the lock. The functional proof of every rule is
// supabase/tests/reseed_protect_confirmed_details.test.sql; this spec holds what one transaction cannot show: the ORDER of two overlapping transactions on one
// employee, against the REAL 4-argument import body sliced from the migration.
//
// WORLD: the pre-PR-4 world of 20261108120000-gm-file-movement-race.mjs (employees, movements, the status-audit trigger, the dblink helpers fx.*) plus the
// licence tables and migration A of 20261227100100-licence-posting-race.mjs (the import reads the licence verdict), plus what the new body reads and these
// worlds lack (accessibility_reports, a few employees columns, roster_import_runs.covered_through). PAYLOAD: the helper functions, the tables and the import
// function of the migration. The import runs with no claims (the service-role runner). Every wait is "until blocked" or "until finished"; a race that did not
// happen fails the arm.
//
//   F1  (R6-F1) a coded placeholder loses its guard code (a concurrent edit commits) while the import chunk waits for the row lock: the chunk matched it by code from the
//       snapshot it read before the wait, and must stop with 22023 before writing anything. CONTROL F1c: without that check the chunk writes into the open placeholder.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261231300000_reseed_protect_confirmed_details.sql'
const MIG_A = 'supabase/migrations/20261227100000_licence_posting_foundation.sql'
const A = fs.readFileSync(MIG_A, 'utf8')
const HELPERS = slice(MIG, 'CREATE OR REPLACE FUNCTION public._old_site_norm_civil(', 'GRANT EXECUTE ON FUNCTION public._old_site_civil_readable(text) TO service_role;')
const TABLES = slice(MIG, 'CREATE TABLE IF NOT EXISTS public.old_site_guard_details (', 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.old_site_diff_marks TO service_role;')
const FN = slice(MIG, 'CREATE OR REPLACE FUNCTION public._reseed_employees_run(', '$function$;')
const CHECK = `IF EXISTS (SELECT 1 FROM _roster_in i JOIN public.employees e ON e.id = i.matched_employee_id
                WHERE e.is_placeholder AND e.guard_code IS NULL) THEN`
if (FN.split(CHECK).length !== 2) throw new Error('control F1c: expected exactly one open-placeholder check')
const FN_NO_PLACEHOLDER_CHECK = FN.replace(CHECK, () => 'IF false THEN')
const payloadOf = (fn) => `${A}\n${HELPERS}\n${TABLES}\nDROP FUNCTION IF EXISTS public._reseed_employees_run(jsonb, boolean);\n${fn}`

// what the licence code reads and the pre-PR-4 world lacks (as 20261227100100-licence-posting-race.mjs), then what the new import body reads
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
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(r && ARRAY['super_admin', 'admin', 'department_manager']::text[], false) $$;
CREATE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
CREATE FUNCTION public.gm_closed_store_conflict(p_cs text, p_cd uuid, p_ns text, p_nd uuid, p_unassign boolean DEFAULT false) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT NULL::jsonb $$;
-- the new import body
ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS user_id uuid, ADD COLUMN IF NOT EXISTS linked_user_ids uuid[], ADD COLUMN IF NOT EXISTS contact_number text,
  ADD COLUMN IF NOT EXISTS civil_status text, ADD COLUMN IF NOT EXISTS street text, ADD COLUMN IF NOT EXISTS city text;
ALTER TABLE public.roster_import_runs ADD COLUMN IF NOT EXISTS covered_through date;
CREATE TABLE IF NOT EXISTS public.accessibility_reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid, submitted_by uuid, submitted_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.accessibility_reports ADD COLUMN IF NOT EXISTS submitted_at_repaired boolean NOT NULL DEFAULT false;
-- one open run per arm: the sheet's export day is yesterday (Manila)
INSERT INTO public.roster_import_runs (run_day, started_at, covered_through) VALUES ((now() AT TIME ZONE 'Asia/Manila')::date - 1, now(), (now() AT TIME ZONE 'Asia/Manila')::date - 1);
`
const yesterday = `((now() AT TIME ZONE 'Asia/Manila')::date - 1)`
const run = `(SELECT run_id FROM public.roster_import_runs ORDER BY run_id DESC LIMIT 1)`
const as = (label, claims = null) => `SELECT fx.conn('${label}', ${claims === null ? 'NULL' : `'${claims}'`});`
const begin = (label) => `SELECT fx.exec('${label}', 'BEGIN');`
const commit = (label) => `SELECT fx.exec('${label}', 'COMMIT');`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const phoneImportSql = (n) => `format('SELECT public._reseed_employees_run(%L::jsonb, true, %L::date, %s)::text',
  jsonb_build_array(jsonb_build_object('guard_code', fx.code(${n}), 'status', 'on_duty', 'contact_number', '09000000001', 'old_site_contact', '09000000001')), ${yesterday}, ${run})`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: payloadOf(FN),
  arms: [
    {
      name: 'F1. a coded placeholder loses its guard code while the import waits for its row: the chunk stops with 22023 and writes nothing',
      setup: `${world}\nSELECT fx.mk(1, 'on_duty');\nUPDATE public.employees SET is_placeholder = true WHERE id = fx.g(1);`,
      check: `${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'UPDATE public.employees SET guard_code = NULL WHERE id = fx.g(1) RETURNING id');
SELECT fx.send('s2', 'imp', ${phoneImportSql(1)});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'imp');
${assert(`${out('imp')} = '22023'`, 'F1: the chunk must stop with 22023 once the matched employee is an open placeholder')}
${assert(`(SELECT contact_number IS NULL AND guard_code IS NULL AND is_placeholder FROM public.employees WHERE id = fx.g(1))`, 'F1: the employee row is unchanged by the import')}`,
      expect: 'pass',
    },
    {
      name: 'F1c. CONTROL: without the open-placeholder check the chunk writes the sheet\'s number into the open placeholder',
      setup: `${world}\nSELECT fx.mk(1, 'on_duty');\nUPDATE public.employees SET is_placeholder = true WHERE id = fx.g(1);`,
      payload: payloadOf(FN_NO_PLACEHOLDER_CHECK),
      check: `${as('s1')}
${as('s2')}
${begin('s1')}
SELECT fx.call('s1', 'UPDATE public.employees SET guard_code = NULL WHERE id = fx.g(1) RETURNING id');
SELECT fx.send('s2', 'imp', ${phoneImportSql(1)});
SELECT fx.wait_blocked('s2', 's1');
${commit('s1')}
SELECT fx.finish('s2', 'imp');
${assert(`${out('imp')} = 'ok'`, 'F1c: the chunk completes without the check')}
${assert(`(SELECT contact_number FROM public.employees WHERE id = fx.g(1)) = '09000000001'`, 'F1c: the import wrote into the open placeholder (proves arm F1 bites)')}`,
      expect: 'pass',
    },
  ],
}
