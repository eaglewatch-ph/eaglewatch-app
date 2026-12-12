// scripts/sql-arms/20261005150000-sa-payroll-dmc-window-unique.mjs
// SA payroll PR 1 follow-up A — sa_payroll_dmc_window_guard() trigger (one DMC per
// SA per pay WINDOW across twin payroll_periods rows) + the null/negative-hours
// check on submit_sa_payroll_dmc.
//
// Proves: (1) two sessions racing twin-period inserts for one SA → exactly one row,
// the loser gets 23505 (and the control without the advisory lock shows the race is
// real); (1b) the trigger's lock key IS the submit RPC's key (an insert blocks behind
// an in-flight submit; a mutated key does not); (2) the SAME period twice falls
// through to the existing UNIQUE constraint, and ON CONFLICT DO NOTHING stays
// idempotent; (3) an UPDATE moving a DMC onto its twin is refused, harmless UPDATEs
// are not; (4) different SAs in one window both succeed and the lock is per-SA;
// (5) the trigger fn is SECURITY DEFINER (sees rows RLS hides from the session),
// pinned search_path, and not executable by anon / authenticated / PUBLIC; (6) the
// RPC rejects null / negative hours with 22023 BEFORE the DMC read and BEFORE the lock.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261005150000_sa_payroll_dmc_window_unique.sql'
const PR1 = 'supabase/migrations/20261003100000_sa_payroll_submit_fingerprint.sql'

const slice = (file, from, to) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a === -1 || b === -1) throw new Error(`anchors not found in ${file}: ${from} .. ${to}`)
  return lines.slice(a, b + 1).join('\n')
}
const payload = slice(MIG, '-- BEGIN TWIN-GUARD', '-- END TWIN-GUARD')
const PR1_PAYLOAD = slice(PR1, '-- BEGIN PR1', '-- END PR1')
const GUARD = fs.readFileSync('supabase/migrations/20260930170000_sa_payroll_dmc_column_guard.sql', 'utf8')

// Mutations for the controls. Each throws if its target text is absent, so a
// control can never silently become a no-op after the migration is reworded.
const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, to)
}
const noTriggerLock = mutate(payload, /PERFORM pg_advisory_xact_lock\(hashtext\('sa_payroll_sa:' \|\| NEW\.sa_id::text\)\);/, '-- trigger lock removed for the control arm', 'trigger lock')
const wrongKey = mutate(payload, /hashtext\('sa_payroll_sa:' \|\| NEW\.sa_id::text\)/, "hashtext('sa_payroll_other:' || NEW.sa_id::text)", 'trigger lock key')
const globalKey = mutate(payload, /hashtext\('sa_payroll_sa:' \|\| NEW\.sa_id::text\)/, "hashtext('sa_payroll_sa:')", 'trigger lock key')
const invokerTrigger = mutate(payload, /(CREATE OR REPLACE FUNCTION public\.sa_payroll_dmc_window_guard\(\)[\s\S]*?)SECURITY DEFINER/, '$1SECURITY INVOKER', 'trigger SECURITY DEFINER')
const noHoursCheck = mutate(payload, /IF p_mcdo_hours IS NULL[\s\S]*?END IF;\s*/, '', 'hours check')

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const SA = 1, OTHER_SA = 3, ACTOR = 7
const EMP = 101, OTHER_EMP = 102, RACER = 103, RACER2 = 104
const P_A = 901, P_B = 902, P_C = 903, P_E = 910   // A and B are twins; C is the next window; E a lone window
const D_A = 501, D_C = 503, D_OTHER = 504

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
-- Mimic Supabase: functions created in public are born executable by every API
-- role (and PUBLIC). Without this, deleting the migration's REVOKE would pass every arm.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
INSERT INTO auth.users VALUES ('${id(SA)}'), ('${id(OTHER_SA)}'), ('${id(ACTOR)}');
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, start_date date NOT NULL, end_date date NOT NULL, period_code text);
INSERT INTO public.payroll_periods VALUES
  ('${id(P_A)}', '2026-05-01', '2026-05-15', '0926'),
  ('${id(P_B)}', '2026-05-01', '2026-05-15', '0926'),
  ('${id(P_C)}', '2026-05-16', '2026-05-31', '1026'),
  ('${id(P_E)}', '2026-08-01', '2026-08-15', '0826');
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
${PR1_PAYLOAD}
-- RLS as on prod in spirit: a session can INSERT but can read NO row, so a
-- trigger that ran as the session could never see a twin.
ALTER TABLE public.sa_payroll_dmcs ENABLE ROW LEVEL SECURITY;
CREATE POLICY fx_insert ON public.sa_payroll_dmcs FOR INSERT TO authenticated WITH CHECK (true);
CREATE POLICY fx_update ON public.sa_payroll_dmcs FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
INSERT INTO public.sa_payroll_dmcs (id, sa_id, payroll_period_id) VALUES
  ('${id(D_A)}', '${id(EMP)}', '${id(P_A)}'),
  ('${id(D_C)}', '${id(EMP)}', '${id(P_C)}'),
  ('${id(D_OTHER)}', '${id(OTHER_EMP)}', '${id(P_C)}');
CREATE TABLE public.race_results (session text, outcome text);
GRANT INSERT ON public.race_results TO service_role;
`

const asService = `SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const asAuth = (n) => `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`
const reset = 'RESET ROLE;'
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const ins = (sa, period) => `INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id) VALUES ('${id(sa)}', '${id(period)}')`
const count = (sa, ...periods) => `(SELECT count(*) FROM public.sa_payroll_dmcs WHERE sa_id = '${id(sa)}'${periods.length ? ` AND payroll_period_id IN (${periods.map((p) => `'${id(p)}'`).join(',')})` : ''})`
const submit = (dmc, h = '10.50, 20.00, 1.25') => `public.submit_sa_payroll_dmc('${id(dmc)}', '${id(ACTOR)}', ${h}, 'fp-${dmc}', 1)`
// Runs a statement that MUST be refused with the given SQLSTATE; raises if it is not.
const mustRefuse = (stmt, state, msgPart) => `DO $t$ BEGIN ${stmt}; RAISE EXCEPTION 'NOT refused: expected ${state}';
  EXCEPTION WHEN SQLSTATE '${state}' THEN
    IF position('${msgPart}' IN SQLERRM) = 0 THEN RAISE EXCEPTION 'refused with the wrong message: %', SQLERRM; END IF;
  END $t$;`
// Records the SQLSTATE (or 'ok') of a statement into race_results.
const recorded = (who, stmt) => `DO $x$ BEGIN ${stmt}; INSERT INTO public.race_results VALUES ('${who}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${who}', SQLSTATE); END $x$;`

// s1 holds its transaction (and so the per-SA advisory lock) until s2 is seen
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
// s2 first waits (as superuser) until s1 actually HOLDS an advisory lock, so a slow
// s1 connect can never let s2 win the lock and fake a failure.
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
// Bounded wait for s2's row in race_results — used where s2 must NOT block on s1.
const WAIT_FOR_S2_RESULT = (msg) => `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..50 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION '${msg}';
END $w$;`

// (1) twin-period inserts, one SA, both sessions open → one row.
const twinRace = {
  s1: `BEGIN; ${asService} ${ins(RACER, P_A)}; INSERT INTO public.race_results VALUES ('s1', 'ok'); ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE} ${asService} ${recorded('s2', ins(RACER, P_B))}`,
}
const twinRaceCheck = `
${assert(`${count(RACER)} = 1`, 'race: exactly one twin row may exist for the SA')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = '23505'`, 'race: the loser must get 23505')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'ok'`, 'race: the winner must commit')}`
// Control timing race with NO gates: s2 inserts while s1's txn is open and uncommitted.
const timedRace = {
  s1: `BEGIN; ${asService} ${ins(RACER, P_A)}; SELECT pg_sleep(2); COMMIT;`,
  s2: `SELECT pg_sleep(0.5); ${asService} ${recorded('s2', ins(RACER, P_B))}`,
}
const timedRaceCheck = assert(`${count(RACER)} = 1`, 'race: exactly one twin row may exist for the SA')

// (1b) the lock key is the submit RPC's key: an insert blocks behind an in-flight submit.
const keyRace = {
  s1: `BEGIN; ${asService} DO $s$ DECLARE r text; BEGIN SELECT ${submit(D_A)} INTO r; IF r <> 'submitted' THEN RAISE EXCEPTION 'submit gave %', r; END IF; END $s$; ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE} ${asService} ${recorded('s2', ins(EMP, P_B))}`,
}

// (4) per-SA: while s1 holds EMP's lock, an insert for ANOTHER SA must not wait.
const perSaRace = {
  s1: `BEGIN; ${asService} ${ins(EMP, P_E)}; ${WAIT_FOR_S2_RESULT('per-SA lock: s2 (another SA) blocked behind s1')} COMMIT;`,
  s2: `${S2_GATE} ${asService} ${recorded('s2', ins(OTHER_EMP, P_E))}`,
}
const perSaCheck = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'ok'`, 'per-SA: the other SA insert must succeed')}
${assert(`${count(EMP, P_E)} = 1 AND ${count(OTHER_EMP, P_E)} = 1`, 'per-SA: both SAs must hold a row in the window')}`

// (6) the bad-hours call must fail while ANOTHER session holds the per-SA lock
// (a check placed after the lock would block instead).
const hoursRace = {
  s1: `BEGIN; ${asService} SELECT pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || '${id(EMP)}')); ${WAIT_FOR_S2_RESULT('no lock before the check: the bad-hours call blocked behind the per-SA lock')} COMMIT;`,
  s2: `${S2_GATE} ${asService} ${recorded('s2', `PERFORM ${submit(D_A, '10, 20, -1')}`)}`,
}

const FN = 'public.submit_sa_payroll_dmc(uuid,uuid,numeric,numeric,numeric,text,integer)'
const TRG_FN = 'public.sa_payroll_dmc_window_guard()'
const hoursCase = (label, h) => ({
  name: `RPC: ${label} → 22023, nothing written`,
  check: `${asService} ${mustRefuse(`PERFORM ${submit(D_A, h)}`, '22023', 'hours')}
    ${assert(`(SELECT submitted_at FROM public.sa_payroll_dmcs WHERE id = '${id(D_A)}') IS NULL`, 'a refused submit wrote the row')}`,
  expect: 'pass',
})

export default {
  fixture,
  payload,
  arms: [
    // ---- (1) the race ----
    { name: 'RACE: two sessions insert twin-period drafts for one SA → exactly one row, the loser gets 23505', race: twinRace, check: twinRaceCheck, expect: 'pass' },
    { name: 'RACE CONTROL: without the trigger lock the second session never waits (race did not happen)', payload: noTriggerLock, race: twinRace, check: twinRaceCheck, expectError: 'race did not happen', alsoExpect: ['race setup: s1 never took the advisory lock', 'race: ' /* the check's assertions */] /* consequences: s1 died, so s2's gate never saw its lock and the check's postconditions fail */ },
    { name: 'RACE CONTROL: without the trigger lock an overlapping twin insert really creates two rows', payload: noTriggerLock, race: timedRace, check: timedRaceCheck, expectError: 'exactly one twin row' },
    { name: 'RACE (timed, no gates) WITH the lock: still exactly one row', race: timedRace, check: timedRaceCheck, expect: 'pass' },
    { name: 'KEY: an insert blocks behind an in-flight submit_sa_payroll_dmc (same lock key), then is refused as a twin', race: keyRace, check: assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = '23505'`, 'key: twin insert after the submit must be refused'), expect: 'pass' },
    { name: 'KEY CONTROL: a different lock key never waits behind the submit', payload: wrongKey, race: keyRace, check: '', expectError: 'race did not happen' },

    // ---- (2) same period → the existing constraint, not the trigger ----
    { name: 'same period twice → the existing UNIQUE constraint fires (not the twin guard)', check: `${asService} ${ins(EMP, P_A)};`, expectError: 'duplicate key value violates unique constraint' },
    { name: 'same period twice is NOT reported as a twin', check: `${asService} ${mustRefuse(ins(EMP, P_A), '23505', 'sa_payroll_dmcs_sa_id_payroll_period_id_key')}`, expect: 'pass' },
    { name: 'same period + ON CONFLICT DO NOTHING stays idempotent', check: `${asService} ${ins(EMP, P_A)} ON CONFLICT DO NOTHING; ${ins(EMP, P_A)} ON CONFLICT (sa_id, payroll_period_id) DO NOTHING; ${assert(`${count(EMP, P_A)} = 1`, 'duplicate row created')}`, expect: 'pass' },
    { name: 'twin period of an existing DMC → refused 23505, message names the window', check: `${asService} ${mustRefuse(ins(EMP, P_B), '23505', '2026-05-01')} ${assert(`${count(EMP, P_B)} = 0`, 'twin row was written')}`, expect: 'pass' },
    { name: 'twin period → ON CONFLICT DO NOTHING does NOT swallow the refusal (different period, no conflict target hit)', check: `${asService} ${mustRefuse(`${ins(EMP, P_B)} ON CONFLICT DO NOTHING`, '23505', '2026-05-01')}`, expect: 'pass' },
    { name: 'twin of a SUBMITTED DMC is refused too', inject: `${asService} DO $s$ BEGIN PERFORM ${submit(D_A)}; END $s$; ${reset}`, check: `${asService} ${mustRefuse(ins(EMP, P_B), '23505', '2026-05-01')}`, expect: 'pass' },
    { name: 'a different window is not a twin', check: `${asService} ${ins(EMP, P_E)}; ${assert(`${count(EMP)} = 3`, 'window E row missing')}`, expect: 'pass' },
    { name: 'the session path (authenticated, RLS hides every row) still refuses a twin — DEFINER sees the rows', check: `${asAuth(SA)} ${mustRefuse(ins(EMP, P_B), '23505', '2026-05-01')} ${reset} ${assert(`${count(EMP, P_B)} = 0`, 'twin row was written')}`, expect: 'pass' },
    { name: 'DEFINER CONTROL: as SECURITY INVOKER the session cannot see the twin and the insert slips through', payload: invokerTrigger, check: `${asAuth(SA)} ${mustRefuse(ins(EMP, P_B), '23505', '2026-05-01')}`, expectError: 'NOT refused' },
    { name: 'the session path still admits a blank draft in a fresh window (trigger needs no EXECUTE grant to fire)', check: `${asAuth(SA)} ${ins(OTHER_SA, P_E)}; ${reset} ${assert(`${count(OTHER_SA, P_E)} = 1`, 'blank draft not written')}`, expect: 'pass' },

    // ---- (3) UPDATE ----
    { name: 'UPDATE moving a DMC onto its twin period → refused', check: `${asService} ${ins(EMP, P_E)}; ${mustRefuse(`UPDATE public.sa_payroll_dmcs SET payroll_period_id = '${id(P_B)}' WHERE sa_id = '${id(EMP)}' AND payroll_period_id = '${id(P_E)}'`, '23505', '2026-05-01')}`, expect: 'pass' },
    { name: 'UPDATE moving a DMC onto a free, non-twin window passes', check: `${asService} UPDATE public.sa_payroll_dmcs SET payroll_period_id = '${id(P_E)}' WHERE id = '${id(D_C)}'; ${assert(`(SELECT payroll_period_id FROM public.sa_payroll_dmcs WHERE id = '${id(D_C)}') = '${id(P_E)}'`, 'move did not land')}`, expect: 'pass' },
    { name: 'UPDATE moving a DMC to a different SA that already has the window → refused', check: `${asService} ${ins(OTHER_EMP, P_B)}; ${mustRefuse(`UPDATE public.sa_payroll_dmcs SET sa_id = '${id(EMP)}' WHERE sa_id = '${id(OTHER_EMP)}' AND payroll_period_id = '${id(P_B)}'`, '23505', '2026-05-01')}`, expect: 'pass' },
    { name: 'UPDATE of an unrelated column (and a no-op assignment of the keys) is untouched', check: `${asService} UPDATE public.sa_payroll_dmcs SET reviewer_notes = 'x' WHERE id = '${id(D_A)}'; UPDATE public.sa_payroll_dmcs SET sa_id = sa_id, payroll_period_id = payroll_period_id WHERE id = '${id(D_A)}';`, expect: 'pass' },
    { name: 'an EXISTING twin pair (pre-trigger rows) can still have its other columns updated', setup: `${ins(EMP, P_B)};`, check: `${asService} UPDATE public.sa_payroll_dmcs SET reviewer_notes = 'ok' WHERE sa_id = '${id(EMP)}' AND payroll_period_id IN ('${id(P_A)}','${id(P_B)}'); UPDATE public.sa_payroll_dmcs SET payroll_period_id = payroll_period_id WHERE sa_id = '${id(EMP)}';`, expect: 'pass' },

    // ---- (4) per-SA ----
    { name: 'different SAs, same window → both succeed', check: `${asService} ${ins(OTHER_EMP, P_A)}; ${assert(`${count(EMP, P_A)} = 1 AND ${count(OTHER_EMP, P_A)} = 1`, 'both SAs must hold the window')}`, expect: 'pass' },
    { name: 'RACE: a held lock for one SA does not block another SA', race: perSaRace, check: perSaCheck, expect: 'pass' },
    { name: 'RACE CONTROL: a global lock key WOULD block the other SA', payload: globalKey, race: perSaRace, check: perSaCheck, expectError: 'blocked behind s1', alsoExpect: 'per-SA: both SAs must hold a row in the window' /* consequence: s2 was blocked, so its row never landed */ },

    // ---- (5) shape + grants ----
    {
      name: 'trigger: enabled, BEFORE ROW INSERT OR UPDATE OF (sa_id, payroll_period_id)',
      check: `${assert(`(SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.sa_payroll_dmcs'::regclass AND tgfoid = '${TRG_FN}'::regprocedure AND tgenabled = 'O' AND tgtype = 23 AND cardinality(tgattr::int2[]) = 2) = 1`, 'trigger missing or mis-shaped')}`,
      expect: 'pass',
    },
    {
      name: 'trigger fn: SECURITY DEFINER with a pinned empty search_path',
      check: `${assert(`(SELECT p.prosecdef FROM pg_proc p WHERE p.oid = '${TRG_FN}'::regprocedure)`, 'not SECURITY DEFINER')}
        ${assert(`(SELECT p.proconfig FROM pg_proc p WHERE p.oid = '${TRG_FN}'::regprocedure) @> ARRAY['search_path=""']`, 'search_path not pinned to empty')}`,
      expect: 'pass',
    },
    {
      name: 'trigger fn: not executable by anon / authenticated / PUBLIC',
      check: `${assert(`NOT has_function_privilege('anon', '${TRG_FN}', 'EXECUTE')`, 'anon has EXECUTE')}
        ${assert(`NOT has_function_privilege('authenticated', '${TRG_FN}', 'EXECUTE')`, 'authenticated has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${TRG_FN}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}`,
      expect: 'pass',
    },
    { name: 'trigger fn: authenticated cannot call it directly', check: `${asAuth(SA)} SELECT ${TRG_FN};`, expectError: 'permission denied for function sa_payroll_dmc_window_guard' },

    // ---- (6) the RPC ----
    { name: 'RPC: valid hours (including zero) still submit', check: `${asService} DO $t$ BEGIN IF ${submit(D_A, '0, 0, 0')} <> 'submitted' THEN RAISE EXCEPTION 'expected submitted'; END IF; END $t$;`, expect: 'pass' },
    hoursCase('NULL mcdo hours', 'NULL, 20, 1'),
    hoursCase('NULL operation hours', '10, NULL, 1'),
    hoursCase('NULL admin hours', '10, 20, NULL'),
    hoursCase('negative mcdo hours', '-0.25, 20, 1'),
    hoursCase('negative operation hours', '10, -1, 1'),
    hoursCase('negative admin hours', '10, 20, -1'),
    {
      name: 'RPC: NaN hours (any of the three) → 22023, nothing written (NaN < 0 is false, so it needs its own test)',
      check: `${asService} ${mustRefuse(`PERFORM ${submit(D_A, "'NaN'::numeric, 20, 1")}`, '22023', 'hours')}
        ${mustRefuse(`PERFORM ${submit(D_A, "10, 'NaN'::numeric, 1")}`, '22023', 'hours')}
        ${mustRefuse(`PERFORM ${submit(D_A, "10, 20, 'NaN'::numeric")}`, '22023', 'hours')}
        ${assert(`(SELECT submitted_at FROM public.sa_payroll_dmcs WHERE id = '${id(D_A)}') IS NULL`, 'a refused submit wrote the row')}`,
      expect: 'pass',
    },
    { name: 'RPC: the hours check fires before the DMC read (unknown id + bad hours → 22023, not not_found)', check: `${asService} ${mustRefuse(`PERFORM public.submit_sa_payroll_dmc('${id(999)}', '${id(ACTOR)}', NULL, 0, 0, 'x', 1)`, '22023', 'hours')}`, expect: 'pass' },
    { name: 'RPC: unknown id with valid hours is still not_found', check: `${asService} DO $t$ BEGIN IF public.submit_sa_payroll_dmc('${id(999)}', '${id(ACTOR)}', 0, 0, 0, 'x', 1) <> 'not_found' THEN RAISE EXCEPTION 'expected not_found'; END IF; END $t$;`, expect: 'pass' },
    { name: 'RPC: the original null-fingerprint refusal is unchanged', check: `${asService} SELECT public.submit_sa_payroll_dmc('${id(D_A)}', '${id(ACTOR)}', 0, 0, 0, NULL, 1);`, expectError: 'actor and fingerprint are required' },
    { name: 'RPC: a second submit → already_submitted; a twin-submitted window → twin_submitted (PR 1 behaviour intact)', setup: `${ins(EMP, P_B)};`, check: `${asService} DO $t$ BEGIN
        IF ${submit(D_A)} <> 'submitted' THEN RAISE EXCEPTION 'expected submitted'; END IF;
        IF ${submit(D_A)} <> 'already_submitted' THEN RAISE EXCEPTION 'expected already_submitted'; END IF;
        IF public.submit_sa_payroll_dmc((SELECT id FROM public.sa_payroll_dmcs WHERE sa_id = '${id(EMP)}' AND payroll_period_id = '${id(P_B)}'), '${id(ACTOR)}', 1, 1, 1, 'fp', 1) <> 'twin_submitted' THEN RAISE EXCEPTION 'expected twin_submitted'; END IF;
      END $t$;`, expect: 'pass' },
    { name: 'RPC: stays SECURITY INVOKER with search_path = public, pg_temp', check: `${assert(`NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure)`, 'RPC became SECURITY DEFINER')}
        ${assert(`(SELECT p.proconfig FROM pg_proc p WHERE p.oid = '${FN}'::regprocedure) = ARRAY['search_path=public, pg_temp']`, 'RPC proconfig changed (CREATE OR REPLACE replaces it wholesale)')}`, expect: 'pass' },
    {
      name: 'RPC grants: service_role yes, authenticated / anon / PUBLIC no (unchanged)',
      check: `${assert(`has_function_privilege('service_role', '${FN}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
        ${assert(`NOT has_function_privilege('authenticated', '${FN}', 'EXECUTE')`, 'authenticated has EXECUTE')}
        ${assert(`NOT has_function_privilege('anon', '${FN}', 'EXECUTE')`, 'anon has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${FN}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}`,
      expect: 'pass',
    },
    { name: 'RPC: authenticated cannot EXECUTE it', check: `${asAuth(SA)} SELECT ${submit(D_A)};`, expectError: 'permission denied for function submit_sa_payroll_dmc' },
    { name: 'RACE: a bad-hours call fails immediately even while another session holds the per-SA lock (check is BEFORE the lock)', race: hoursRace, check: assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = '22023'`, 'hours: the call must be refused with 22023'), expect: 'pass' },
    { name: 'RACE CONTROL: with the hours check removed the same call blocks behind the lock', payload: noHoursCheck, race: hoursRace, check: '', expectError: 'blocked behind the per-SA lock' },
  ],
}
