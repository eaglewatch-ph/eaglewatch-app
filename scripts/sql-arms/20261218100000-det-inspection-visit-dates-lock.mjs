// scripts/sql-arms/20261218100000-det-inspection-visit-dates-lock.mjs
// Detachment inspection visit dates - det_inspection_visit_dates_guard (sibling of the SP guard, 20261104120000): the dated-INSERT branch
// AND the owner-UPDATE branch look up the SA's DMC for the period holding the visit/anchor date ("approved, or pending AND submitted" =
// locked). Without the per-SA advisory lock submit_sa_payroll_dmc takes, a Submit that has set submitted_at but not committed is invisible
// to that lookup, so the insert/edit and the Submit both commit and the ledger no longer matches the fingerprint.
// The world is migration A + B (4a: submit_sa_payroll_dmc, payroll_periods, sa_payroll_dmcs, race_results) plus a stub of the two det
// tables and is_admin_tier(); the payload is the migration itself (BEGIN DET VISIT DATES .. END $det$).
// Proves: (1) THE INSERT RACE, both tables (+ controls); (2) THE EDIT RACE: s1 = Submit holds, s2 = the owner's UPDATE of remarks BLOCKS then is
// refused; reverse order no deadlock; CONTROL lock line removed from the UPDATE branch -> race did not happen, and the edit landing in a
// submitted period observed red; (3) the guard never queues on a foreign SA's key for an insert, nor for an UPDATE of a relinked row
// (+ controls), nor for an undated insert; (4) no DMC lookup for a foreign sa_id insert; (5) an expired owner edit is refused with no lock.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, FN_HEAD, id, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261218100000_det_inspection_visit_dates.sql'
const payload = slice(MIG, '-- BEGIN DET VISIT DATES', 'END $det$;')
const FN = 'det_inspection_visit_dates_guard'
const TBL = 'public.sa_inspections_det'
const TBL_PS = 'public.sa_inspections_planet_sports_det'
const REFUSED = 'already submitted or approved'

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
// The function is dollar-quoted $det$ and closes at "\n$det$;". `which` picks the first or the last occurrence of `from` inside it
// (the INSERT branch comes first, the UPDATE branch last).
const inFn = (from, to, label, which = 'first') => {
  const i = payload.indexOf(FN_HEAD(FN))
  const close = i < 0 ? -1 : payload.indexOf('\n$det$;', i)
  if (close < 0) throw new Error(`control ${label}: function ${FN} or its closing "$det$;" not found`)
  const body = payload.slice(i, close)
  let j = -1, len = 0
  if (typeof from === 'string') {
    j = which === 'first' ? body.indexOf(from) : body.lastIndexOf(from)
    len = from.length
  } else {
    const re = new RegExp(from.source, 'gm')
    let m
    while ((m = re.exec(body))) {
      if (j < 0 || which === 'last') { j = m.index; len = m[0].length }
      if (which === 'first') break
    }
  }
  if (j < 0) throw new Error(`control ${label}: text not found in ${FN}`)
  return payload.slice(0, i) + body.slice(0, j) + to + body.slice(j + len) + payload.slice(close)
}
const REMOVED = "-- lock removed for the control arm: pg_advisory_xact_lock(hashtext('sa_payroll_sa:'"
const noLock = inFn(LOCK_RE, REMOVED, 'noLock', 'first')                    // INSERT branch
const noLockUpdate = inFn(LOCK_RE, REMOVED, 'noLockUpdate', 'last')         // UPDATE branch
const noOwnerOnly = inFn('IF NOT v_owner THEN', 'IF false THEN', 'noOwnerOnly', 'first')
const noOwnerOnlyUpdate = inFn('IF NOT v_owner THEN', 'IF false THEN', 'noOwnerOnlyUpdate', 'last')
const noDatedOnly = inFn('IF NEW.visit_date IS NULL THEN', 'IF false THEN', 'noDatedOnly')
for (const [n, p] of Object.entries({ noLock, noLockUpdate, noOwnerOnly, noOwnerOnlyUpdate, noDatedOnly })) {
  if (p === payload) throw new Error(`control ${n} did not change the payload`)
}
if (noLock === noLockUpdate) throw new Error('control: the INSERT and UPDATE lock lines must be different occurrences')

const { dmc, waitForS2, s2Gate, raceS1, raceS2, outcome, submitCall, CONTROL } = kit
const X = { SA: 31, ADMIN: 33 }              // auth users: the SA of this file; the admin-tier stub's user
const EX = { SA: 121, FOREIGN: 122 }         // employees
const DMC = 515                              // a DMC of EX.SA for the period around today
const DMC_F = 516                            // a DMC of EX.FOREIGN (made SUBMITTED by the no-oracle arms) for the same period
const PER = 931                              // payroll period [today-3, today+10] PHT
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
-- Stubs of the two det tables (only the columns the guard and the migration's DO block touch) and of the admin-tier helper.
CREATE TABLE ${TBL}    (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), submitted_by uuid, sa_id uuid, submitted_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, remarks text, time_in time, time_out time);
CREATE TABLE ${TBL_PS} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), submitted_by uuid, sa_id uuid, submitted_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, remarks text, time_in time, time_out time);
GRANT SELECT, INSERT, UPDATE ON ${TBL}, ${TBL_PS} TO authenticated;
GRANT ALL ON ${TBL}, ${TBL_PS} TO service_role;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE
  AS $f$ SELECT coalesce(current_setting('request.jwt.claims', true), '') <> '' AND (current_setting('request.jwt.claims', true)::json ->> 'sub') = '${id(X.ADMIN)}' $f$;
GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO authenticated, service_role;
GRANT SELECT ON public.arm_kv, public.race_results TO authenticated;
`

// ---- SQL helpers ---------------------------------------------------------------------------------
const insVisit = (tbl = TBL, who = X.SA, sa = EX.SA, dated = true) =>
  `INSERT INTO ${tbl} (submitted_by, sa_id${dated ? ', visit_date, end_date' : ''}, time_in, time_out)
     VALUES ('${id(who)}', '${id(sa)}'${dated ? `, ${TODAY}, ${TODAY}` : ''}, '09:00', '10:00');`
const visits = (tbl = TBL) => `(SELECT count(*) FROM ${tbl} WHERE sa_id = '${id(EX.SA)}')`
// A row of the SA (dated `offsetDays` back, 09:00-10:00) for the UPDATE arms, written by the no-JWT connection (the guard lets it through).
const ROW = 'aaaaaaaa-0000-4000-8000-000000000001'
const ROW_PS = 'aaaaaaaa-0000-4000-8000-000000000002'
const ROW_FOREIGN = 'aaaaaaaa-0000-4000-8000-000000000003'   // RELINKED: submitted_by = the caller, sa_id = another SA
const ROW_OLD = 'aaaaaaaa-0000-4000-8000-000000000004'
const seedRow = (tbl, rid, sa = EX.SA, offsetDays = 0) =>
  `INSERT INTO ${tbl} (id, submitted_by, sa_id, visit_date, end_date, time_in, time_out)
     VALUES ('${rid}', '${id(X.SA)}', '${id(sa)}', ${TODAY} - ${offsetDays}, ${TODAY} - ${offsetDays}, '09:00', '10:00');`
const edit = (tbl, rid) => `UPDATE ${tbl} SET remarks = 'edited' WHERE id = '${rid}';`
const edited = (tbl, rid) => `(SELECT count(*) FROM ${tbl} WHERE id = '${rid}' AND remarks IS NOT NULL)`
const submitted = `UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC)}';`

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
const raceSubmitVsEdit = (tbl, rid) => ({
  s1: raceS1(submitCall(DMC), true),
  s2: `${s2Gate} ${asAuth(X.SA)} ${edit(tbl, rid)}`,
})
// s1 commits only after s2 has finished (a non-blocked s2 finishes at once), instead of waiting for s2 to block.
const bugRace = (s2sql, label) => ({
  s1: `BEGIN; ${kit.asService} INSERT INTO public.race_results SELECT 's1', ${submitCall(DMC)}; RESET ROLE;
    ${waitUntilS2Finished('race did not happen: s2 never finished')}
    COMMIT;`,
  s2: `${s2Gate} ${asAuth(X.SA)} ${s2sql} RESET ROLE; INSERT INTO public.race_results VALUES ('s2', '${label}');`,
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
      inject: `${dmc(DMC, EX.SA, PER)} ${submitted}`,
      check: `${asAuth(X.SA)} ${insVisit(TBL)}`,
      expectError: REFUSED,
    },
    {
      name: 'fixture faithful: an owner edit of a row in a period whose DMC is already submitted (committed) is refused without any race',
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW)} ${submitted}`,
      check: `${asAuth(X.SA)} ${edit(TBL, ROW)}`,
      expectError: REFUSED,
    },
    {
      name: 'an owner edit of a row dated 8 days back is refused with no payroll lookup: "more than 7 days old"',
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW_OLD, EX.SA, 8)}`,
      check: `${asAuth(X.SA)} ${edit(TBL, ROW_OLD)}`,
      expectError: 'more than 7 days old',
    },
    {
      name: 'the admin tier edits a row in a submitted period untouched',
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW)} ${submitted}`,
      check: `${asAuth(X.ADMIN)} ${edit(TBL, ROW)} ${asPostgres} ${assert(`${edited(TBL, ROW)} = 1`, 'the admin edit was not written')}`,
      expect: 'pass',
    },

    // ===== THE INSERT RACE ======================================================================================
    {
      name: "RACE (insert): s1 = Submit of the SA's DMC holds before commit; s2 = the SA's dated visit BLOCKS on the advisory lock, then is refused; no visit exists",
      inject: dmc(DMC, EX.SA, PER),
      race: raceSubmitVsInsert(TBL),
      check: `${outcome('s1', 'submitted')} ${assert(`${visits(TBL)} = 0`, 'race: a visit exists in the submitted period')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE (insert), Planet Sports table: the same race on sa_inspections_planet_sports_det -> blocks, then refused',
      inject: dmc(DMC, EX.SA, PER),
      race: raceSubmitVsInsert(TBL_PS),
      check: `${outcome('s1', 'submitted')} ${assert(`${visits(TBL_PS)} = 0`, 'race: a visit exists in the submitted period')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE (insert) CONTROL: the INSERT branch lock line removed -> s2 is never blocked -> race did not happen',
      payload: noLock,
      inject: dmc(DMC, EX.SA, PER),
      race: raceSubmitVsInsert(TBL),
      check: `${outcome('s1', 'submitted')} ${assert(`${visits(TBL)} = 0`, 'race: a visit exists in the submitted period')}`,
      ...CONTROL,
    },
    {
      name: 'RACE (insert) CONTROL (the bug): no lock -> s2 inserts while the Submit is uncommitted -> the visit sits in a SUBMITTED period (red)',
      payload: noLock,
      inject: dmc(DMC, EX.SA, PER),
      race: bugRace(insVisit(TBL), 'inserted'),
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'inserted')} ${assert(`${visits(TBL)} = 0`, 'race: a visit exists in the submitted period')}`,
      expectError: 'race: a visit exists in the submitted period',
    },
    {
      name: "RACE (insert first, deadlock probe): s1 = the SA's dated visit holds before commit; s2 = Submit waits on the advisory lock only and completes after the insert commits",
      inject: dmc(DMC, EX.SA, PER),
      race: { s1: s1Holds(`${asAuth(X.SA)} ${insVisit(TBL)}`), s2: raceS2(submitCall(DMC)) },
      check: `${outcome('s2', 'submitted')} ${assert(`${visits(TBL)} = 1`, 'race: the visit must exist')}`,
      expect: 'pass',
    },

    // ===== THE EDIT RACE (every owner update is window- and lock-gated) =========================================
    {
      name: "RACE (edit): s1 = Submit holds before commit; s2 = the owner's UPDATE of remarks BLOCKS on the advisory lock, then is refused; the row is not edited",
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW)}`,
      race: raceSubmitVsEdit(TBL, ROW),
      check: `${outcome('s1', 'submitted')} ${assert(`${edited(TBL, ROW)} = 0`, 'race: the row was edited in the submitted period')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE (edit), Planet Sports table: the same race on sa_inspections_planet_sports_det -> blocks, then refused',
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL_PS, ROW_PS)}`,
      race: raceSubmitVsEdit(TBL_PS, ROW_PS),
      check: `${outcome('s1', 'submitted')} ${assert(`${edited(TBL_PS, ROW_PS)} = 0`, 'race: the row was edited in the submitted period')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE (edit) CONTROL: the UPDATE branch lock line removed -> s2 is never blocked -> race did not happen',
      payload: noLockUpdate,
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW)}`,
      race: raceSubmitVsEdit(TBL, ROW),
      check: `${outcome('s1', 'submitted')} ${assert(`${edited(TBL, ROW)} = 0`, 'race: the row was edited in the submitted period')}`,
      ...CONTROL,
    },
    {
      name: 'RACE (edit) CONTROL (the bug): no UPDATE lock -> the edit lands while the Submit is uncommitted -> the row is edited in a SUBMITTED period (red)',
      payload: noLockUpdate,
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW)}`,
      race: bugRace(edit(TBL, ROW), 'edited'),
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'edited')} ${assert(`${edited(TBL, ROW)} = 0`, 'race: the row was edited in the submitted period')}`,
      expectError: 'race: the row was edited in the submitted period',
    },
    {
      name: "RACE (edit first, deadlock probe): s1 = the owner's UPDATE holds before commit; s2 = Submit waits on the advisory lock only and completes after the edit commits",
      inject: `${dmc(DMC, EX.SA, PER)} ${seedRow(TBL, ROW)}`,
      race: { s1: s1Holds(`${asAuth(X.SA)} ${edit(TBL, ROW)}`), s2: raceS2(submitCall(DMC)) },
      check: `${outcome('s2', 'submitted')} ${assert(`${edited(TBL, ROW)} = 1`, 'race: the edit must exist')}`,
      expect: 'pass',
    },

    // ===== who is (not) locked ==================================================================================
    {
      name: "does not lock another SA's key: a dated visit the caller files for ANOTHER SA's record finishes while that SA's advisory lock is held by s1",
      race: holdKeyRace(EX.FOREIGN, insVisit(TBL, X.SA, EX.FOREIGN)),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: "does not lock another SA's key CONTROL: without the owner-only condition in the INSERT branch s2 queues on the foreign lock -> the holder reports it",
      payload: noOwnerOnly,
      race: holdKeyRace(EX.FOREIGN, insVisit(TBL, X.SA, EX.FOREIGN)),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },
    {
      name: "RELINKED row (submitted_by = caller, sa_id = another SA): the caller's UPDATE does NOT wait on that SA's advisory lock (no oracle; the UPDATE policy is the refusal path)",
      inject: seedRow(TBL, ROW_FOREIGN, EX.FOREIGN),
      race: holdKeyRace(EX.FOREIGN, edit(TBL, ROW_FOREIGN)),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: 'RELINKED row CONTROL: without the owner-only condition in the UPDATE branch s2 queues on the foreign lock -> the holder reports it',
      payload: noOwnerOnlyUpdate,
      inject: seedRow(TBL, ROW_FOREIGN, EX.FOREIGN),
      race: holdKeyRace(EX.FOREIGN, edit(TBL, ROW_FOREIGN)),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },
    {
      name: 'no DMC oracle: a dated visit naming ANOTHER SA whose DMC is SUBMITTED passes the guard untouched (RLS, absent from this stub, is the single refusal path)',
      inject: `${dmc(DMC_F, EX.FOREIGN, PER)} UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC_F)}';`,
      check: `${asAuth(X.SA)} ${insVisit(TBL, X.SA, EX.FOREIGN)} ${insVisit(TBL_PS, X.SA, EX.FOREIGN)} ${asPostgres}
        ${assert(`(SELECT count(*) FROM ${TBL} WHERE sa_id = '${id(EX.FOREIGN)}') = 1 AND (SELECT count(*) FROM ${TBL_PS} WHERE sa_id = '${id(EX.FOREIGN)}') = 1`, 'the guard did not let the foreign-SA rows through to RLS')}`,
      expect: 'pass',
    },
    {
      name: 'no DMC oracle CONTROL: without the owner gate the same insert is refused "already submitted"',
      payload: noOwnerOnly,
      inject: `${dmc(DMC_F, EX.FOREIGN, PER)} UPDATE public.sa_payroll_dmcs SET submitted_at = now() WHERE id = '${id(DMC_F)}';`,
      check: `${asAuth(X.SA)} ${insVisit(TBL, X.SA, EX.FOREIGN)}`,
      expectError: REFUSED,
    },
    {
      name: "does not lock for an undated insert: the SA's undated visit finishes while the SA's OWN advisory lock is held by s1",
      race: holdKeyRace(EX.SA, insVisit(TBL, X.SA, EX.SA, false)),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: "does not lock for an undated insert CONTROL: without the undated early return the insert queues on the SA's lock -> the holder reports it",
      payload: noDatedOnly,
      race: holdKeyRace(EX.SA, insVisit(TBL, X.SA, EX.SA, false)),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload applied twice leaves one trigger per table and the lock in the function body',
      setup: payload,
      check: `${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_sa_inspections_det_visit_dates_guard') = 1`, 'one trigger expected after two runs')}
        ${assert(`(SELECT prosrc FROM pg_proc WHERE proname = '${FN}') LIKE '%pg_advisory_xact_lock(hashtext(''sa_payroll_sa:'' || NEW.sa_id::text))%'`, 'the lock call is not in the function body')}`,
      expect: 'pass',
    },
  ],
}
