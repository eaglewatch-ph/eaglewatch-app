// scripts/sql-arms/20261020100001-sa-soundoff-guards.mjs
// SA sound-off guards, migration D-a part 1 (plan docs/superpowers/plans/2026-10-19-sa-soundoff-guards-plan.md rev 4):
//   0. sa_manila_period_settled(sa, instant)     1. the SA insert trigger with the settled check UNDER the lock + Start / day-off / overnight rules
//   2. the a0_sa_soundoff_settled_freeze backstop (every role) with its txid-bound owner override and the employee-delete cascade.
// The world is migrations A + 4a-pr1 (kit.fixture) plus the PREVIOUS insert-lock trigger (20261014140200), which the payload replaces.
// Proves: (1) §1 refusals with their DETAIL (period code), twin / decided / pending DMCs, the overnight rule, Start / day-off with an open Start,
// the first morning of the next period stays usable [RC2], the gates (service_role / another SA's record are never checked); [F6] End refused ->
// next Start refused -> after send-back the End is allowed; (2) Submit-first races for inserts in BOTH orders, with `noLock` controls;
// (3) §2 freeze: every pay-relevant column, trash / restore, hard DELETE, both sides of a moved row, free columns allowed, trashed-row purge
// allowed, freeze fires BEFORE the provenance guard; (4) [F3] override: current txid allowed and reset after commit, stale / constant / session
// value refused, no function executable by authenticated sets a GUC by name; (5) [F1] employee delete with / without a settled DMC;
// (6) parity of the SQL helper with the TS findSubmittedWindow on the shared golden cases; (7) born-closed catalog + postcondition bites
// + idempotence; (8) CONTROLS: each named arm goes red when the under-lock settled check / the overnight check / a type branch / the
// freeze relevance test is removed.
// NOT proved here: the fixture has no RLS on sa_soundoffs and no PostgREST; the role smoke scripts under scripts/rehearsal cover real roles.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261020100001_sa_soundoff_guards.sql'
const MIG_OLD_LOCK = 'supabase/migrations/20261014140200_sa_soundoff_insert_lock.sql'
const payload = slice(MIG, '-- BEGIN SOUNDOFF GUARDS', '-- END SOUNDOFF GUARDS')
const oldLock = slice(MIG_OLD_LOCK, '-- BEGIN INSERT LOCK', '-- END INSERT LOCK')
const golden = JSON.parse(fs.readFileSync('scripts/sql-arms/fixtures/20261020-sa-soundoff-settled-parity.json', 'utf8'))
const goldenOpen = JSON.parse(fs.readFileSync('scripts/sql-arms/fixtures/20261020-sa-open-start-parity.json', 'utf8'))

const FN = 'enforce_sa_soundoff_end_open_start'
const FREEZE_FN = 'enforce_sa_soundoff_settled_freeze'
const TRG = 'a_sa_soundoff_end_open_start'
const FREEZE = 'a0_sa_soundoff_settled_freeze'
const HELPER = 'sa_manila_period_settled'
const PAIR = 'sa_engine_open_start_at'
const SO_TBL = 'public.sa_soundoffs'
const SETTLED = 'sa_settled_window'

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
const inFn = (name, from, to, label) => inFnOf(payload, name, from, to, label)
const noLock = inFn(FN, LOCK_RE, "-- lock removed for the control arm (text kept for the prosrc postcondition): pg_advisory_xact_lock(hashtext('sa_payroll_sa:'", 'noLock')
const noLockFn = (() => {   // the function exactly as shipped but WITHOUT the lock line: for the postcondition arm
  const p = inFn(FN, LOCK_RE, '', 'noLockFn')
  const i = p.indexOf('CREATE OR REPLACE FUNCTION public.' + FN)
  return p.slice(i, p.indexOf('\n$$;', i) + 4)
})()
const noSettledCheck = inFn(FN, 'v_code := public.sa_manila_period_settled(NEW.sa_id, NEW.submitted_at);', 'v_code := NULL;', 'noSettledCheck')
const OVN = 'SELECT public.sa_manila_period_settled(NEW.sa_id, o.open_at) INTO v_code'
const noOvernight = inFn(FN, OVN, 'SELECT NULL::text INTO v_code', 'noOvernight')
// The engine-pairing helper mutated (each rule of buildDutyLedger turned off in turn)
const REPLACE_RULE = "ELSIF r.submitted_at - v_at > interval '24 hours' THEN"
const PAIR_WINDOW = "IF v_at IS NOT NULL AND p_at - v_at <= interval '24 hours' THEN"
// R2-B1: every later Start replaces the open one (the pre-fix "latest Start" behaviour; the engine keeps the FIRST of consecutive Starts)
const latestOnlyOvernight = inFn(PAIR, REPLACE_RULE, 'ELSE', 'latestOnlyOvernight')
// R3-B1: a Start more than 24h after the open one no longer replaces it (the old Start stays "open" and the replacement is lost)
const noReplaceRule = inFn(PAIR, REPLACE_RULE, 'ELSIF false THEN', 'noReplaceRule')
// R3-B1: the End pairs with the open Start however old it is (the pre-fix "every Start with no later End" behaviour)
const noPairWindow = inFn(PAIR, PAIR_WINDOW, 'IF v_at IS NOT NULL THEN', 'noPairWindow')
// R3-B1: the 24h boundary EXCLUDED (the engine includes it: ev.t - open.t <= DAY24_MS)
const exclusiveBoundary = inFn(PAIR, PAIR_WINDOW, "IF v_at IS NOT NULL AND p_at - v_at < interval '24 hours' THEN", 'exclusiveBoundary')
const noEndBranch = inFn(FN, 'IF NOT v_open THEN', 'IF false THEN', 'noEndBranch')
const noStartBranch = inFn(FN, "ELSIF NEW.type = 'start' THEN", 'ELSIF false THEN', 'noStartBranch')
const noDayOffBranch = inFn(FN, "ELSIF NEW.type = 'day_off' THEN", 'ELSIF false THEN', 'noDayOffBranch')
const noRelevance = inFn(FREEZE_FN, 'AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at THEN', 'AND false THEN', 'noRelevance')
const noTrashedPurge = inFn(FREEZE_FN, 'IF OLD.deleted_at IS NOT NULL THEN', 'IF false THEN', 'noTrashedPurge')
const noOldSide = inFn(FREEZE_FN, 'v_code := coalesce(public.sa_manila_period_settled(OLD.sa_id, OLD.submitted_at),\n                       public.sa_manila_period_settled(NEW.sa_id, NEW.submitted_at));',
  'v_code := public.sa_manila_period_settled(NEW.sa_id, NEW.submitted_at);', 'noOldSide')
const noNewSide = inFn(FREEZE_FN, 'v_code := coalesce(public.sa_manila_period_settled(OLD.sa_id, OLD.submitted_at),\n                       public.sa_manila_period_settled(NEW.sa_id, NEW.submitted_at));',
  'v_code := public.sa_manila_period_settled(OLD.sa_id, OLD.submitted_at);', 'noNewSide')
const noOverride = inFn(FREEZE_FN, "IF current_setting('eaglewatch.sa_settled_override', true) = txid_current()::text THEN", 'IF false THEN', 'noOverride')
const looseOverride = inFn(FREEZE_FN, "IF current_setting('eaglewatch.sa_settled_override', true) = txid_current()::text THEN",
  "IF coalesce(current_setting('eaglewatch.sa_settled_override', true), '') <> '' THEN", 'looseOverride')
const post = payload.slice(payload.indexOf('DO $post$'), payload.lastIndexOf('-- END SOUNDOFF GUARDS'))
if (!post.startsWith('DO $post$') || !post.includes('END $post$;')) throw new Error('postcondition block not found in the payload')

const { U, E, P, kv, dmc, settle, insSo, waitForS2, s2Gate, raceS1, raceS2, outcome, submitCall, CONTROL } = kit

const X = { SA: 31, LINK: 32 }                // auth users: the SA of this file and a linked login
const EX = { SA: 121, OTHER2: 122 }           // employees: the SA under test (clean), a second SA with its own record
const D = { M1: 521, M1b: 522, M2: 523, OTH: 524, EMP: 525 }
const S = { A: 461, B: 462, C: 463, TRASHED: 464, M2ROW: 465, D: 466, E: 467 }

const fixture = `${kit.fixture}
${oldLock}
INSERT INTO auth.users VALUES ('${id(X.SA)}'), ('${id(X.LINK)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(X.SA)}',   ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(X.LINK)}', ARRAY['guard','supervisor','sa'], 'active');
INSERT INTO public.employees VALUES ('${id(EX.SA)}', '${id(X.SA)}', ARRAY['${id(X.LINK)}'::uuid]),
                                    ('${id(EX.OTHER2)}', '${id(U.OTHER_SA)}', ARRAY[]::uuid[]);
-- The app's role may INSERT a sound-off; before D-b it may also UPDATE / DELETE its rows (the fixture has no RLS on sa_soundoffs).
GRANT INSERT, UPDATE, DELETE ON ${SO_TBL} TO authenticated;
GRANT SELECT ON public.arm_kv, public.race_results TO authenticated;
`

// ---- SQL helpers ---------------------------------------------------------------------------------
const tsl = (iso) => (iso ? `timestamptz '${iso}'` : 'now()')
const insRow = (type, iso, sa = EX.SA, by = X.SA) =>
  `INSERT INTO ${SO_TBL} (sa_id, submitted_by, status, type, shift, submitted_at) VALUES ('${id(sa)}', '${id(by)}', '${type === 'day_off' ? 'day_off' : 'on_duty'}', '${type}', ${type === 'day_off' ? 'NULL' : "'DS'"}, ${tsl(iso)});`
const asIns = (type, iso, who = X.SA, sa = EX.SA) => `${asAuth(who)} ${insRow(type, iso, sa, who)} ${asPostgres}`
// A statement that must be refused with `msg` (and DETAIL `detail`, null = none); inside a DO block so the arm continues. `label` names the failure.
const refusedWith = (stmt, msg, detail, label) => `DO $x$ DECLARE v_d text; BEGIN
  ${stmt}
  RAISE EXCEPTION 'NOT REFUSED: ${label}';
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_d = PG_EXCEPTION_DETAIL;
  IF SQLERRM LIKE 'NOT REFUSED:%' THEN RAISE; END IF;
  IF SQLERRM <> '${msg}' OR coalesce(v_d, '') <> '${detail ?? ''}' THEN
    RAISE EXCEPTION 'WRONG REFUSAL: ${label}: got % / %', SQLERRM, v_d;
  END IF;
END $x$;`
const refusedIns = (type, iso, msg, detail, label, who = X.SA, sa = EX.SA) => `${asAuth(who)} ${refusedWith(insRow(type, iso, sa, who), msg, detail, label)} ${asPostgres}`
const live = (sa = EX.SA) => `(SELECT count(*) FROM ${SO_TBL} WHERE sa_id = '${id(sa)}' AND deleted_at IS NULL)`
const total = (sa = EX.SA) => `(SELECT count(*) FROM ${SO_TBL} WHERE sa_id = '${id(sa)}')`
const row = (n, col) => `(SELECT ${col} FROM ${SO_TBL} WHERE id = '${id(n)}')`
const sendBack = (n) => `UPDATE public.sa_payroll_dmcs SET submitted_at = NULL, review_status = 'pending' WHERE id = '${id(n)}';`
const decide = (n, st = 'approved') => `UPDATE public.sa_payroll_dmcs SET review_status = '${st}' WHERE id = '${id(n)}';`

// Settled world: the SA's May 1-15 DMC (D.M1 on P.M1a) is submitted; rows A (Start 05-06), B (End 05-06 10:00), C (Start 05-08) are live,
// TRASHED is a trashed Start (05-07), M2ROW a Start in 05-16..31 (unsettled).
const rowsSeed = `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.B, EX.SA, X.SA, 'end', '2026-05-06T10:00:00Z')}
  ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')} ${insSo(S.TRASHED, EX.SA, X.SA, 'start', '2026-05-07T00:00:00Z', 'DS', 'now()')}
  ${insSo(S.M2ROW, EX.SA, X.SA, 'start', '2026-05-20T00:00:00Z')}`
const settledWorld = `${rowsSeed} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`
const asSvc = (sql) => `${asService} ${sql} ${asPostgres}`
const upd = (n, set) => `UPDATE ${SO_TBL} SET ${set} WHERE id = '${id(n)}';`

// Races: s1 holds its transaction until s2 is seen blocked on it (waitForS2); s2 reports its error text (or NO ERROR) into race_results.
const s1Holds = (sql) => `BEGIN; ${sql} ${waitForS2(true)} COMMIT;`

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful =====================================================================================
    {
      name: 'fixture faithful: BEFORE the migration the previous trigger lets an SA file a Start inside a SETTLED period and a Start over an open Start (today\'s code)',
      payload: '',
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${asIns('start', '2026-05-06T00:00:00Z')} ${asIns('start', '2026-05-07T00:00:00Z')} ${assert(`${live()} = 2`, 'the old trigger should have admitted both Starts')}`,
      expect: 'pass',
    },
    {
      name: 'fixture faithful: BEFORE the migration a settled row can be changed freely (no freeze trigger, no helper)',
      payload: '',
      inject: settledWorld,
      check: `${asSvc(upd(S.A, "status = 'on_duty', shift = 'NS'"))} ${assert(`${row(S.A, 'shift')} = 'NS'`, 'the unfrozen update should have gone through')}`,
      expect: 'pass',
    },

    // ===== 0. the helper (parity with TS findSubmittedWindow on the shared golden cases) ===========================
    {
      name: `parity: ${HELPER} gives the golden answer for every case of settled-parity.json (the TS twin findSubmittedWindow is held to the same file)`,
      check: (() => {
        const saId = (sa) => id(900 + Number(sa.replace('SA', '')))
        const pid = (p) => id(800 + golden.periods.findIndex((x) => x.id === p))
        return `DELETE FROM public.sa_payroll_dmcs; DELETE FROM public.payroll_periods;
          INSERT INTO public.payroll_periods VALUES ${golden.periods.map((p) => `('${pid(p.id)}', '${p.start}', '${p.end}', ${p.code === null ? 'NULL' : `'${p.code}'`})`).join(', ')};
          INSERT INTO public.sa_payroll_dmcs (sa_id, payroll_period_id, review_status, submitted_at) VALUES
            ${golden.dmcs.map((d) => `('${saId(d.sa)}', '${pid(d.period)}', '${d.reviewStatus}', ${d.submittedAt === null ? 'NULL' : `timestamptz '${d.submittedAt}'`})`).join(',\n            ')};
          ${golden.cases.map((c) => assert(`public.${HELPER}('${saId(c.sa)}', timestamptz '${c.at}') IS NOT DISTINCT FROM ${c.expect === null ? 'NULL::text' : `'${c.expect}'`}`, `parity: ${c.name.replace(/'/g, '')}`)).join('\n          ')}`
      })(),
      expect: 'pass',
    },

    {
      name: `parity: ${PAIR} gives the golden answer for every query of open-start-parity.json (the TS duty engine buildDutyLedger is held to the same file)`,
      check: (() => {
        const q = (v) => (v === null ? 'NULL::uuid' : `'${v}'::uuid`)
        return goldenOpen.timelines.map((t, ti) => {
          const sa = EX.SA
          const evId = (e) => id(5000 + ti * 100 + t.events.indexOf(e))
          const rowsSql = t.events.map((e) => `INSERT INTO ${SO_TBL} (id, sa_id, submitted_by, status, shift, type, submitted_at, deleted_at) VALUES ('${evId(e)}', '${id(sa)}', '${id(X.SA)}', '${e.type === 'day_off' ? 'day_off' : 'on_duty'}', ${e.type === 'day_off' ? 'NULL' : "'DS'"}, '${e.type}', timestamptz '${e.at}', ${e.deleted ? 'now()' : 'NULL'});`).join('\n          ')
          const idOf = (name) => (name === null ? null : evId(t.events.find((e) => e.id === name)))
          return `DELETE FROM ${SO_TBL} WHERE sa_id = '${id(sa)}';
          ${rowsSql}
          ${t.queries.map((c) => assert(`(SELECT open_id FROM public.${PAIR}('${id(sa)}', timestamptz '${c.at}')) IS NOT DISTINCT FROM ${q(idOf(c.expect))}`, `open-start parity: ${t.name.replace(/'/g, '')} @ ${c.at}`)).join('\n          ')}`
        }).join('\n          ')
      })(),
      expect: 'pass',
    },

    // ===== 1. the SA insert trigger =================================================================================
    {
      name: '§1 a Start inside a period whose DMC is SUBMITTED -> sa_settled_window with DETAIL = the period code; nothing written',
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('start', '2026-05-06T00:00:00Z', SETTLED, '0526', 'settled Start')} ${assert(`${total()} = 0`, 'nothing may be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 a day-off and an End inside a settled period are refused the same way (any type, the row\'s own PHT day decides)',
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('day_off', '2026-05-06T00:00:00Z', SETTLED, '0526', 'settled day-off')} ${refusedIns('end', '2026-05-06T10:00:00Z', SETTLED, '0526', 'settled End')}`,
      expect: 'pass',
    },
    {
      name: '§1 the linked login is gated the same way (the record is the SA\'s)',
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: refusedIns('start', '2026-05-06T00:00:00Z', SETTLED, '0526', 'linked login settled Start', X.LINK),
      expect: 'pass',
    },
    {
      name: '§1 a DECIDED DMC (approved, never "submitted") settles the period too (the twin predicate)',
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${decide(D.M1)}`,
      check: refusedIns('start', '2026-05-06T00:00:00Z', SETTLED, '0526', 'decided period'),
      expect: 'pass',
    },
    {
      name: '§1 twin: the submitted DMC sits on the OTHER payroll_periods row of the same window -> still settled, one code',
      inject: `${dmc(D.M1b, EX.SA, P.M1b)} ${settle(D.M1b)}`,
      check: refusedIns('start', '2026-05-06T00:00:00Z', SETTLED, '0526', 'twin settled'),
      expect: 'pass',
    },
    {
      name: '§1 a PENDING, unsubmitted DMC does not settle anything: the Start is admitted',
      inject: dmc(D.M1, EX.SA, P.M1a),
      check: `${asIns('start', '2026-05-06T00:00:00Z')} ${assert(`${live()} = 1`, 'the Start must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 another SA\'s settlement does not leak: a Start in the same window is admitted for an SA with no DMC',
      inject: `${dmc(D.OTH, EX.OTHER2, P.M1a)} ${settle(D.OTH)}`,
      check: `${asIns('start', '2026-05-06T00:00:00Z')} ${assert(`${live()} = 1`, 'the Start must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 [RC2] the FIRST MORNING of the next period stays usable once the prior period is submitted: Start, day-off, and an End of a duty started that morning (00:30 PHT on the 16th)',
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${asIns('day_off', '2026-05-15T16:30:00Z')}
        ${asIns('start', '2026-05-15T16:40:00Z')}
        ${refusedIns('start', '2026-05-15T16:50:00Z', 'sa_start_already_open', null, 'second Start that morning')}
        ${asIns('end', '2026-05-16T08:00:00Z')}
        ${assert(`${live()} = 3`, 'day-off, Start and End of the morning must all be written')}
        ${refusedIns('day_off', '2026-05-15T15:59:59Z', SETTLED, '0526', 'one second before PHT midnight is still period 1')}`,
      expect: 'pass',
    },
    {
      name: '§1 a Start while a Start is open -> sa_start_already_open; a day-off while a Start is open -> sa_day_off_open_start',
      inject: insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z'),
      check: `${refusedIns('start', '2026-05-07T00:00:00Z', 'sa_start_already_open', null, 'Start over open Start')}
        ${refusedIns('day_off', '2026-05-07T00:00:00Z', 'sa_day_off_open_start', null, 'day-off over open Start')}
        ${assert(`${total()} = 1`, 'nothing may be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 once the Start is CLOSED by an End (or a later Start is Trashed), a new Start is admitted',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.B, EX.SA, X.SA, 'end', '2026-05-06T10:00:00Z')}
        ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z', 'DS', 'now()')}`,
      check: `${asIns('start', '2026-05-09T00:00:00Z')} ${assert(`${live()} = 3`, 'the Start after a closed pair must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 day-off with no open Start is admitted; the one-day-off index still applies afterwards',
      check: `${asIns('day_off', '2026-05-09T00:00:00Z')} ${assert(`${live()} = 1`, 'the day-off must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 an End with a live open Start passes; a second End and an End with no Start -> sa_end_start_changed',
      inject: insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z'),
      check: `${asIns('end', '2026-05-06T10:00:00Z')}
        ${refusedIns('end', '2026-05-06T11:00:00Z', 'sa_end_start_changed', null, 'second End')}
        ${assert(`${live()} = 2`, 'exactly the Start and one End')}`,
      expect: 'pass',
    },
    {
      name: '§1 an End with NO Start at all -> sa_end_start_changed (unchanged)',
      check: refusedIns('end', '2026-05-06T10:00:00Z', 'sa_end_start_changed', null, 'End with no Start'),
      expect: 'pass',
    },
    {
      name: '§1 overnight rule: an End whose open Start lies in a SETTLED period -> sa_settled_window (DETAIL = the Start\'s period), the End is not written',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('end', '2026-05-16T03:00:00Z', SETTLED, '0526', 'overnight End')} ${assert(`${live()} = 1`, 'the End must not be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 overnight rule [R2-B1]: Start 15th 23:00 PHT (settled period), a STRAY Start 16th 00:00 PHT, End 16th 01:00 PHT -> sa_settled_window with the FIRST Start\'s period (the engine pairs the first Start); the End is not written',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-15T16:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('end', '2026-05-15T17:00:00Z', SETTLED, '0526', 'End closing a settled first Start')} ${assert(`${live()} = 2`, 'the End must not be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 overnight rule [R2-B1]: the SAME stray-Start shape with the first period NOT settled -> the End is written',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-15T16:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)}`,
      check: `${asIns('end', '2026-05-15T17:00:00Z')} ${assert(`${live()} = 3`, 'the End must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 overnight rule [R3-B1]: a forgotten End on May 8 (settled period) + a May 20 08:00 PHT Start: the End at May 20 12:00 PHT is WRITTEN (the May 20 Start replaced the old one in the engine), and no later duty is blocked',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')} ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-20T00:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${asIns('end', '2026-05-20T04:00:00Z')} ${asIns('start', '2026-05-21T00:00:00Z')} ${asIns('end', '2026-05-21T04:00:00Z')}
        ${assert(`${live()} = 5`, 'the End, the next Start and its End must all be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 overnight rule [R3-B1]: the only Start is a forgotten one in a settled period and the End comes MORE than 24h later -> it pairs with nothing in the engine, so the End is WRITTEN',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${asIns('end', '2026-05-20T04:00:00Z')} ${assert(`${live()} = 2`, 'the End must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 overnight rule [R3-B1]: the 24h boundary matches the engine -- an End exactly 24h after a settled Start pairs with it (refused), one second later does not (written)',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('end', '2026-05-16T14:00:00Z', SETTLED, '0526', 'End exactly 24h after the settled Start')}
        ${asIns('end', '2026-05-16T14:00:01Z')} ${assert(`${live()} = 2`, 'the End 24h + 1 s after must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 overnight rule [R3-B1]: Start May 10, a LATER Start 15th 23:00 PHT (settled, more than 24h after: it replaces the first), End 16th 01:00 PHT -> the End closes the replacing, settled Start -> refused',
      inject: `${insSo(S.D, EX.SA, X.SA, 'start', '2026-05-10T00:00:00Z')} ${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('end', '2026-05-15T17:00:00Z', SETTLED, '0526', 'End closing a replacing settled Start')} ${assert(`${live()} = 2`, 'the End must not be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 [F6] knock-on: End refused (overnight) -> the next Start is refused sa_start_already_open -> after the reviewer sends the period back, the End is ALLOWED',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${refusedIns('end', '2026-05-16T03:00:00Z', SETTLED, '0526', 'overnight End')}
        ${refusedIns('start', '2026-05-16T04:00:00Z', 'sa_start_already_open', null, 'next Start while the old one is open')}
        ${sendBack(D.M1)}
        ${asIns('end', '2026-05-16T03:00:00Z')}
        ${assert(`${live()} = 2`, 'after the send-back the End must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 gates: service_role and a session with no JWT are never checked (a Start inside a settled period, and a Start over an open Start, both pass)',
      inject: `${settledWorld}`,
      check: `${asSvc(insRow('start', '2026-05-06T00:00:00Z'))} ${insRow('start', '2026-05-06T01:00:00Z')} ${assert(`${total()} = 7`, 'both unchecked inserts must be written')}`,
      expect: 'pass',
    },
    {
      name: '§1 gates: an insert the caller files for ANOTHER SA\'s record is not checked by this trigger (it never queues on that SA\'s lock)',
      inject: `${dmc(D.OTH, EX.OTHER2, P.M1a)} ${settle(D.OTH)}`,
      check: `${asAuth(X.SA)} ${insRow('start', '2026-05-06T00:00:00Z', EX.OTHER2, X.SA)} ${asPostgres} ${assert(`${live(EX.OTHER2)} = 1`, 'the unchecked insert must be written')}`,
      expect: 'pass',
    },

    // ===== Submit-first races (inserts), both orders ================================================================
    {
      name: 'RACE (Submit first): s1 = Submit of the SA\'s May 1-15 DMC holds before commit; s2 = the SA\'s Start in May 6 BLOCKS on the advisory lock, then is refused sa_settled_window; no row written',
      inject: dmc(D.M1, EX.SA, P.M1a),
      race: { s1: raceS1(submitCall(D.M1), true), s2: `${s2Gate} ${asAuth(X.SA)} ${insRow('start', '2026-05-06T00:00:00Z')}` },
      check: `${outcome('s1', 'submitted')} ${assert(`${total()} = 0`, 'race: no sound-off may exist in the submitted period')}`,
      expectError: SETTLED,
    },
    {
      name: 'RACE (Submit first) CONTROL: the advisory lock line removed -> s2 is never blocked -> race did not happen (without it the race arm could not fail)',
      payload: noLock,
      inject: dmc(D.M1, EX.SA, P.M1a),
      race: { s1: raceS1(submitCall(D.M1), true), s2: `${s2Gate} ${asAuth(X.SA)} ${insRow('start', '2026-05-06T00:00:00Z')}` },
      check: `${outcome('s1', 'submitted')}`,
      ...CONTROL,
    },
    {
      name: 'RACE (Submit first) CONTROL: the under-lock settled check removed -> s2 blocks, then INSERTS into the submitted period (red: the check, not the lock, refuses it)',
      payload: noSettledCheck,
      inject: dmc(D.M1, EX.SA, P.M1a),
      race: { s1: raceS1(submitCall(D.M1), true), s2: `${s2Gate} ${asAuth(X.SA)} ${insRow('start', '2026-05-06T00:00:00Z')}` },
      check: `${outcome('s1', 'submitted')} ${assert(`${total()} = 0`, 'race: a sound-off exists in the submitted period')}`,
      expectError: 'race: a sound-off exists in the submitted period',
    },
    {
      name: 'RACE (insert first): s1 = the SA\'s Start holds before commit; s2 = Submit BLOCKS on the advisory lock, then submits and SEES the Start (the row exists, the period is submitted)',
      inject: dmc(D.M1, EX.SA, P.M1a),
      race: { s1: s1Holds(`${asAuth(X.SA)} ${insRow('start', '2026-05-06T00:00:00Z')}`), s2: raceS2(submitCall(D.M1)) },
      check: `${outcome('s2', 'submitted')} ${assert(`${total()} = 1`, 'race: the Start must exist')}
        ${assert(`(SELECT submitted_at IS NOT NULL FROM public.sa_payroll_dmcs WHERE id = '${id(D.M1)}')`, 'race: the DMC must be submitted')}`,
      expect: 'pass',
    },
    {
      name: 'RACE (insert first) CONTROL: the lock line removed -> Submit is never blocked -> race did not happen',
      payload: noLock,
      inject: dmc(D.M1, EX.SA, P.M1a),
      race: { s1: s1Holds(`${asAuth(X.SA)} ${insRow('start', '2026-05-06T00:00:00Z')}`), s2: raceS2(submitCall(D.M1)) },
      check: outcome('s2', 'submitted'),
      ...CONTROL,
    },

    // ===== 2. the freeze trigger ====================================================================================
    ...[
      ['type (Start -> day-off)', "type = 'day_off', status = 'day_off', shift = NULL"],
      ['status', "status = 'day_off'"],
      ['shift', "shift = 'NS'"],
      ['submitted_at (within the period)', "submitted_at = submitted_at + interval '1 minute'"],
      ['deleted_at (Trash)', 'deleted_at = now()'],
      ['sa_id (the row moves to another SA)', `sa_id = '${id(EX.OTHER2)}'`],
    ].map(([what, set]) => ({
      name: `§2 freeze: service_role UPDATE of ${what} on a row of a SETTLED period -> sa_settled_window (DETAIL = period code), the row is unchanged`,
      inject: settledWorld,
      check: `${asService} ${refusedWith(upd(S.A, set), SETTLED, '0526', what)} ${asPostgres}
        ${assert(`${row(S.A, 'type')} = 'start' AND ${row(S.A, 'status')} = 'on_duty' AND ${row(S.A, 'shift')} = 'DS' AND ${row(S.A, 'deleted_at')} IS NULL`, 'the row must be unchanged')}`,
      expect: 'pass',
    })),
    {
      name: '§2 freeze: RESTORE (deleted_at back to NULL) of a Trashed row of a settled period -> sa_settled_window (the Reports Trash restore path)',
      inject: settledWorld,
      check: `${asService} ${refusedWith(upd(S.TRASHED, 'deleted_at = NULL'), SETTLED, '0526', 'restore')} ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: an authenticated session UPDATE (pre-D-b) is refused with the FREEZE message, not the provenance guard\'s (the freeze fires first) -- time and status',
      inject: settledWorld,
      check: `${asAuth(X.SA)} ${refusedWith(upd(S.A, "submitted_at = submitted_at + interval '1 minute'"), SETTLED, '0526', 'authenticated submitted_at')}
        ${refusedWith(upd(S.A, "status = 'day_off'"), SETTLED, '0526', 'authenticated status')} ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: a row of an UNSETTLED period is freely changeable by every role (period 2 row, and a pending DMC)',
      inject: `${settledWorld} ${dmc(D.M2, EX.SA, P.M2a)}`,
      check: `${asSvc(upd(S.M2ROW, "shift = 'NS', status = 'on_duty'"))} ${asAuth(X.SA)} ${upd(S.M2ROW, "shift = 'DS'")} ${asPostgres}
        ${asSvc(upd(S.M2ROW, 'deleted_at = now()'))} ${asSvc(upd(S.M2ROW, 'deleted_at = NULL'))} ${assert(`${row(S.M2ROW, 'shift')} = 'DS' AND ${row(S.M2ROW, 'deleted_at')} IS NULL`, 'the unsettled row must have been changed')}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: moving a row INTO a settled period (NEW side) and OUT of one (OLD side) are both refused; a move between unsettled days is allowed',
      inject: settledWorld,
      check: `${asService}
        ${refusedWith(upd(S.M2ROW, "submitted_at = timestamptz '2026-05-10T00:00:00Z'"), SETTLED, '0526', 'move into the settled period')}
        ${refusedWith(upd(S.A, "submitted_at = timestamptz '2026-05-20T00:00:00Z'"), SETTLED, '0526', 'move out of the settled period')}
        ${upd(S.M2ROW, "submitted_at = timestamptz '2026-05-21T00:00:00Z'")} ${asPostgres}
        ${assert(`${row(S.M2ROW, 'submitted_at')} = timestamptz '2026-05-21T00:00:00Z'`, 'the unsettled move must go through')}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: the NON-pay columns stay writable on a settled row: cities, location, updated_at, last_edited_by (service_role and an authenticated session)',
      inject: settledWorld,
      check: `${asSvc(upd(S.A, "cities = ARRAY['Makati'], latitude = 14.5, longitude = 121.0, updated_at = now(), last_edited_by = '" + id(X.SA) + "'"))}
        ${asAuth(X.SA)} ${upd(S.A, "cities = ARRAY['Pasig'], updated_at = now()")} ${asPostgres}
        ${assert(`${row(S.A, 'cities')} = ARRAY['Pasig'] AND ${row(S.A, 'latitude')} = 14.5`, 'the free columns must have been written')}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: hard DELETE of a LIVE row of a settled period is refused (service_role and postgres); a hard DELETE of an already-TRASHED row is allowed (a purge)',
      inject: settledWorld,
      check: `${asService} ${refusedWith(`DELETE FROM ${SO_TBL} WHERE id = '${id(S.A)}';`, SETTLED, '0526', 'live delete')} ${asPostgres}
        ${refusedWith(`DELETE FROM ${SO_TBL} WHERE id = '${id(S.A)}';`, SETTLED, '0526', 'live delete as postgres')}
        ${assert(`${row(S.A, 'id')} IS NOT NULL`, 'the live row must still exist')}
        DELETE FROM ${SO_TBL} WHERE id = '${id(S.TRASHED)}';
        ${assert(`(SELECT count(*) FROM ${SO_TBL} WHERE id = '${id(S.TRASHED)}') = 0`, 'the trashed row must be purged')}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: a DECIDED (approved) DMC on the twin period row freezes the rows too',
      inject: `${rowsSeed} ${dmc(D.M1b, EX.SA, P.M1b)} ${decide(D.M1b)}`,
      check: `${asService} ${refusedWith(upd(S.A, "shift = 'NS'"), SETTLED, '0526', 'twin decided')} ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: '§2 freeze: after a SEND-BACK (DMC reset to pending, unsubmitted) the rows are changeable again',
      inject: `${settledWorld} ${sendBack(D.M1)}`,
      check: `${asSvc(upd(S.A, "shift = 'NS'"))} ${assert(`${row(S.A, 'shift')} = 'NS'`, 'the update must go through after send-back')}`,
      expect: 'pass',
    },
    {
      name: '§2 [F1] employee delete: an SA employee with a SETTLED DMC is REFUSED (sa_settled_window), nothing removed',
      inject: settledWorld,
      check: `${refusedWith(`DELETE FROM public.employees WHERE id = '${id(EX.SA)}';`, SETTLED, '0526', 'employee delete')}
        ${assert(`${total()} = 5 AND (SELECT count(*) FROM public.employees WHERE id = '${id(EX.SA)}') = 1`, 'nothing may be removed')}`,
      expect: 'pass',
    },
    {
      name: '§2 [F1] employee delete: an SA with NO settled DMC (a pending one) deletes normally; the cascade removes the sound-offs',
      inject: `${rowsSeed} ${dmc(D.M1, EX.SA, P.M1a)}`,
      check: `DELETE FROM public.employees WHERE id = '${id(EX.SA)}';
        ${assert(`${total()} = 0 AND (SELECT count(*) FROM public.employees WHERE id = '${id(EX.SA)}') = 0`, 'the cascade must have run')}`,
      expect: 'pass',
    },

    // ===== [F3] the txid-bound override ==============================================================================
    {
      name: '§2 [F3] override set to the CURRENT txid inside the repair transaction -> the change is allowed; the NEXT transaction is frozen again (reset after commit)',
      inject: settledWorld,
      check: `BEGIN; SELECT set_config('eaglewatch.sa_settled_override', txid_current()::text, true); ${upd(S.A, "shift = 'NS'")} ${`DELETE FROM ${SO_TBL} WHERE id = '${id(S.B)}';`} COMMIT;
        ${assert(`${row(S.A, 'shift')} = 'NS' AND ${row(S.B, 'id')} IS NULL`, 'the override transaction must have repaired the row')}
        ${refusedWith(upd(S.A, "shift = 'DS'"), SETTLED, '0526', 'next transaction after the override')}`,
      expect: 'pass',
    },
    {
      name: '§2 [F3] a value from a PREVIOUS transaction (a session-level SET that leaked onto a pooled backend) never matches a later transaction -> refused',
      inject: settledWorld,
      check: `SELECT set_config('eaglewatch.sa_settled_override', txid_current()::text, false);
        ${refusedWith(upd(S.A, "shift = 'NS'"), SETTLED, '0526', 'stale session-level override')}
        SET eaglewatch.sa_settled_override = '1';
        ${refusedWith(upd(S.A, "shift = 'NS'"), SETTLED, '0526', 'constant override')}`,
      expect: 'pass',
    },
    {
      name: '§2 [F3] an authenticated session cannot make the override work with a plain SET or a stale value (and the role is never the identity: service_role with the same GUC is frozen too)',
      inject: settledWorld,
      check: `${asAuth(X.SA)} SET eaglewatch.sa_settled_override = 'on';
        ${refusedWith(upd(S.A, "status = 'day_off'"), SETTLED, '0526', 'authenticated plain SET')}
        SELECT set_config('eaglewatch.sa_settled_override', txid_current()::text, false);
        ${refusedWith(upd(S.A, "status = 'day_off'"), SETTLED, '0526', 'authenticated stale txid')}
        ${asService} ${refusedWith(upd(S.A, "status = 'day_off'"), SETTLED, '0526', 'service_role stale txid')} ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: '§2 [F3] no function that authenticated / anon can EXECUTE in public sets a GUC by a caller-supplied name (the only way PostgREST could reach the override)',
      check: assert(`NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                       WHERE n.nspname = 'public' AND p.prosrc ILIKE '%set_config%'
                         AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE')))`, 'a session-executable function calls set_config'),
      expect: 'pass',
    },

    // ===== CONTROLS: each named arm goes red without its guard =========================================================
    {
      name: 'CONTROL: the under-lock settled check removed -> the settled Start is INSERTED (red: the §1 settled arm bites on that check)',
      payload: noSettledCheck,
      inject: `${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: refusedIns('start', '2026-05-06T00:00:00Z', SETTLED, '0526', 'settled Start'),
      expectError: 'NOT REFUSED: settled Start',
    },
    {
      name: 'CONTROL: the overnight check removed -> the End closing a settled Start is INSERTED (red: the overnight arm bites on it)',
      payload: noOvernight,
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: refusedIns('end', '2026-05-16T03:00:00Z', SETTLED, '0526', 'overnight End'),
      expectError: 'NOT REFUSED: overnight End',
    },
    {
      name: 'CONTROL [R2-B1]: only the LATEST Start judged (the pre-fix check) -> the End over a settled first Start + stray Start is INSERTED (red: the stray-Start arm bites on judging every Start)',
      payload: latestOnlyOvernight,
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-15T16:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: refusedIns('end', '2026-05-15T17:00:00Z', SETTLED, '0526', 'End closing a settled first Start'),
      expectError: 'NOT REFUSED: End closing a settled first Start',
    },
    {
      name: 'CONTROL [R3-B1]: the pairing window removed (an End pairs with the open Start however old) -> the forgotten May 8 Start blocks a May 20 End (red: the allowed-after-24h arm bites on the window)',
      payload: noPairWindow,
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: asIns('end', '2026-05-20T04:00:00Z'),
      expectError: SETTLED,
    },
    {
      name: 'CONTROL [R3-B1]: the replace rule removed (a Start more than 24h later no longer replaces the open one) -> the End closing a replacing, settled Start is INSERTED (red: the replace arm bites on the rule)',
      payload: noReplaceRule,
      inject: `${insSo(S.D, EX.SA, X.SA, 'start', '2026-05-10T00:00:00Z')} ${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: refusedIns('end', '2026-05-15T17:00:00Z', SETTLED, '0526', 'End closing a replacing settled Start'),
      expectError: 'NOT REFUSED: End closing a replacing settled Start',
    },
    {
      name: 'CONTROL [R3-B1]: the 24h boundary EXCLUDED (the engine includes it) -> the End exactly 24h after a settled Start is INSERTED (red: the boundary arm bites)',
      payload: exclusiveBoundary,
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: refusedIns('end', '2026-05-16T14:00:00Z', SETTLED, '0526', 'End exactly 24h after the settled Start'),
      expectError: 'NOT REFUSED: End exactly 24h after the settled Start',
    },
    {
      name: 'CONTROL: the End branch removed -> an End with no Start is INSERTED',
      payload: noEndBranch,
      check: refusedIns('end', '2026-05-06T10:00:00Z', 'sa_end_start_changed', null, 'End with no Start'),
      expectError: 'NOT REFUSED: End with no Start',
    },
    {
      name: 'CONTROL: the Start branch removed -> a Start over an open Start is INSERTED',
      payload: noStartBranch,
      inject: insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z'),
      check: refusedIns('start', '2026-05-07T00:00:00Z', 'sa_start_already_open', null, 'Start over open Start'),
      expectError: 'NOT REFUSED: Start over open Start',
    },
    {
      name: 'CONTROL: the day-off branch removed -> a day-off over an open Start is INSERTED',
      payload: noDayOffBranch,
      inject: insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z'),
      check: refusedIns('day_off', '2026-05-07T00:00:00Z', 'sa_day_off_open_start', null, 'day-off over open Start'),
      expectError: 'NOT REFUSED: day-off over open Start',
    },
    {
      name: 'CONTROL: the freeze relevance test removed -> a cities-only update of a settled row is REFUSED (red: the free-columns arm bites on the relevance test)',
      payload: noRelevance,
      inject: settledWorld,
      check: `${asSvc(upd(S.A, "cities = ARRAY['Makati']"))}`,
      expectError: SETTLED,
    },
    {
      name: 'CONTROL: the trashed-row purge exemption removed -> a hard DELETE of a trashed settled row is REFUSED',
      payload: noTrashedPurge,
      inject: settledWorld,
      check: `DELETE FROM ${SO_TBL} WHERE id = '${id(S.TRASHED)}';`,
      expectError: SETTLED,
    },
    {
      name: 'CONTROL: only the NEW side of a moved row checked -> a move OUT of a settled period is let through',
      payload: noOldSide,
      inject: settledWorld,
      check: `${asService} ${refusedWith(upd(S.A, "submitted_at = timestamptz '2026-05-20T00:00:00Z'"), SETTLED, '0526', 'move out of the settled period')}`,
      expectError: 'NOT REFUSED: move out of the settled period',
    },
    {
      name: 'CONTROL: only the OLD side of a moved row checked -> a move INTO a settled period is let through',
      payload: noNewSide,
      inject: settledWorld,
      check: `${asService} ${refusedWith(upd(S.M2ROW, "submitted_at = timestamptz '2026-05-10T00:00:00Z'"), SETTLED, '0526', 'move into the settled period')}`,
      expectError: 'NOT REFUSED: move into the settled period',
    },
    {
      name: 'CONTROL: the override disabled -> the current-txid repair is REFUSED (red: the override arm bites)',
      payload: noOverride,
      inject: settledWorld,
      check: `BEGIN; SELECT set_config('eaglewatch.sa_settled_override', txid_current()::text, true); ${upd(S.A, "shift = 'NS'")} COMMIT;`,
      expectError: SETTLED,
    },
    {
      name: 'CONTROL: a LOOSE override (any non-empty value) -> the stale / constant values are let through (red: the stale-txid arm bites)',
      payload: looseOverride,
      inject: settledWorld,
      check: `SET eaglewatch.sa_settled_override = '1';
        ${refusedWith(upd(S.A, "shift = 'NS'"), SETTLED, '0526', 'constant override')}`,
      expectError: 'NOT REFUSED: constant override',
    },
    {
      name: 'CONTROL: the freeze trigger dropped -> the settled row is changed (the fixture-faithful "today" state)',
      inject: `${settledWorld} DROP TRIGGER ${FREEZE} ON ${SO_TBL};`,
      check: `${asSvc(refusedWith(upd(S.A, "shift = 'NS'"), SETTLED, '0526', 'trigger dropped'))}`,
      expectError: 'NOT REFUSED: trigger dropped',
    },

    // ===== born closed / catalog =====================================================================================
    {
      name: 'grants: the helper is STABLE SECURITY INVOKER with a pinned search_path and service_role-only; both trigger functions are SECURITY DEFINER, pinned, closed to PUBLIC / anon / authenticated',
      check: `${assert(`NOT has_function_privilege('authenticated', 'public.${HELPER}(uuid, timestamptz)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.${HELPER}(uuid, timestamptz)', 'EXECUTE') AND has_function_privilege('service_role', 'public.${HELPER}(uuid, timestamptz)', 'EXECUTE')`, 'helper grants wrong')}
        ${assert(`NOT has_function_privilege('authenticated', 'public.${PAIR}(uuid, timestamptz)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.${PAIR}(uuid, timestamptz)', 'EXECUTE') AND has_function_privilege('service_role', 'public.${PAIR}(uuid, timestamptz)', 'EXECUTE') AND (SELECT NOT prosecdef AND provolatile = 's' AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc WHERE oid = 'public.${PAIR}(uuid, timestamptz)'::regprocedure)`, 'pairing helper grants / attributes wrong')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = ANY (ARRAY['public.${HELPER}(uuid, timestamptz)'::regprocedure, 'public.${FN}()'::regprocedure, 'public.${FREEZE_FN}()'::regprocedure]) AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC can EXECUTE')}
        ${[FN, FREEZE_FN].map((f) => `${assert(`NOT has_function_privilege('authenticated', 'public.${f}()', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.${f}()', 'EXECUTE')`, `${f} executable by a session role`)}
        ${assert(`(SELECT prosecdef FROM pg_proc WHERE oid = 'public.${f}()'::regprocedure) AND (SELECT proconfig FROM pg_proc WHERE oid = 'public.${f}()'::regprocedure) @> ARRAY['search_path=public, pg_temp']`, `${f} not DEFINER with pinned search_path`)}`).join('\n        ')}
        ${assert(`(SELECT NOT prosecdef AND provolatile = 's' AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc WHERE oid = 'public.${HELPER}(uuid, timestamptz)'::regprocedure)`, 'helper not STABLE INVOKER pinned')}
        ${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${FREEZE}' AND tgrelid = '${SO_TBL}'::regclass AND tgenabled = 'O' AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 8 = 8 AND tgtype & 16 = 16 AND tgtype & 4 = 0)`, 'freeze trigger not BEFORE UPDATE OR DELETE FOR EACH ROW')}
        ${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${TRG}' AND tgrelid = '${SO_TBL}'::regclass AND tgenabled = 'O' AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4)`, 'insert trigger not BEFORE INSERT FOR EACH ROW')}`,
      expect: 'pass',
    },
    {
      name: 'authenticated cannot call the trigger functions or the helper directly (permission denied)',
      check: `${asAuth(X.SA)} ${refusedWith(`PERFORM public.${FREEZE_FN}();`, `permission denied for function ${FREEZE_FN}`, null, 'freeze fn')}
        ${refusedWith(`PERFORM public.${HELPER}('${id(EX.SA)}', now());`, `permission denied for function ${HELPER}`, null, 'helper')}`,
      expect: 'pass',
    },
    {
      name: 'the migration adds no table privilege and no policy: sa_soundoffs grants for authenticated are unchanged (SELECT, INSERT, UPDATE, DELETE from the fixture)',
      check: assert(`(SELECT array_agg(DISTINCT x.privilege_type::text ORDER BY x.privilege_type::text) FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                      WHERE c.oid = '${SO_TBL}'::regclass AND x.grantee = 'authenticated'::regrole::oid) = ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE']`, 'authenticated grants on sa_soundoffs changed'),
      expect: 'pass',
    },
    ...[
      ['the pairing helper is VOLATILE', `ALTER FUNCTION public.${PAIR}(uuid, timestamptz) VOLATILE;`, 'sa_engine_open_start_at is not STABLE SECURITY INVOKER'],
      ['authenticated can EXECUTE the pairing helper', `GRANT EXECUTE ON FUNCTION public.${PAIR}(uuid, timestamptz) TO authenticated;`, 'sa_engine_open_start_at grants are wrong'],
      ['the helper is VOLATILE', `ALTER FUNCTION public.${HELPER}(uuid, timestamptz) VOLATILE;`, 'sa_manila_period_settled is not STABLE SECURITY INVOKER'],
      ['authenticated can EXECUTE the helper', `GRANT EXECUTE ON FUNCTION public.${HELPER}(uuid, timestamptz) TO authenticated;`, 'sa_manila_period_settled grants are wrong'],
      ['service_role loses the helper', `REVOKE EXECUTE ON FUNCTION public.${HELPER}(uuid, timestamptz) FROM service_role;`, 'sa_manila_period_settled grants are wrong'],
      ['PUBLIC can EXECUTE the helper', `GRANT EXECUTE ON FUNCTION public.${HELPER}(uuid, timestamptz) TO PUBLIC;`, 'sa_manila_period_settled is executable by PUBLIC'],
      ['the insert trigger is dropped', `DROP TRIGGER ${TRG} ON ${SO_TBL};`, 'end-open-start trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW'],
      ['another BEFORE INSERT row trigger sorts ahead of it', `CREATE TRIGGER "0_early" BEFORE INSERT ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();`, 'a BEFORE INSERT row trigger sorts ahead of the SA lock trigger: 0_early'],
      ['the insert function lost the per-SA advisory lock', noLockFn, 'end-open-start function does not take the per-SA advisory lock'],
      ['the freeze trigger is dropped', `DROP TRIGGER ${FREEZE} ON ${SO_TBL};`, 'freeze trigger missing, disabled, or not BEFORE UPDATE OR DELETE FOR EACH ROW'],
      ['the freeze trigger is disabled', `ALTER TABLE ${SO_TBL} DISABLE TRIGGER ${FREEZE};`, 'freeze trigger missing, disabled, or not BEFORE UPDATE OR DELETE FOR EACH ROW'],
      ['the freeze trigger lost its DELETE event', `DROP TRIGGER ${FREEZE} ON ${SO_TBL}; CREATE TRIGGER ${FREEZE} BEFORE UPDATE ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.${FREEZE_FN}();`, 'freeze trigger missing, disabled, or not BEFORE UPDATE OR DELETE FOR EACH ROW'],
      ['another BEFORE UPDATE row trigger sorts ahead of the freeze', `CREATE TRIGGER "0_early_u" BEFORE UPDATE ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();`, 'a BEFORE UPDATE row trigger sorts ahead of the freeze trigger: 0_early_u'],
      ['another BEFORE DELETE row trigger sorts ahead of the freeze', `CREATE TRIGGER "0_early_d" BEFORE DELETE ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();`, 'a BEFORE DELETE row trigger sorts ahead of the freeze trigger: 0_early_d'],
      ['the freeze function is SECURITY INVOKER', `ALTER FUNCTION public.${FREEZE_FN}() SECURITY INVOKER;`, `${FREEZE_FN} is not SECURITY DEFINER with a pinned search_path`],
      ['the freeze function search_path pin is dropped', `ALTER FUNCTION public.${FREEZE_FN}() RESET search_path;`, `${FREEZE_FN} is not SECURITY DEFINER with a pinned search_path`],
      ['authenticated can EXECUTE the freeze function', `GRANT EXECUTE ON FUNCTION public.${FREEZE_FN}() TO authenticated;`, `${FREEZE_FN} is executable by a session role`],
      ['PUBLIC can EXECUTE the freeze function', `GRANT EXECUTE ON FUNCTION public.${FREEZE_FN}() TO PUBLIC;`, `${FREEZE_FN} is executable by PUBLIC`],
      ['the insert function is SECURITY INVOKER', `ALTER FUNCTION public.${FN}() SECURITY INVOKER;`, `${FN} is not SECURITY DEFINER with a pinned search_path`],
    ].map(([what, perturb, want]) => ({
      name: `postcondition bites: ${what} -> re-running the migration's final DO block fails`,
      inject: perturb,
      check: post,
      expectError: want,
    })),

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload run twice leaves ONE insert trigger and ONE freeze trigger, and both guards still work',
      payload: `${payload}\n${payload}`,
      inject: settledWorld,
      check: `${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname IN ('${TRG}', '${FREEZE}') AND tgrelid = '${SO_TBL}'::regclass) = 2`, 'one of each trigger expected after two runs')}
        ${asService} ${refusedWith(upd(S.A, "shift = 'NS'"), SETTLED, '0526', 'frozen after two runs')} ${asPostgres}
        ${refusedIns('start', '2026-05-06T00:00:00Z', SETTLED, '0526', 'settled Start after two runs')}`,
      expect: 'pass',
    },
  ],
}
