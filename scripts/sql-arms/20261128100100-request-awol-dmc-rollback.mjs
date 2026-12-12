// scripts/sql-arms/20261128100100-request-awol-dmc-rollback.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Rehearsal of the ROLLBACK of PR 3b-1 part SQL-B (migration 20261128100100_closed_store_request_awol_dmc.sql; the rollback list is in its header and
// in docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, Rev 4 resolution P1-3). The world holds the BASELINE of the six functions the
// migration touches, built from the same files and line ranges that define them on main (materialize_one_request + cron_materialize_due_requests
// 20260818170000, revert_awol_unverified 20260606210300, apply_awol_unverified 20260606210400, dmc_claim_free_text_placeholder
// 20261006200000:59-164, each with its final ACL: the repo's REVOKE / GRANT lines equal the 20260907100000 re-assertion). It records
// md5(pg_get_functiondef), proconfig, proacl, prosecdef and the comment of every one, applies the migration, then the rollback in the header's
// order (dmc claim restored, predicate dropped, the AWOL pair restored, the boolean cron dropped and the argument-less one recreated, then
// materialize_one_request restored) and asserts every function equals its baseline and nothing the migration added is left.
//
//   1. PASS arm: migration then rollback = baseline, and the argument-less cron runs again (old app against old SQL works).
//   2. CONTROL: a skipped step (materialize_one_request left on the new body) fails the comparison: the comparison has teeth.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261128100100_closed_store_request_awol_dmc.sql'
const F_CRON = 'supabase/migrations/20260818170000_materialize_cron_to_node.sql'
const F_REV = 'supabase/migrations/20260606210300_revert_awol_unverified_rpc.sql'
const F_APP = 'supabase/migrations/20260606210400_apply_awol_unverified_fix_dates.sql'
const F_DMC = 'supabase/migrations/20261006200000_render_followups_additive.sql'

const B_MAT = slice(F_CRON, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', "fires request_materialized via fanOutNotifications so the kind routes through the registry.';")
const B_CRON_DROP = 'DROP FUNCTION IF EXISTS public.cron_materialize_due_requests();'
const B_CRON = slice(F_CRON, 'CREATE FUNCTION public.cron_materialize_due_requests()', "event for the route to fan notifications out from (no notification INSERTs here).';")
const B_REV = fs.readFileSync(F_REV, 'utf8')
const B_APP = fs.readFileSync(F_APP, 'utf8')
const B_DMC = slice(F_DMC, 'CREATE OR REPLACE FUNCTION public.dmc_claim_free_text_placeholder(', 'GRANT  EXECUTE ON FUNCTION public.dmc_claim_free_text_placeholder(')

const mig = fs.readFileSync(MIG, 'utf8')

const FNS = [
  'public.materialize_one_request(uuid, text)',
  'public.revert_awol_unverified(uuid)',
  'public.apply_awol_unverified(uuid, uuid)',
  'public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])',
]
const CRON_OLD = 'public.cron_materialize_due_requests()'

const worldSetup = `
-- Mimic Supabase: functions created in public are born executable by every API role; the REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
${B_MAT}
${B_CRON_DROP}
${B_CRON}
${B_REV}
${B_APP}
${B_DMC}
CREATE TABLE public.rb_baseline AS
SELECT p.oid::regprocedure::text AS k, md5(pg_get_functiondef(p.oid)) AS def, p.proconfig::text AS cfg, p.proacl::text AS acl,
       p.prosecdef AS definer, obj_description(p.oid, 'pg_proc') AS cmt
  FROM pg_proc p WHERE p.oid IN (${[...FNS, CRON_OLD].map((f) => `'${f}'::regprocedure`).join(', ')});
`

// the rollback, in the header's order (the app is reverted first; this is the SQL half)
const rollback = ({ skipMat = false } = {}) => `
${B_DMC}
DROP FUNCTION public.dmc_store_served_in_period(uuid, date, date);
${B_APP}
${B_REV}
DROP FUNCTION public.cron_materialize_due_requests(boolean);
${B_CRON}
${skipMat ? '' : B_MAT}
`

const baselineCheck = `
DO $t$ DECLARE r record; BEGIN
  IF (SELECT count(*) FROM public.rb_baseline) <> ${FNS.length + 1} THEN RAISE EXCEPTION 'rollback rehearsal: the baseline does not hold all ${FNS.length + 1} functions'; END IF;
  FOR r IN SELECT * FROM public.rb_baseline LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(r.k) AND md5(pg_get_functiondef(p.oid)) = r.def
                    AND p.proconfig::text IS NOT DISTINCT FROM r.cfg AND p.proacl::text IS NOT DISTINCT FROM r.acl
                    AND p.prosecdef = r.definer AND obj_description(p.oid, 'pg_proc') IS NOT DISTINCT FROM r.cmt) THEN
      RAISE EXCEPTION 'rollback: % differs from the baseline (definition, settings, ACL, SECURITY DEFINER flag or comment)', r.k;
    END IF;
  END LOOP;
  IF to_regprocedure('public.cron_materialize_due_requests(boolean)') IS NOT NULL OR to_regprocedure('public.dmc_store_served_in_period(uuid, date, date)') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback: an object the migration added is still there';
  END IF;
END $t$;`

// old app against old SQL: the argument-less call resolves and runs (an empty world has nothing to do)
const entryPoint = `
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, request_type text, status text, subject_guard_id uuid, start_date date, materialized_movement_id uuid);
CREATE TABLE public.guard_request_audit (id bigserial PRIMARY KEY, request_id uuid, from_status text, to_status text, actor_id uuid, actor_role text, reason text);
CREATE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
DO $t$ BEGIN
  IF (SELECT count(*) FROM public.cron_materialize_due_requests()) IS NULL THEN RAISE EXCEPTION 'unreachable'; END IF;
END $t$;`

export default {
  fixture: race.fixture,
  payload: mig,
  arms: [
    {
      name: 'rollback: migration then the header rollback restores all six functions to the baseline (definition, proconfig, proacl, prosecdef, comment) and removes what it added; the argument-less cron runs again',
      setup: worldSetup,
      inject: rollback(),
      check: `${baselineCheck}\n${entryPoint}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL: a skipped rollback step (materialize_one_request left on the new body) fails the baseline comparison',
      setup: worldSetup,
      inject: rollback({ skipMat: true }),
      check: baselineCheck,
      expectError: 'materialize_one_request(uuid,text) differs from the baseline',
    },
  ],
}
