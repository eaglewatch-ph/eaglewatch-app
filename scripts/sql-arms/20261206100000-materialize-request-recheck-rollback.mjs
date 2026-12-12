// scripts/sql-arms/20261206100000-materialize-request-recheck-rollback.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Rehearsal of the ROLLBACK of migration 20261206100000_materialize_request_recheck.sql (its header: restore materialize_one_request and
// cron_materialize_due_requests(boolean) to the 20261128100100 sections 1 and 2 bodies, ACL and comments). The world holds the BASELINE: the
// two bodies sliced from the 20261128100100 file (each with its REVOKE / GRANT / COMMENT). It records md5(pg_get_functiondef), proconfig,
// proacl, prosecdef and the comment of both, applies the migration, then the rollback (both bodies, THEN DROP TABLE of the deferral table),
// and asserts both equal the baseline and the table is gone.
//
//   1. PASS arm: migration then rollback = baseline.
//   2. CONTROLS: a skipped step (the cron function left on the new body; the table left behind) fails the comparison: it has teeth.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261206100000_materialize_request_recheck.sql'
const OLD = 'supabase/migrations/20261128100100_closed_store_request_awol_dmc.sql'
const B_MAT = slice(OLD, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', "a permanently-out guard raises EWT01.';")
const B_CRON = slice(OLD, 'CREATE FUNCTION public.cron_materialize_due_requests(', "(EWT02, same run).';")
// same signature: the rollback replaces the function in place (the header says CREATE OR REPLACE), it never drops it
const R_CRON = B_CRON.replace('CREATE FUNCTION public.cron_materialize_due_requests(', 'CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(')
if (R_CRON === B_CRON) throw new Error('the rollback cron slice did not change to CREATE OR REPLACE')

const FNS = ['public.materialize_one_request(uuid, text)', 'public.cron_materialize_due_requests(boolean)']

const worldSetup = `
-- Mimic Supabase: functions created in public are born executable by every API role; the REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
-- the deferral table this migration adds references guard_requests(id); the baseline functions read nothing at create time
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY);
${B_MAT}
${B_CRON}
CREATE TABLE public.rb_baseline AS
SELECT p.oid::regprocedure::text AS k, md5(pg_get_functiondef(p.oid)) AS def, p.proconfig::text AS cfg, p.proacl::text AS acl,
       p.prosecdef AS definer, obj_description(p.oid, 'pg_proc') AS cmt
  FROM pg_proc p WHERE p.oid IN (${FNS.map((f) => `'${f}'::regprocedure`).join(', ')});
`

// the header order: the function bodies first, THEN the table (nothing references it once the old bodies are back)
const rollback = ({ skipCron = false, skipDrop = false } = {}) => `
${B_MAT}
${skipCron ? '' : R_CRON}
${skipDrop ? '' : 'DROP TABLE public.guard_request_materialize_deferrals;'}
`

const baselineCheck = `
DO $t$ DECLARE r record; BEGIN
  IF (SELECT count(*) FROM public.rb_baseline) <> ${FNS.length} THEN RAISE EXCEPTION 'rollback rehearsal: the baseline does not hold both functions'; END IF;
  FOR r IN SELECT * FROM public.rb_baseline LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(r.k) AND md5(pg_get_functiondef(p.oid)) = r.def
                    AND p.proconfig::text IS NOT DISTINCT FROM r.cfg AND p.proacl::text IS NOT DISTINCT FROM r.acl
                    AND p.prosecdef = r.definer AND obj_description(p.oid, 'pg_proc') IS NOT DISTINCT FROM r.cmt) THEN
      RAISE EXCEPTION 'rollback: % differs from the baseline (definition, settings, ACL, SECURITY DEFINER flag or comment)', r.k;
    END IF;
  END LOOP;
  IF to_regprocedure('public.cron_materialize_due_requests()') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback: an argument-less cron_materialize_due_requests() appeared';
  END IF;
  IF to_regclass('public.guard_request_materialize_deferrals') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback: the deferral table is still there';
  END IF;
END $t$;`

export default {
  fixture: race.fixture,
  payload: fs.readFileSync(MIG, 'utf8'),
  arms: [
    {
      name: 'rollback: migration then the header rollback restores both functions to the 20261128100100 baseline (definition, proconfig, proacl, prosecdef, comment)',
      setup: worldSetup,
      inject: rollback(),
      check: baselineCheck,
      expect: 'pass',
    },
    {
      name: 'CONTROL: a skipped rollback step (cron left on the new body) fails the baseline comparison',
      setup: worldSetup,
      inject: rollback({ skipCron: true }),
      check: baselineCheck,
      expectError: 'cron_materialize_due_requests(boolean) differs from the baseline',
    },
    {
      name: 'CONTROL: a skipped DROP TABLE leaves the deferral table behind and fails the comparison',
      setup: worldSetup,
      inject: rollback({ skipDrop: true }),
      check: baselineCheck,
      expectError: 'the deferral table is still there',
    },
  ],
}
