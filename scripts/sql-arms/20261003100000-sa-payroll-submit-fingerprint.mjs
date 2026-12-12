// scripts/sql-arms/20261003100000-sa-payroll-submit-fingerprint.mjs
// PR 1 — submit_sa_payroll_dmc. Proves: service role submits and stamps the
// fingerprint; a second submit, a twin-window submit (twin submitted OR decided)
// and an unknown id are refused; a different window / different SA is not a
// twin; authenticated + anon cannot EXECUTE; the PR S guard still admits a blank
// draft but refuses a session INSERT that pre-sets any new column; and two
// CONCURRENT submits of twin rows → exactly one succeeds (and the control with
// the advisory lock removed shows the race is real).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261003100000_sa_payroll_submit_fingerprint.sql'
const migLines = fs.readFileSync(MIG, 'utf8').split('\n')
const pa = migLines.findIndex((l) => l.includes('-- BEGIN PR1'))
const pb = migLines.findIndex((l, i) => i >= pa && l.includes('-- END PR1'))
const fullPayload = migLines.slice(pa, pb + 1).join('\n')
if (!fullPayload.includes('PERFORM pg_advisory_xact_lock(')) throw new Error('race control: lock line not found in the migration payload')
const noLock = fullPayload.replace(/PERFORM pg_advisory_xact_lock\([^;]*\);/, '-- lock removed for the control arm')

const GUARD = fs.readFileSync('supabase/migrations/20260930170000_sa_payroll_dmc_column_guard.sql', 'utf8')
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const SA = 1, OTHER_SA = 3, ACTOR = 7
const EMP = 101, OTHER_EMP = 102
const P_A = 901, P_B = 902, P_C = 903   // A and B are twins (same window); C is the next window
const D_A = 501, D_B = 502, D_C = 503, D_OTHER = 504

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API
-- role (and PUBLIC, Postgres's own default). Without this the REVOKE in the
-- migration would be redundant here and deleting it would pass every arm.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
INSERT INTO auth.users VALUES ('${id(SA)}'), ('${id(OTHER_SA)}'), ('${id(ACTOR)}');
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, start_date date NOT NULL, end_date date NOT NULL, period_code text);
INSERT INTO public.payroll_periods VALUES
  ('${id(P_A)}', '2026-05-01', '2026-05-15', '0926'),
  ('${id(P_B)}', '2026-05-01', '2026-05-15', '0926'),
  ('${id(P_C)}', '2026-05-16', '2026-05-31', '1026');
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
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_dmcs TO authenticated;
GRANT ALL ON public.sa_payroll_dmcs TO service_role;
GRANT SELECT ON public.payroll_periods TO authenticated, service_role;
${GUARD}
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES
  ('${id(D_A)}', '${id(EMP)}', '${id(P_A)}'),
  ('${id(D_B)}', '${id(EMP)}', '${id(P_B)}'),
  ('${id(D_C)}', '${id(EMP)}', '${id(P_C)}'),
  ('${id(D_OTHER)}', '${id(OTHER_EMP)}', '${id(P_A)}');
CREATE TABLE public.race_results (session text, outcome text);
GRANT INSERT ON public.race_results TO service_role;
`

const asService = `SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const asAuth = (n) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`
const reset = 'RESET ROLE;'
const submit = (dmc) => `public.submit_sa_payroll_dmc('${id(dmc)}', '${id(ACTOR)}', 10.50, 20.00, 1.25, 'fp-${dmc}', 1)`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const outcome = (dmc, want) => `${asService} DO $t$ DECLARE r text; BEGIN SELECT ${submit(dmc)} INTO r; IF r IS DISTINCT FROM '${want}' THEN RAISE EXCEPTION 'expected ${want}, got %', r; END IF; END $t$; ${reset}`
const row = (dmc) => `(SELECT d FROM public.sa_payroll_dmcs d WHERE id = '${id(dmc)}')`

// s1 holds the advisory lock (inside the RPC's transaction) until s2 is seen
// BLOCKED on it; only then commits. If s2 never blocks, the race did not happen.
const WAIT_FOR_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
const race = {
  s1: `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${submit(D_A)}; ${WAIT_FOR_S2} COMMIT;`,
  // s2 first waits (as superuser) until s1 actually HOLDS the per-SA advisory
  // lock, so a slow s1 connect can never let s2 win the lock and fake a failure.
  s2: `DO $g$ DECLARE i int; BEGIN
    FOR i IN 1..100 LOOP
      PERFORM pg_stat_clear_snapshot();
      IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
      PERFORM pg_sleep(0.1);
    END LOOP;
    RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
  END $g$;
  ${asService} INSERT INTO public.race_results SELECT 's2', ${submit(D_B)};`,
}
const raceNoLock = { s1: race.s1, s2: `${asService} INSERT INTO public.race_results SELECT 's2', ${submit(D_B)};` }
const raceCheck = `
${assert(`(SELECT count(*) FROM public.sa_payroll_dmcs WHERE sa_id = '${id(EMP)}' AND payroll_period_id IN ('${id(P_A)}','${id(P_B)}') AND submitted_at IS NOT NULL) = 1`, 'race: exactly one twin may be submitted')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'twin_submitted'`, 'race: s2 must be refused as twin_submitted')}`

export default {
  fixture,
  payloadFrom: { file: MIG, from: '-- BEGIN PR1', to: '-- END PR1' },
  arms: [
    {
      name: 'service role submits: status, totals, fingerprint, version, submitted_by stamped; approved_fingerprint cleared',
      inject: `UPDATE public.sa_payroll_dmcs SET approved_fingerprint = 'stale' WHERE id = '${id(D_A)}';`,
      check: `${outcome(D_A, 'submitted')}
        ${assert(`${row(D_A)}.submitted_at IS NOT NULL AND ${row(D_A)}.review_status = 'pending'`, 'not submitted')}
        ${assert(`${row(D_A)}.source_fingerprint = 'fp-${D_A}' AND ${row(D_A)}.fingerprint_version = 1`, 'fingerprint not stored')}
        ${assert(`${row(D_A)}.submitted_by = '${id(ACTOR)}'`, 'submitted_by not stored')}
        ${assert(`${row(D_A)}.total_mcdo_hours = 10.50 AND ${row(D_A)}.total_operation_hours = 20.00 AND ${row(D_A)}.total_admin_hours = 1.25`, 'totals not stored')}
        ${assert(`${row(D_A)}.approved_fingerprint IS NULL`, 'approved_fingerprint not cleared')}`,
      expect: 'pass',
    },
    { name: 'second submit of the same DMC → already_submitted', check: `${outcome(D_A, 'submitted')} ${outcome(D_A, 'already_submitted')}`, expect: 'pass' },
    {
      name: 'twin window: A submitted → B refused (twin_submitted), B untouched',
      check: `${outcome(D_A, 'submitted')} ${outcome(D_B, 'twin_submitted')}
        ${assert(`${row(D_B)}.submitted_at IS NULL AND ${row(D_B)}.source_fingerprint IS NULL`, 'twin B was written')}`,
      expect: 'pass',
    },
    {
      name: 'twin window: A decided (approved, even with submitted_at cleared) → B refused',
      inject: `UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${id(D_A)}';`,
      check: outcome(D_B, 'twin_submitted'),
      expect: 'pass',
    },
    { name: 'next window is not a twin', check: `${outcome(D_A, 'submitted')} ${outcome(D_C, 'submitted')}`, expect: 'pass' },
    { name: 'another SA in the same window is not a twin', check: `${outcome(D_A, 'submitted')} ${outcome(D_OTHER, 'submitted')}`, expect: 'pass' },
    { name: 'unknown DMC → not_found', check: `${asService} DO $t$ BEGIN IF public.submit_sa_payroll_dmc('${id(999)}', '${id(ACTOR)}', 0, 0, 0, 'x', 1) <> 'not_found' THEN RAISE EXCEPTION 'expected not_found'; END IF; END $t$;`, expect: 'pass' },
    { name: 'null fingerprint is refused loudly', check: `${asService} SELECT public.submit_sa_payroll_dmc('${id(D_A)}', '${id(ACTOR)}', 0, 0, 0, NULL, 1);`, expectError: 'actor and fingerprint are required' },
    { name: 'authenticated cannot EXECUTE the RPC', check: `${asAuth(SA)} SELECT ${submit(D_A)};`, expectError: 'permission denied for function submit_sa_payroll_dmc' },
    { name: 'anon cannot EXECUTE the RPC', check: `SET ROLE anon; SELECT ${submit(D_A)};`, expectError: 'permission denied for function submit_sa_payroll_dmc' },
    {
      name: 'grants: service_role yes, authenticated/anon/PUBLIC no',
      check: `${assert(`has_function_privilege('service_role', 'public.submit_sa_payroll_dmc(uuid,uuid,numeric,numeric,numeric,text,integer)', 'EXECUTE')`, 'service_role lacks EXECUTE')}
        ${assert(`NOT has_function_privilege('authenticated', 'public.submit_sa_payroll_dmc(uuid,uuid,numeric,numeric,numeric,text,integer)', 'EXECUTE')`, 'authenticated has EXECUTE')}
        ${assert(`NOT has_function_privilege('anon', 'public.submit_sa_payroll_dmc(uuid,uuid,numeric,numeric,numeric,text,integer)', 'EXECUTE')`, 'anon has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.submit_sa_payroll_dmc(uuid,uuid,numeric,numeric,numeric,text,integer)'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}`,
      expect: 'pass',
    },
    { name: 'guard: a session may still INSERT a blank draft', check: `${asAuth(SA)} INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id) VALUES ('${id(EMP)}', '${id(P_C)}') ON CONFLICT DO NOTHING; ${reset} INSERT INTO public.payroll_periods VALUES ('${id(904)}', '2026-06-01', '2026-06-15', '1126'); ${asAuth(SA)} INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id) VALUES ('${id(EMP)}', '${id(904)}');`, expect: 'pass' },
    ...['source_fingerprint', 'approved_fingerprint'].map((col) => ({
      name: `guard: a session INSERT pre-setting ${col} is refused`,
      check: `${reset} INSERT INTO public.payroll_periods VALUES ('${id(905)}', '2026-06-16', '2026-06-30', '1226'); ${asAuth(SA)} INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id, ${col}) VALUES ('${id(EMP)}', '${id(905)}', 'x');`,
      expectError: 'Only a blank payroll DMC',
    })),
    {
      name: 'guard: a session INSERT pre-setting fingerprint_version is refused',
      check: `${reset} INSERT INTO public.payroll_periods VALUES ('${id(906)}', '2026-07-01', '2026-07-15', '1326'); ${asAuth(SA)} INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id, fingerprint_version) VALUES ('${id(EMP)}', '${id(906)}', 1);`,
      expectError: 'Only a blank payroll DMC',
    },
    {
      name: 'guard: a session INSERT pre-setting submitted_by is refused',
      check: `${reset} INSERT INTO public.payroll_periods VALUES ('${id(907)}', '2026-07-16', '2026-07-31', '1426'); ${asAuth(SA)} INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id, submitted_by) VALUES ('${id(EMP)}', '${id(907)}', '${id(SA)}');`,
      expectError: 'Only a blank payroll DMC',
    },
    { name: 'guard: a session UPDATE of a new column is refused', check: `${asAuth(SA)} UPDATE public.sa_payroll_dmcs SET approved_fingerprint = 'x' WHERE id = '${id(D_A)}';`, expectError: 'can only be changed through the app' },
    { name: 'RACE: two concurrent twin submits → exactly one succeeds', race, check: raceCheck, expect: 'pass' },
    {
      name: 'RACE CONTROL: without the advisory lock the race is real (s2 never blocks)',
      payload: noLock,
      race: raceNoLock,
      check: raceCheck,
      expectError: 'race did not happen',
      alsoExpect: 'race: ',   // consequence: s1 died, so the check's postconditions (exactly one twin, s2 refused) fail
    },
  ],
}
