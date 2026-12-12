// scripts/sql-arms/20261107110000-sa-submit-date-backstop.mjs
// submit_sa_payroll_dmc DB backstop (20261107110000): the SA's OWN login (employees.user_id OR linked_user_ids) cannot
// submit a period whose end is after today in Manila; it gets 'too_early' and nothing is written.
//
// The payload is the real migration file. The fixture first installs the PRIOR state (the live body from 20261005150000:
// the PR 1 columns + the previous function), so CREATE OR REPLACE really replaces it and "SET and grants unchanged" is a
// real comparison, not a fresh create.
//
// Proves: own primary / linked login before the end -> too_early, nothing written; own login on the last day / after the end
// -> submitted; an admin actor (no employee link) before the end -> submitted; a no-link, no-admin actor before the end ->
// submitted (the RPC is NOT the authority on who may submit, the action is: this arm documents that); already_submitted and
// twin_submitted keep precedence over too_early; body = live body + the block (hash of the body with the block removed is the
// live md5); SET and grants unchanged; the Manila date is used whatever the session TimeZone is (two explicit-zone
// transactions, rolled back, asserting the zone applied).
// Controls (must FAIL): block removed; the Manila expression swapped for CURRENT_DATE; the linked-login arm removed; the
// own-login test made always true (admin exemption gone).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { createHash } from 'node:crypto'

const MIG = 'supabase/migrations/20261107110000_sa_submit_date_backstop.sql'
const PR1 = 'supabase/migrations/20261003100000_sa_payroll_submit_fingerprint.sql'
const LIVE = 'supabase/migrations/20261005150000_sa_payroll_dmc_window_unique.sql'

const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a === -1 || b === -1) throw new Error(`anchors not found in ${file}: ${from} .. ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
const payload = fs.readFileSync(MIG, 'utf8')
const PR1_PAYLOAD = slice(PR1, '-- BEGIN PR1', '-- END PR1')
// The previous function + its grants (the live body), WITHOUT the twin-guard trigger, so twin DMC rows can be seeded.
const LIVE_FN = slice(LIVE, 'CREATE OR REPLACE FUNCTION public.submit_sa_payroll_dmc', 'TO service_role;')

// The new block, as it appears in the migration body (from its leading newline to its closing END IF;).
const BLOCK_START = '\n  -- Backstop for the app'
const BLOCK_END = `    RETURN 'too_early';\n  END IF;\n`
const blockFrom = (sql) => {
  const a = sql.indexOf(BLOCK_START)
  const b = sql.indexOf(BLOCK_END)
  if (a === -1 || b === -1 || b < a) throw new Error('the new block was not found in the migration payload')
  return { a, b: b + BLOCK_END.length }
}
const BLOCK = (() => { const { a, b } = blockFrom(payload); return payload.slice(a, b) })()
const withoutBlock = (sql) => { const { a, b } = blockFrom(sql); return sql.slice(0, a) + sql.slice(b) }

// Mutations for the controls. Each throws if its target is absent, so a control can never silently become a no-op.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, to)
}
const noBlock = withoutBlock(payload)
const currentDate = mutate(payload, /timezone\('Asia\/Manila', now\(\)\)::date/, 'CURRENT_DATE', 'the Manila date expression')
const noLinked = mutate(payload, / OR p_actor = ANY \(e\.linked_user_ids\)/, '', 'the linked_user_ids test')
const alwaysOwn = mutate(payload, /AND EXISTS \(SELECT 1 FROM public\.employees e[\s\S]*?\) THEN\n    RETURN 'too_early'/, "THEN\n    RETURN 'too_early'", 'the own-login EXISTS')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
// auth users (actors)
const U_OWN = 1, U_PRIM = 2, U_LINK = 3, U_ADMIN = 4, U_STRANGER = 5
// employees (SAs)
const E_OWN = 101, E_LINK = 102, E_OTHER = 103
// payroll periods: FUT ends in 3 days, LAST ends today, PAST ended yesterday (Manila); FUT_B is FUT's twin (same dates)
const P_FUT = 901, P_FUT_B = 902, P_LAST = 903, P_PAST = 904, P_CLK = 920
const D_OWN_FUT = 501, D_LINK_FUT = 502, D_OTHER_FUT = 503, D_OWN_LAST = 504, D_OWN_PAST = 505, D_OWN_FUT_B = 506

const MANILA = `timezone('Asia/Manila', now())::date`

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API role (and PUBLIC), so deleting the
-- migration's REVOKE would otherwise pass every grants arm.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
INSERT INTO auth.users VALUES ${[U_OWN, U_PRIM, U_LINK, U_ADMIN, U_STRANGER].map((n) => `('${id(n)}')`).join(', ')};

CREATE TABLE public.employees (
  id uuid PRIMARY KEY,
  user_id uuid,
  linked_user_ids uuid[] NOT NULL DEFAULT '{}'
);
GRANT ALL ON public.employees TO service_role;
INSERT INTO public.employees (id, user_id, linked_user_ids) VALUES
  ('${id(E_OWN)}', '${id(U_OWN)}', '{}'),
  ('${id(E_LINK)}', '${id(U_PRIM)}', ARRAY['${id(U_LINK)}']::uuid[]),
  ('${id(E_OTHER)}', NULL, '{}');

CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, start_date date NOT NULL, end_date date NOT NULL, period_code text);
GRANT ALL ON public.payroll_periods TO service_role;
INSERT INTO public.payroll_periods VALUES
  ('${id(P_FUT)}',   ${MANILA} - 11, ${MANILA} + 3, 'FUT'),
  ('${id(P_FUT_B)}', ${MANILA} - 11, ${MANILA} + 3, 'FUT'),
  ('${id(P_LAST)}',  ${MANILA} - 14, ${MANILA},     'LAST'),
  ('${id(P_PAST)}',  ${MANILA} - 15, ${MANILA} - 1, 'PAST');
CREATE TABLE public.sa_payroll_dmcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id uuid NOT NULL,
  payroll_period_id uuid NOT NULL REFERENCES public.payroll_periods(id),
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','denied')),
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  total_mcdo_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_operation_hours numeric(5,2) NOT NULL DEFAULT 0,
  total_admin_hours numeric(5,2) NOT NULL DEFAULT 0,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sa_id, payroll_period_id)
);
GRANT ALL ON public.sa_payroll_dmcs TO service_role;
${PR1_PAYLOAD}
-- The previous (live) function, so the payload REPLACES something. No twin-guard trigger: twin rows may be seeded.
${LIVE_FN}
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES
  ('${id(D_OWN_FUT)}',   '${id(E_OWN)}',   '${id(P_FUT)}'),
  ('${id(D_LINK_FUT)}',  '${id(E_LINK)}',  '${id(P_FUT)}'),
  ('${id(D_OTHER_FUT)}', '${id(E_OTHER)}', '${id(P_FUT)}'),
  ('${id(D_OWN_LAST)}',  '${id(E_OWN)}',   '${id(P_LAST)}'),
  ('${id(D_OWN_PAST)}',  '${id(E_OWN)}',   '${id(P_PAST)}');
`

const asService = `SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const reset = 'RESET ROLE;'
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const call = (dmc, actor) => `public.submit_sa_payroll_dmc('${id(dmc)}', '${id(actor)}', 10.50, 20.00, 1.25, 'fp-${dmc}', 1)`
// Calls the RPC as service_role and raises "expected <x>, got <y>" unless it returns x.
const expectOutcome = (dmc, actor, want) => `DO $t$ DECLARE r text; BEGIN SELECT ${call(dmc, actor)} INTO r;
  IF r IS DISTINCT FROM '${want}' THEN RAISE EXCEPTION 'expected ${want}, got %', coalesce(r, 'NULL'); END IF; END $t$;`
const submitted = (dmc) => `(SELECT submitted_at IS NOT NULL FROM public.sa_payroll_dmcs WHERE id = '${id(dmc)}')`
const untouched = (dmc) => assert(`(SELECT submitted_at IS NULL AND submitted_by IS NULL AND review_status = 'pending' AND source_fingerprint IS NULL
    AND total_mcdo_hours = 0 AND total_operation_hours = 0 AND total_admin_hours = 0 FROM public.sa_payroll_dmcs WHERE id = '${id(dmc)}')`, 'a refused submit wrote the row')
const run = (dmc, actor, want) => `${asService} ${expectOutcome(dmc, actor, want)} ${reset}`

// Local wall time of the fixed instant 2026-01-15 12:00 UTC in each zone (no daylight saving in either), so the arm's own
// SET is checked by behaviour, not by reading a setting: the result is the same on any host.
const LOCAL_NOON_UTC = { 'Pacific/Pago_Pago': '2026-01-15 01:00:00', 'Pacific/Kiritimati': '2026-01-16 02:00:00' }
// One clock scenario: an explicit transaction under a non-Manila TimeZone. The fixture dates are computed from the Manila
// date INSIDE the transaction, the RPC is called as service_role, and the result is asserted before ROLLBACK. The harness does
// not wrap arms in a transaction, so BEGIN/ROLLBACK is the arm's own; the TimeZone assertion makes a SET that did not apply
// fail loudly. endOffset: period end = Manila today + endOffset; want: the outcome for the SA's own login.
const clock = (zone, endOffset, want) => `
BEGIN;
SET LOCAL TIME ZONE '${zone}';
${assert(`(TIMESTAMPTZ '2026-01-15 12:00:00+00')::timestamp = '${LOCAL_NOON_UTC[zone]}'`, `clock: TimeZone ${zone} did not apply`)}
INSERT INTO public.payroll_periods VALUES ('${id(P_CLK)}', ${MANILA} - 14, ${MANILA} + (${endOffset}), 'CLK');
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES ('${id(900)}', '${id(E_OWN)}', '${id(P_CLK)}');
SET LOCAL ROLE service_role;
DO $t$ DECLARE r text; BEGIN SELECT ${call(900, U_OWN)} INTO r;
  IF r IS DISTINCT FROM '${want}' THEN RAISE EXCEPTION 'clock: in ${zone} with the period ending Manila today + ${endOffset}, expected ${want}, got %', coalesce(r, 'NULL'); END IF; END $t$;
RESET ROLE;
${assert(`(TIMESTAMPTZ '2026-01-15 12:00:00+00')::timestamp = '${LOCAL_NOON_UTC[zone]}'`, `clock: TimeZone ${zone} was lost`)}
${assert(`${submitted(900)} = ${want === 'submitted'}`, `clock: written state does not match ${want}`)}
ROLLBACK;`
// Pago_Pago (UTC-11) and Kiritimati (UTC+14) are 25 hours apart, so at any instant at least one of them is on a different
// calendar day from Manila. Scenario A: the last day (Manila) must submit, B: the day before the end must be refused.
// A CURRENT_DATE implementation gets A wrong where the zone's date is behind Manila, and B where it is ahead.
const clockCheck = ['Pacific/Pago_Pago', 'Pacific/Kiritimati'].map((z) => `${clock(z, 0, 'submitted')}\n${clock(z, 1, 'too_early')}`).join('\n')

const FN = 'public.submit_sa_payroll_dmc(uuid,uuid,numeric,numeric,numeric,text,integer)'
// The prior state's SET + grants, captured by the arm's own `setup` (it runs BEFORE the payload), compared after it.
const SNAP = `CREATE TABLE public.fn_before AS SELECT p.proconfig, p.prosecdef, p.proowner, p.proacl::text AS acl FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure;`

export default {
  fixture,
  payload,
  arms: [
    // ---- the refusal ----
    { name: "own primary login (employees.user_id) before the period's end -> too_early, nothing written", check: `${run(D_OWN_FUT, U_OWN, 'too_early')} ${untouched(D_OWN_FUT)}`, expect: 'pass' },
    { name: 'linked login (linked_user_ids) before the end -> too_early, nothing written', check: `${run(D_LINK_FUT, U_LINK, 'too_early')} ${untouched(D_LINK_FUT)}`, expect: 'pass' },
    { name: "the SA's primary login on a record that also has a linked login is refused too", check: `${run(D_LINK_FUT, U_PRIM, 'too_early')} ${untouched(D_LINK_FUT)}`, expect: 'pass' },
    { name: 'own login ON the last day (Manila) -> submitted', check: `${run(D_OWN_LAST, U_OWN, 'submitted')} ${assert(submitted(D_OWN_LAST), 'not written')}`, expect: 'pass' },
    { name: 'own login after the end -> submitted', check: `${run(D_OWN_PAST, U_OWN, 'submitted')} ${assert(submitted(D_OWN_PAST), 'not written')}`, expect: 'pass' },
    { name: 'admin actor (no employee link) before the end -> submitted (on behalf of an SA)', check: `${run(D_OWN_FUT, U_ADMIN, 'submitted')} ${assert(submitted(D_OWN_FUT), 'not written')}`, expect: 'pass' },
    { name: "an admin whose login is linked on ANOTHER SA's row is not 'own' for this SA -> submitted", check: `${run(D_OWN_FUT, U_LINK, 'submitted')} ${assert(submitted(D_OWN_FUT), 'not written')}`, expect: 'pass' },
    { name: 'actor with NO link and NO admin role before the end -> submitted (the RPC is not the authority on who may submit; the action is)', check: `${run(D_OTHER_FUT, U_STRANGER, 'submitted')} ${assert(submitted(D_OTHER_FUT), 'not written')}`, expect: 'pass' },

    // ---- precedence ----
    { name: 'already_submitted wins over too_early (own login, early, already submitted)', setup: `UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(D_OWN_FUT)}';`, check: run(D_OWN_FUT, U_OWN, 'already_submitted'), expect: 'pass' },
    { name: 'twin_submitted wins over too_early (own login, early, the twin row is submitted)', setup: `INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES ('${id(D_OWN_FUT_B)}', '${id(E_OWN)}', '${id(P_FUT_B)}');
      UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(D_OWN_FUT_B)}';`, check: `${run(D_OWN_FUT, U_OWN, 'twin_submitted')} ${untouched(D_OWN_FUT)}`, expect: 'pass' },
    { name: 'not_found and no_period are unchanged', check: `${asService} DO $t$ BEGIN
        IF public.submit_sa_payroll_dmc('${id(999)}', '${id(U_OWN)}', 0, 0, 0, 'x', 1) <> 'not_found' THEN RAISE EXCEPTION 'expected not_found'; END IF; END $t$;`, expect: 'pass' },

    // ---- the clock ----
    { name: 'CLOCK: the Manila date decides, whatever the session TimeZone (Pago_Pago and Kiritimati, rolled back)', check: clockCheck, expect: 'pass' },

    // ---- the replacement itself ----
    {
      name: 'body = the live body + the block: removing the block gives md5 d6b9f977cae9e4fa4b3c6fbfac672d0c (2365 chars)',
      check: `${assert(`(SELECT length(p.prosrc) FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = ${payload.slice(payload.indexOf('$$') + 2, payload.indexOf('$$', payload.indexOf('$$') + 2)).length}`, 'prosrc length is not the migration body')}
        ${assert(`(SELECT length(replace(p.prosrc, $blk$${BLOCK}$blk$, '')) FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = 2365`, 'block removal does not give the live body length')}
        ${assert(`(SELECT md5(replace(p.prosrc, $blk$${BLOCK}$blk$, '')) FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = 'd6b9f977cae9e4fa4b3c6fbfac672d0c'`, 'body minus the block is not the live body')}
        ${assert(`(SELECT (length(p.prosrc) - length(replace(p.prosrc, $blk$${BLOCK}$blk$, ''))) / length($blk$${BLOCK}$blk$) FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = 1`, 'the block must appear exactly once')}
        ${assert(`position('RETURN ''twin_submitted''' IN (SELECT prosrc FROM pg_proc WHERE oid = '${FN}'::regprocedure)) < position('RETURN ''too_early''' IN (SELECT prosrc FROM pg_proc WHERE oid = '${FN}'::regprocedure))
          AND position('RETURN ''too_early''' IN (SELECT prosrc FROM pg_proc WHERE oid = '${FN}'::regprocedure)) < position('UPDATE public.sa_payroll_dmcs' IN (SELECT prosrc FROM pg_proc WHERE oid = '${FN}'::regprocedure))`, 'the block is not between the twin check and the UPDATE')}`,
      expect: 'pass',
    },
    {
      name: 'SET and grants unchanged: SECURITY INVOKER, same proconfig and owner, service_role only, no PUBLIC / anon / authenticated',
      setup: SNAP,
      check: `${assert(`(SELECT p.proconfig = b.proconfig AND p.prosecdef = b.prosecdef AND p.proowner = b.proowner FROM pg_proc p, public.fn_before b WHERE p.oid = '${FN}'::regprocedure)`, 'SET / security / owner changed by the replacement')}
        ${assert(`(SELECT p.proconfig FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = ARRAY['search_path=public, pg_temp']`, 'proconfig is not search_path = public, pg_temp')}
        ${assert(`NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure)`, 'became SECURITY DEFINER')}
        ${assert(`(SELECT p.proacl::text FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = (SELECT acl FROM public.fn_before)`, 'the ACL changed')}
        ${assert(`has_function_privilege('service_role', '${FN}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
        ${assert(`NOT has_function_privilege('authenticated', '${FN}', 'EXECUTE')`, 'authenticated has EXECUTE')}
        ${assert(`NOT has_function_privilege('anon', '${FN}', 'EXECUTE')`, 'anon has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${FN}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}
        ${assert(`(SELECT count(*) FROM pg_proc WHERE proname = 'submit_sa_payroll_dmc') = 1`, 'an overload appeared')}`,
      expect: 'pass',
    },

    // ---- controls: each mutated payload MUST be caught ----
    { name: 'CONTROL: without the block an own early submit goes through (the too_early arm catches it)', payload: noBlock, check: `${run(D_OWN_FUT, U_OWN, 'too_early')}`, expectError: 'expected too_early, got submitted' },
    { name: 'CONTROL: without the block the linked-login arm is caught too', payload: noBlock, check: `${run(D_LINK_FUT, U_LINK, 'too_early')}`, expectError: 'expected too_early, got submitted' },
    { name: 'CONTROL: with CURRENT_DATE instead of the Manila date the clock arm is caught (a zone is on another day from Manila at every instant)', payload: currentDate, check: clockCheck, expectError: 'clock: in Pacific/' },
    { name: 'CONTROL: without the linked_user_ids test a linked login slips through', payload: noLinked, check: run(D_LINK_FUT, U_LINK, 'too_early'), expectError: 'expected too_early, got submitted' },
    { name: 'CONTROL: with the own-login test always true an admin on behalf is wrongly refused', payload: alwaysOwn, check: run(D_OWN_FUT, U_ADMIN, 'submitted'), expectError: 'expected submitted, got too_early' },
    { name: 'CONTROL: with the block ahead of the already_submitted check removed the body check catches a changed live body', payload: mutate(payload, /RETURN 'not_found';/, "RETURN 'not_found_x';", 'a not_found return'), check: assert(`(SELECT md5(replace(p.prosrc, $blk$${BLOCK}$blk$, '')) FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = 'd6b9f977cae9e4fa4b3c6fbfac672d0c'`, 'body minus the block is not the live body'), expectError: 'body minus the block is not the live body' },
  ],
}

// The migration's own hash proof, at spec load: a body that cannot be reduced to the live md5 is a spec error, not an arm.
{
  const a = payload.indexOf('$$') + 2
  const body = payload.slice(a, payload.indexOf('$$', a))
  const live = createHash('md5').update(withoutBlock(body)).digest('hex')
  if (live !== 'd6b9f977cae9e4fa4b3c6fbfac672d0c') throw new Error(`the migration body minus the block hashes to ${live}, not the live md5`)
}
