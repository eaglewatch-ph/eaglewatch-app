// scripts/sql-arms/20261104120000-sp-inspection-visit-dates-lock.mjs
// SP inspection visit dates (PR #1638, review item R1-B1) — sp_inspection_visit_dates_guard's dated-INSERT branch looks up the SA's
// DMC for the period holding visit_date ("approved, or pending AND submitted" = locked). Without the per-SA advisory lock that
// submit_sa_payroll_dmc takes, a Submit that has set submitted_at but not committed is invisible to that lookup, so the dated insert
// and the Submit both commit and a visit lands in a period that is already submitted (the ledger no longer matches the fingerprint).
// The world is migration A + B (4a: submit_sa_payroll_dmc, payroll_periods, sa_payroll_dmcs, race_results) plus a stub of the two SP
// tables and is_admin_tier(); the payload is the migration itself (BEGIN SP VISIT DATES .. END $sp$).
// Proves: (1) THE RACE, both tables: s1 = Submit holds its transaction, s2 = the SA's dated insert BLOCKS on the advisory lock and is
// then refused ("already submitted"); nothing is written. CONTROLS: the lock line removed -> s2 never blocks ("race did not happen");
// and the same with s1 committing only after s2 finished -> the visit IS written into the submitted period (the bug, observed, red);
// (2) the reverse order (the insert holds, Submit waits and completes; no deadlock); (3) the guard never queues on a foreign SA's key
// (+ control) nor for a legacy insert (+ control); (4) R2-F1: no DMC lookup at all for a foreign sa_id (+ control: "already submitted" leaks); (5) the ordinary insert
// into an open period still passes.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, FN_HEAD, id, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261104120000_sp_inspection_visit_dates.sql'
const payload = slice(MIG, '-- BEGIN SP VISIT DATES', 'END $sp$;')
const FN = 'sp_inspection_visit_dates_guard'
const TBL = 'public.sa_inspections_sp'
const TBL_PS = 'public.sa_inspections_planet_sports_sp'
const REFUSED = 'already submitted or approved'

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
// lib/kit.mjs's inFn closes a function at "$;"; this one is dollar-quoted $fn$, so the same one-function-only replacement is done here.
const inFn = (from, to, label) => {
  const i = payload.indexOf(FN_HEAD(FN))
  const close = i < 0 ? -1 : payload.indexOf('\n$fn$;', i)
  if (close < 0) throw new Error(`control ${label}: function ${FN} or its closing "$fn$;" not found`)
  const body = payload.slice(i, close)
  const j = typeof from === 'string' ? body.indexOf(from) : body.search(from)
  if (j < 0) throw new Error(`control ${label}: text not found in ${FN}`)
  const next = typeof from === 'string' ? body.replace(from, () => to) : body.replace(from, to)
  return payload.slice(0, i) + next + payload.slice(close)
}
const noLock = inFn(LOCK_RE, "-- lock removed for the control arm: pg_advisory_xact_lock(hashtext('sa_payroll_sa:'", 'noLock')
if (noLock === payload) throw new Error('race control: noLock did not change the payload')
const noOwnerOnly = inFn('IF NOT v_owner THEN', 'IF false THEN', 'noOwnerOnly')
const noDatedOnly = inFn('IF NEW.visit_date IS NULL THEN', 'IF false THEN', 'noDatedOnly')

const { dmc, waitForS2, s2Gate, raceS1, raceS2, outcome, submitCall, CONTROL } = kit
const E = kit.E
const X = { SA: 31, ADMIN: 33 }              // auth users: the SA of this file; the admin-tier stub's user (no arm leans on it: admins pass untouched)
const EX = { SA: 121, FOREIGN: 122 }                        // employees
const DMC = 515                               // a DMC of EX.SA for the period around today
const DMC_F = 516                             // a DMC of EX.FOREIGN (made SUBMITTED by the R2-F1 arms) for the same period
const PER = 931                               // payroll period [today-3, today+10] PHT
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const fixture = `${kit.fixture}
${kit.payload}
INSERT INTO auth.users VALUES ('${id(X.SA)}'), ('${id(X.ADMIN)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(X.SA)}',    ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(X.ADMIN)}', ARRAY['admin'], 'active');
INSERT INTO public.employees VALUES ('${id(EX.SA)}', '${id(X.SA)}', ARRAY[]::uuid[]);
INSERT INTO public.employees VALUES ('${id(EX.FOREIGN)}', NULL, ARRAY[]::uuid[]);   -- another SA's record (not the caller's)
-- A period holding today (so the 7-day window and the lock lookup both apply) and a draft DMC for it.
INSERT INTO public.payroll_periods VALUES ('${id(PER)}', ${TODAY} - 3, ${TODAY} + 10, 'ZZ99');
-- Stubs of the two SP tables (only the columns the guard and the migration's DO block touch) and of the admin-tier helper.
CREATE TABLE ${TBL}    (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), submitted_by uuid, sa_id uuid, start_time time, end_time time);
CREATE TABLE ${TBL_PS} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), submitted_by uuid, sa_id uuid, start_time time, end_time time);
GRANT SELECT, INSERT ON ${TBL}, ${TBL_PS} TO authenticated;
GRANT ALL ON ${TBL}, ${TBL_PS} TO service_role;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE
  AS $f$ SELECT coalesce(current_setting('request.jwt.claims', true), '') <> '' AND (current_setting('request.jwt.claims', true)::json ->> 'sub') = '${id(X.ADMIN)}' $f$;
GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO authenticated, service_role;
GRANT SELECT ON public.arm_kv, public.race_results TO authenticated;
`

// ---- SQL helpers ---------------------------------------------------------------------------------
const insVisit = (tbl = TBL, who = X.SA, sa = EX.SA, dated = true) =>
  `INSERT INTO ${tbl} (submitted_by, sa_id${dated ? ', visit_date, end_date' : ''}, start_time, end_time)
     VALUES ('${id(who)}', '${id(sa)}'${dated ? `, ${TODAY}, ${TODAY}` : ''}, '09:00', '10:00');`
const visits = (tbl = TBL) => `(SELECT count(*) FROM ${tbl} WHERE sa_id = '${id(EX.SA)}')`
// The world other specs build on (20261107150000-sp-visit-lock-withdraw-copy.mjs): the ids, the PHT-today expression and the insert helper.
export const world = { X, EX, DMC, PER, TODAY, insVisit, visits }
const s1Holds = (sql) => `BEGIN; ${sql} ${waitForS2(true)} COMMIT;`
const waitUntilS2Finished = (msg) => `DO $w$ DECLARE i int; BEGIN
      FOR i IN 1..100 LOOP
        IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
        PERFORM pg_sleep(0.1);
      END LOOP;
      RAISE EXCEPTION '${msg}';
    END $w$;`
// s1 holds the per-SA key of `holdSa` until s2 has FINISHED; s2 (the SA's session) does `sql` and reports its error text (or NO ERROR).
const holdKeyRace = (holdSa, s2sql, s2who = X.SA) => ({
  s1: `BEGIN; RESET ROLE; SELECT pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || '${id(holdSa)}'::text));
    ${waitUntilS2Finished('race: s2 never finished (it queued on the held advisory lock)')}
    COMMIT;`,
  s2: `${s2Gate} ${asAuth(s2who)}
    DO $x$ BEGIN ${s2sql} PERFORM set_config('arm.err', 'NO ERROR', false);
    EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLERRM, false); END $x$;
    RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
})
const NEVER_FINISHED = 'race: s2 never finished'
const raceSubmitVsInsert = (tbl) => ({
  s1: raceS1(submitCall(DMC), true),
  s2: `${s2Gate} ${asAuth(X.SA)} ${insVisit(tbl)}`,
})

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful ====================================================================================
    {
      name: 'fixture faithful: an ordinary dated insert into a period whose DMC is a draft passes (both tables)',
      inject: dmc(DMC, EX.SA, PER),
      check: `${asAuth(X.SA)} ${insVisit(TBL)} ${insVisit(TBL_PS)} ${asPostgres}
        ${assert(`${visits(TBL)} = 1 AND ${visits(TBL_PS)} = 1`, 'the ordinary dated inserts were not written')}`,
      expect: 'pass',
    },
    {
      name: 'fixture faithful: a dated insert into a period whose DMC is already submitted (committed) is refused without any race',
      inject: `${dmc(DMC, EX.SA, PER)} UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC)}';`,
      check: `${asAuth(X.SA)} ${insVisit(TBL)}`,
      expectError: REFUSED,
    },

    // ===== THE RACE (R1-B1) =====================================================================================
    {
      name: 'RACE R1-B1 (two sessions): s1 = Submit of the SA\'s DMC holds before commit; s2 = the SA\'s dated visit BLOCKS on the advisory lock, then is refused; no visit exists',
      inject: dmc(DMC, EX.SA, PER),
      race: raceSubmitVsInsert(TBL),
      check: `${outcome('s1', 'submitted')} ${assert(`${visits(TBL)} = 0`, 'race: a visit exists in the submitted period')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE R1-B1, Planet Sports table: the same race on sa_inspections_planet_sports_sp -> blocks, then refused',
      inject: dmc(DMC, EX.SA, PER),
      race: raceSubmitVsInsert(TBL_PS),
      check: `${outcome('s1', 'submitted')} ${assert(`${visits(TBL_PS)} = 0`, 'race: a visit exists in the submitted period')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE R1-B1 CONTROL: the same arm with the pg_advisory_xact_lock line removed -> s2 is never blocked -> race did not happen (without it the race arm could not fail)',
      payload: noLock,
      inject: dmc(DMC, EX.SA, PER),
      race: raceSubmitVsInsert(TBL),
      check: `${outcome('s1', 'submitted')} ${assert(`${visits(TBL)} = 0`, 'race: a visit exists in the submitted period')}`,
      ...CONTROL,
    },
    {
      name: 'RACE R1-B1 CONTROL (today\'s code): no lock -> s2 inserts its visit while the Submit is uncommitted -> after both commit the visit sits in a SUBMITTED period (red)',
      payload: noLock,
      inject: dmc(DMC, EX.SA, PER),
      race: {
        // s1 commits only after s2 has finished (a non-blocked s2 finishes at once), instead of waiting for s2 to block.
        s1: `BEGIN; ${kit.asService} INSERT INTO public.race_results SELECT 's1', ${submitCall(DMC)}; RESET ROLE;
          ${waitUntilS2Finished('race did not happen: s2 never finished')}
          COMMIT;`,
        s2: `${s2Gate} ${asAuth(X.SA)} ${insVisit(TBL)} RESET ROLE; INSERT INTO public.race_results VALUES ('s2', 'inserted');`,
      },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'inserted')} ${assert(`${visits(TBL)} = 0`, 'race: a visit exists in the submitted period')}`,
      expectError: 'race: a visit exists in the submitted period',
    },
    {
      name: 'RACE (insert first, deadlock probe): s1 = the SA\'s dated visit holds before commit; s2 = Submit waits on the advisory lock only and completes after the insert commits',
      inject: dmc(DMC, EX.SA, PER),
      race: { s1: s1Holds(`${asAuth(X.SA)} ${insVisit(TBL)}`), s2: raceS2(submitCall(DMC)) },
      check: `${outcome('s2', 'submitted')} ${assert(`${visits(TBL)} = 1`, 'race: the visit must exist')}`,
      expect: 'pass',
    },

    // ===== who is (not) locked ==================================================================================
    {
      name: 'does not lock another SA\'s key: a dated visit the caller files for ANOTHER SA\'s record finishes while that SA\'s advisory lock is held by s1',
      race: holdKeyRace(E.OTHER, insVisit(TBL, X.SA, E.OTHER)),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: 'does not lock another SA\'s key CONTROL: without the owner-only condition s2 queues on the foreign lock -> the holder reports it',
      payload: noOwnerOnly,
      race: holdKeyRace(E.OTHER, insVisit(TBL, X.SA, E.OTHER)),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },
    {
      name: 'R2-F1 no DMC oracle: a dated visit naming ANOTHER SA whose DMC is SUBMITTED passes the guard untouched (RLS, absent from this stub, is the single refusal path)',
      inject: `${dmc(DMC_F, EX.FOREIGN, PER)} UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC_F)}';`,
      check: `${asAuth(X.SA)} ${insVisit(TBL, X.SA, EX.FOREIGN)} ${insVisit(TBL_PS, X.SA, EX.FOREIGN)} ${asPostgres}
        ${assert(`(SELECT count(*) FROM ${TBL} WHERE sa_id = '${id(EX.FOREIGN)}') = 1 AND (SELECT count(*) FROM ${TBL_PS} WHERE sa_id = '${id(EX.FOREIGN)}') = 1`, 'the guard did not let the foreign-SA rows through to RLS')}`,
      expect: 'pass',
    },
    {
      name: 'R2-F1 no DMC oracle CONTROL: without the owner gate the same insert is refused "already submitted" - the signal RLS would otherwise have to be the only source of',
      payload: noOwnerOnly,
      inject: `${dmc(DMC_F, EX.FOREIGN, PER)} UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC_F)}';`,
      check: `${asAuth(X.SA)} ${insVisit(TBL, X.SA, EX.FOREIGN)}`,
      expectError: REFUSED,
    },
    {
      name: 'does not lock for a legacy insert: the SA\'s undated visit finishes while the SA\'s OWN advisory lock is held by s1',
      race: holdKeyRace(EX.SA, insVisit(TBL, X.SA, EX.SA, false)),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: 'does not lock for a legacy insert CONTROL: without the legacy early return the undated visit queues on the SA\'s lock -> the holder reports it',
      payload: noDatedOnly,
      race: holdKeyRace(EX.SA, insVisit(TBL, X.SA, EX.SA, false)),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload applied twice leaves one trigger per table and the lock in the function body',
      setup: payload,
      check: `${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_sa_inspections_sp_visit_dates_guard') = 1`, 'one trigger expected after two runs')}
        ${assert(`(SELECT prosrc FROM pg_proc WHERE proname = '${FN}') LIKE '%pg_advisory_xact_lock(hashtext(''sa_payroll_sa:'' || NEW.sa_id::text))%'`, 'the lock call is not in the function body')}`,
      expect: 'pass',
    },
  ],
}
