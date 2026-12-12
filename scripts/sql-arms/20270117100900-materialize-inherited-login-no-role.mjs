// scripts/sql-arms/20270117100900-materialize-inherited-login-no-role.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Issue #3088 (from PR #3079 R3-S1), migration 20270117100900_materialize_deployment_gate.sql. materialize_one_request treats a caller as "the system" only
// when auth.uid() IS NULL AND the effective role coalesce(nullif(current_setting('role', true), 'none'), session_user) is service_role / postgres / supabase_admin
// AND the claims are absent or say service_role. The pgTAP file supabase/tests/licence_guard_request_override.test.sql proves the denial only after an explicit
// SET ROLE authenticated, and its claims-free call without a SET ROLE runs as the trusted owner.
//
// THE FAILURE THIS CATCHES: a future rewrite that trusts every caller whose role setting is 'none' (drops the session_user fallback, or the allowlist) would let
// ANY LOGIN role that merely INHERITS EXECUTE from `authenticated` (GRANT authenticated TO the login; connects with no jwt claims and no SET ROLE, so
// current_setting('role') = 'none' and session_user = that login) post a guard request as "the system" (movement + posting row), and every current test would
// still pass. No SET ROLE here on purpose: SET SESSION AUTHORIZATION makes the session_user the login and leaves the role setting at 'none'.
//
// WORLD: the pre-PR-4 world of 20270106110000-dayoff-return-locked-recheck.mjs (imported: world, payload bodies) + the 20270117100900 body of
// materialize_one_request, which is the payload. RLS is not modelled; the function is SECURITY DEFINER, so the login needs no table rights.
//
//   A. PASS: the inheriting login (no claims, no SET ROLE) calling it is refused with 42501 'Forbidden: Deployment edit access required to post a guard request';
//      the request is still approved and unlinked, and no movement and no posting row exist.
//   B. PASS (the fixture is real): the same call as the owner with no claims and no SET ROLE posts: one movement, one posting row, the request linked.
//   CONTROL C1: the role setting 'none' trusted (the session_user fallback dropped) -> the login posts as "the system": arm A's check fails.
//   CONTROL C2: the allowlist dropped (every role-less caller trusted) -> the login posts: arm A's check fails.
import lr, { mutate, world } from './20270106110000-dayoff-return-locked-recheck.mjs'
import { assert, slice } from './lib/kit.mjs'

// The body under test is the 20270117100900 definition, sliced together with its REVOKE / GRANT so the fixture ACL is production's (the template's default
// privileges leave EXECUTE on anon / PUBLIC until they run). A later migration that redefines materialize_one_request is NOT picked up here: a sql-arms spec may only
// readFileSync (scripts/lib/sql-arms-completeness.mjs fails closed on readdirSync), so it cannot discover the newest file; re-point MIG_DEPLOY when one lands.
const MIG_DEPLOY = 'supabase/migrations/20270128140100_materialize_actor_role.sql'
const MAT_DEPLOY = slice(MIG_DEPLOY, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', 'GRANT EXECUTE ON FUNCTION public.materialize_one_request(')
if (!MAT_DEPLOY.includes('REVOKE ALL ON FUNCTION public.materialize_one_request(')) throw new Error(`${MIG_DEPLOY}: the REVOKE of materialize_one_request is not between its body and its GRANT`)

const EFF_ROLE = "coalesce(nullif(current_setting('role', true), 'none'), session_user::text)"
const ALLOWLIST = "v_eff_role IN ('service_role', 'postgres', 'supabase_admin')"
const payload = (mat) => `${lr.payload}\n${mat}`
// C1: every caller whose role setting is 'none' is the owner; C2: the allowlist gone
const MAT_TRUST_NONE = mutate(MAT_DEPLOY, EFF_ROLE, "CASE WHEN current_setting('role', true) = 'none' THEN 'postgres' ELSE current_setting('role', true) END")
const MAT_NO_ALLOWLIST = mutate(MAT_DEPLOY, ALLOWLIST, 'true')

// roles are cluster-wide and every arm has its own database: create once, grant every time. INHERIT is the default, spelled out.
const loginSetup = `
DO $r$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inh_login') THEN CREATE ROLE inh_login LOGIN INHERIT NOSUPERUSER; END IF;
END $r$;
GRANT authenticated TO inh_login;`

const RQ = 'fx.rq(1)'
// the login has no right on schema fx: the call names the request by its literal id (fx.rq(1))
const RQ_LITERAL = 'b9b9b9b9-0000-4000-8000-000000000401'
const snap = `
CREATE TEMP TABLE before_state AS SELECT
  (SELECT count(*) FROM public.guard_movement_reports WHERE guard_id = fx.g(1)) AS mv,
  (SELECT count(*) FROM public.guard_request_postings) AS po,
  (SELECT status FROM public.guard_requests WHERE id = ${RQ}) AS st,
  (SELECT materialized_movement_id FROM public.guard_requests WHERE id = ${RQ}) AS lnk;`

// the call itself: as the login (SET SESSION AUTHORIZATION, no claims, no SET ROLE) or as the connecting owner; the outcome is kept in two session settings
const call = (asLogin) => `
SELECT set_config('arm.st', '', false), set_config('arm.msg', '', false);
${asLogin ? 'SET SESSION AUTHORIZATION inh_login;' : ''}
DO $t$ BEGIN
  IF ${asLogin ? "session_user::text <> 'inh_login'" : "session_user::text <> 'postgres'"} OR current_setting('role') <> 'none' OR current_setting('request.jwt.claims', true) IS NOT NULL AND current_setting('request.jwt.claims', true) <> '' THEN
    RAISE EXCEPTION 'fixture: the caller is not the claims-free, role-less session this arm names';
  END IF;
  PERFORM public.materialize_one_request('${RQ_LITERAL}'::uuid, 'cron');
  PERFORM set_config('arm.st', 'ok', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('arm.st', SQLSTATE, false); PERFORM set_config('arm.msg', SQLERRM, false);
END $t$;
RESET SESSION AUTHORIZATION;`

const shape = `
${assert(`has_function_privilege('inh_login', 'public.materialize_one_request(uuid, text)', 'EXECUTE') AND pg_has_role('inh_login', 'authenticated', 'USAGE')
  AND NOT has_function_privilege('anon', 'public.materialize_one_request(uuid, text)', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inh_login' AND rolsuper)
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = 'public.materialize_one_request(uuid, text)'::regprocedure
    AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'inh_login'))`,
  'fixture: inh_login must be a plain login that holds EXECUTE only through authenticated')}`

const checkLoginRefused = `
${shape}
${snap}
${call(true)}
${assert(`current_setting('arm.st') = '42501' AND current_setting('arm.msg') = 'Forbidden: Deployment edit access required to post a guard request'`,
  'A: the inheriting login with no claims and no SET ROLE must be refused (42501, Deployment edit access required), not treated as the system')}
${assert(`(SELECT status FROM public.guard_requests WHERE id = ${RQ}) = (SELECT st FROM before_state)
  AND (SELECT materialized_movement_id FROM public.guard_requests WHERE id = ${RQ}) IS NOT DISTINCT FROM (SELECT lnk FROM before_state)
  AND (SELECT status FROM public.guard_requests WHERE id = ${RQ}) = 'approved'`, 'A: the refused call must leave the request approved and unlinked')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE guard_id = fx.g(1)) = (SELECT mv FROM before_state)
  AND (SELECT count(*) FROM public.guard_request_postings) = (SELECT po FROM before_state)`, 'A: the refused call must write no movement and no posting row')}`

const checkOwnerPosts = `
${snap}
${call(false)}
${assert(`current_setting('arm.st') = 'ok'`, 'B: the owner with no claims and no SET ROLE must post (the fixture request is real)')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE guard_id = fx.g(1)) = (SELECT mv FROM before_state) + 1
  AND (SELECT count(*) FROM public.guard_request_postings WHERE request_id = ${RQ}) = 1
  AND (SELECT materialized_movement_id FROM public.guard_requests WHERE id = ${RQ}) IS NOT NULL`, 'B: the system call must write one movement, one posting row and link the request')}`

const setup = `${world}\nSELECT fx.mk(1, 'on_duty');\nSELECT fx.rq_mk(1, 1, -1);\n${loginSetup}`
const base = { setup, payload: payload(MAT_DEPLOY) }

export default {
  fixture: lr.fixture,
  template: lr.template,
  payload: payload(MAT_DEPLOY),
  arms: [
    { name: 'A. a login that only inherits EXECUTE from authenticated (no claims, no SET ROLE) is refused 42501 and writes nothing',
      ...base, check: checkLoginRefused, expect: 'pass' },
    { name: 'B. the owner with no claims and no SET ROLE posts the same request (the arm is not passing on a missing fixture row)',
      ...base, check: checkOwnerPosts, expect: 'pass' },
    { name: 'C1 control: role setting "none" trusted (session_user fallback dropped) lets the inheriting login post (the arm bites)',
      setup, payload: payload(MAT_TRUST_NONE), check: checkLoginRefused, expectError: 'must be refused' },
    { name: 'C2 control: the allowlist dropped lets the inheriting login post (the arm bites)',
      setup, payload: payload(MAT_NO_ALLOWLIST), check: checkLoginRefused, expectError: 'must be refused' },
  ],
}
