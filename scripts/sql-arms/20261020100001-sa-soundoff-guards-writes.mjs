// scripts/sql-arms/20261020100001-sa-soundoff-guards-writes.mjs
// SA sound-off guards, migration D-a part 2 (plan docs/superpowers/plans/2026-10-19-sa-soundoff-guards-plan.md rev 4, section 3):
//   3a edit_sa_soundoff_guarded (+ sa_soundoff_edit_version)   3b retag_sa_soundoff_pair_guarded   3c trash_own_sa_soundoffs_guarded
//   3d the three duplicate-page functions replaced with the per-SA advisory locks (same signatures / return types / grants)
// The world is migrations A + 4a-pr1 (kit.fixture), the PREVIOUS insert-lock trigger, has_admin_tier_role, a minimal guard_soundoffs table and
// the PREVIOUS definitions of the duplicate functions (20260928180000, 20260930150000); the payload is the whole migration D-a (guards + writes:
// the writes call sa_manila_period_settled). The guards themselves are proved by 20261020100001-sa-soundoff-guards.mjs.
// Proves: (1) every status of 3a / 3b / 3c with nothing written on a refusal; self -> Manila rule vs admin tier -> padded rule (the pad-zone
// row); the version covers a cities-only change the window fingerprint ignores and is timezone independent; retag all-or-nothing (a fixture
// trigger skipping one row -> RAISE, the other row unchanged); (2) 3d: every outcome, settled -> RAISE 'sa_settled_window' + codes (copy,
// keep-earliest) / skipped (quick repeats); quick repeats at 500 ids hold one lock per distinct SA; (3) Submit-first races in BOTH orders for
// every function, each with a `noLock` control ("race did not happen") and an under-lock-settled-check control; own Trash vs a Start insert both
// orders [RC3]; retag vs a city rename -> both complete; [F8] a mixed guard + SA id set vs a concurrent SA insert: the SA locks come before any
// guard row lock; (4) born-closed catalog + the postcondition bites; (5) CONTROLS: dropping each advisory lock / the 3c fingerprint check / the
// under-lock settled check per function turns a named arm red.
// NOT proved here: the fixture has no RLS and no PostgREST; the role smoke scripts under scripts/rehearsal cover real roles.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261020100001_sa_soundoff_guards.sql'
const MIG_OLD_LOCK = 'supabase/migrations/20261014140200_sa_soundoff_insert_lock.sql'
const MIG_TIER = 'supabase/migrations/20261012200000_admin_tier_helpers.sql'
const MIG_DUP1 = 'supabase/migrations/20260928180000_soundoff_duplicate_locked_keeper.sql'
const MIG_DUP2 = 'supabase/migrations/20260930150000_soundoff_keep_earliest_delete_rest.sql'
const payload = slice(MIG, '-- BEGIN SOUNDOFF GUARDS', '-- END LOCKED WRITES')
const writes = slice(MIG, '-- BEGIN LOCKED WRITES', '-- END LOCKED WRITES')
const oldLock = slice(MIG_OLD_LOCK, '-- BEGIN INSERT LOCK', '-- END INSERT LOCK')
const tierFn = slice(MIG_TIER, 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role', 'GRANT EXECUTE ON FUNCTION public.has_admin_tier_role')
const dupOld = `${fs.readFileSync(MIG_DUP1, 'utf8')}\n${fs.readFileSync(MIG_DUP2, 'utf8')}`

const SO_TBL = 'public.sa_soundoffs'
const SETTLED = 'sa_settled_window'
const { rowTouchedGate } = kit
const { U, E, P, kv, stash, snap, unchanged, dmc, settle, insSo, waitForS2, s2Gate, raceS1, raceS2, outcome, submitCall, expectStatus, CONTROL } = kit
const sqlTs = (iso) => `timestamptz '${iso}'`

const X = { SA: 31, LINK: 32, INADM: 33 }
const EX = { SA: 121, SB: 122 }
const D = { M1: 521, M2: 523 }
const S = { A: 461, B: 462, C: 463, TRASHED: 464, M2ROW: 465, A2: 466, A3: 467, PAD: 468, PAD2: 469, DO1: 470, DO2: 471, N1: 472, N2: 473, N3: 474 }
const G = { G1: 601, G2: 602, GUARD: 700 }

// Controls are text mutations of ONE function of the payload (inFn throws when the text is missing: never a silent no-op).
const inFn = (name, from, to, label) => inFnOf(payload, name, from, to, label)
const LOCK_UP = /^[ \t]*PERFORM pg_advisory_xact_lock\(hashtext\('sa_payroll_sa:'[^;]*\);/m
const LOCK_LO = /^[ \t]*perform pg_advisory_xact_lock\(hashtext\('sa_payroll_sa:'[^;]*\);/m
const KEPT = '-- lock removed for the control arm (text kept for the prosrc postcondition): pg_advisory_xact_lock(hashtext(\'sa_payroll_sa:\''
const noLockEdit = inFn('edit_sa_soundoff_guarded', LOCK_UP, KEPT, 'noLockEdit')
const noLockRetag = inFn('retag_sa_soundoff_pair_guarded', LOCK_UP, KEPT, 'noLockRetag')
const noLockTrash = inFn('trash_own_sa_soundoffs_guarded', LOCK_UP, KEPT, 'noLockTrash')
const noLockCopy = inFn('soundoff_delete_duplicate_copy', LOCK_LO, KEPT, 'noLockCopy')
const noLockKeep = inFn('soundoff_keep_earliest_delete_rest', LOCK_LO, KEPT, 'noLockKeep')
const noLockQuick = inFn('soundoff_delete_quick_repeats', LOCK_LO, KEPT, 'noLockQuick')
// the settled check removed (the text stays so the postcondition is not what turns the arm red)
const noSettledEdit = inFn('edit_sa_soundoff_guarded', 'v_code := public.sa_manila_period_settled(v_sa, v_row.submitted_at);', 'v_code := NULL; -- sa_manila_period_settled', 'noSettledEdit')
const noSettledEditAdmin = inFn('edit_sa_soundoff_guarded', 'v_codes := public.sa_correction_settled_periods(v_sa, v_ts);', 'v_codes := NULL; -- sa_correction_settled_periods', 'noSettledEditAdmin')
const noSettledRetag = inFn('retag_sa_soundoff_pair_guarded', 'IF v_codes IS NOT NULL THEN', 'IF false AND v_codes IS NOT NULL THEN', 'noSettledRetag')
const noSettledTrash = inFn('trash_own_sa_soundoffs_guarded', 'IF v_codes IS NOT NULL THEN', 'IF false AND v_codes IS NOT NULL THEN', 'noSettledTrash')
const noSettledCopy = inFn('soundoff_delete_duplicate_copy', 'if v_codes is not null then', 'if false and v_codes is not null then', 'noSettledCopy')
const noSettledKeep = inFn('soundoff_keep_earliest_delete_rest', 'if v_codes is not null then', 'if false and v_codes is not null then', 'noSettledKeep')
const noSettledQuick = inFn('soundoff_delete_quick_repeats', 'continue when v_codes is not null;', 'continue when false and v_codes is not null;', 'noSettledQuick')
// R1-B3 / R1-B2: the paired-Start settled check and the interchangeability tests, each turned into "never matches" (the text stays)
const noPairedStartTrash = inFn('trash_own_sa_soundoffs_guarded', "AND e.type = 'end' AND e.deleted_at IS NULL", "AND e.type = 'never' AND e.deleted_at IS NULL", 'noPairedStartTrash')
// R4-B1: the same-instant sibling-End clause turned into "never a sibling" (the text stays)
const noSameInstantTrash = inFn('trash_own_sa_soundoffs_guarded', "AND date_trunc('milliseconds', t.submitted_at) = date_trunc('milliseconds', e.submitted_at)", 'AND false', 'noSameInstantTrash')
// R5-B1: the sibling query's day_off exclusion turned into "always true" (the text stays)
const noSiblingDayOffTrash = inFn('trash_own_sa_soundoffs_guarded', "AND t.status IS DISTINCT FROM 'day_off' AND t.id <> e.id", 'AND true AND t.id <> e.id', 'noSiblingDayOffTrash')
// R5-B1b: the outer row's day_off exclusion turned into "always true" (the text stays)
const noOuterDayOffTrash = inFn('trash_own_sa_soundoffs_guarded', "AND e.status IS DISTINCT FROM 'day_off'", 'AND true', 'noOuterDayOffTrash')
// The engine-pairing helper sa_engine_open_start_at mutated, each rule of buildDutyLedger turned off in turn
const REPLACE_RULE = "ELSIF r.submitted_at - v_at > interval '24 hours' THEN"
const PAIR_WINDOW = "IF v_at IS NOT NULL AND p_at - v_at <= interval '24 hours' THEN"
// R2-B1: every later Start replaces the open one (the pre-fix "latest Start" behaviour; the engine keeps the FIRST of consecutive Starts)
const latestOnlyTrash = inFn('sa_engine_open_start_at', REPLACE_RULE, 'ELSE', 'latestOnlyTrash')
// R3-B1: a Start more than 24h after the open one no longer replaces it
const noReplaceTrash = inFn('sa_engine_open_start_at', REPLACE_RULE, 'ELSIF false THEN', 'noReplaceTrash')
// R3-B1: the End pairs with the open Start however old it is
const noPairWindowTrash = inFn('sa_engine_open_start_at', PAIR_WINDOW, 'IF v_at IS NOT NULL THEN', 'noPairWindowTrash')
// R3-B1: the 24h boundary EXCLUDED (the engine includes it)
const exclusiveBoundaryTrash = inFn('sa_engine_open_start_at', PAIR_WINDOW, "IF v_at IS NOT NULL AND p_at - v_at < interval '24 hours' THEN", 'exclusiveBoundaryTrash')
const NI_FROM = "and o.type = case t.type when 'start' then 'end' else 'start' end"
const noInterchangeCopy = inFn('soundoff_delete_duplicate_copy', NI_FROM, "and o.type = 'never'", 'noInterchangeCopy')
const noInterchangeKeep = inFn('soundoff_keep_earliest_delete_rest', "and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end", "and o.type = 'never'", 'noInterchangeKeep')
// quick repeats carries the test twice (the settled/candidate read and the UPDATE): both are turned off
const noInterchangeQuick = (() => {
  const T = "and o.type = case r.type when 'start' then 'end' when 'end' then 'start' end"
  const once = inFnOf(payload, 'soundoff_delete_quick_repeats', T, "and o.type = 'never'", 'noInterchangeQuick1')
  return inFnOf(once, 'soundoff_delete_quick_repeats', T, "and o.type = 'never'", 'noInterchangeQuick2')
})()
// R2-B2: the interchangeability bounds turned back into the pre-fix STRICT ones (a tied opposite-type row is missed again). The text
// replace takes the first match only, so quick repeats (which carries the test twice) is replaced twice per bound.
const strictBounds = (name, times) => {
  let p = payload
  for (let i = 0; i < times; i++) {
    p = inFnOf(p, name, 'o.submitted_at >= least(', 'o.submitted_at > least(', `strict1 ${name}`)
    p = inFnOf(p, name, 'o.submitted_at <= greatest(', 'o.submitted_at < greatest(', `strict2 ${name}`)
  }
  return p
}
const strictCopy = strictBounds('soundoff_delete_duplicate_copy', 1)
const strictKeep = strictBounds('soundoff_keep_earliest_delete_rest', 1)
const strictQuick = strictBounds('soundoff_delete_quick_repeats', 2)
const noFpTrash = inFn('trash_own_sa_soundoffs_guarded', 'IF public.sa_soundoff_fingerprint(p_sa_id, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN',
  'IF false AND public.sa_soundoff_fingerprint(p_sa_id, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN', 'noFpTrash')
const noOptionRetag = inFn('retag_sa_soundoff_pair_guarded', "PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));",
  "-- option_list lock removed for the control arm: pg_advisory_xact_lock_shared(hashtext('option_list'))", 'noOptionRetag')
// quick repeats: the SA locks MOVED into the SA loop (after the guard rows are locked): the postcondition's textual order check still passes
const lateLockQuick = inFn('soundoff_delete_quick_repeats', 'continue when not (k.sa_id = any (v_sa_ids));',
  "continue when not (k.sa_id = any (v_sa_ids)); perform pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || k.sa_id::text));", 'lateLockQuick')
  .replace(/^[ \t]*perform pg_advisory_xact_lock\(hashtext\('sa_payroll_sa:' \|\| v_sa::text\)\);/m, `    ${KEPT}`)
if (lateLockQuick === payload) throw new Error('control lateLockQuick did not change the payload')
const post = writes.slice(writes.indexOf('DO $post$'), writes.lastIndexOf('-- END LOCKED WRITES'))
if (!post.startsWith('DO $post$') || !post.includes('END $post$;')) throw new Error('postcondition block not found in the locked-writes payload')

const fixture = `${kit.fixture}
${kit.payload}
${oldLock}
${tierFn}
INSERT INTO auth.users VALUES ('${id(X.SA)}'), ('${id(X.LINK)}'), ('${id(X.INADM)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(X.SA)}',    ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(X.LINK)}',  ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(X.INADM)}', ARRAY['admin'], 'inactive');
INSERT INTO public.employees VALUES ('${id(EX.SA)}', '${id(X.SA)}', ARRAY['${id(X.LINK)}'::uuid]), ('${id(EX.SB)}', NULL, ARRAY[]::uuid[]);
ALTER TABLE ${SO_TBL} ADD COLUMN photo_url text;   -- the real table has it; quick repeats rank copies by it
GRANT INSERT, UPDATE, DELETE ON ${SO_TBL} TO authenticated;
GRANT SELECT ON public.arm_kv, public.race_results TO authenticated;
-- the guard table the duplicate functions also read (only the columns they touch)
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, type text NOT NULL, shift text,
  detachment_id uuid, submitted_at timestamptz NOT NULL, photo_url text, latitude float8, longitude float8, deleted_at timestamptz,
  deleted_by uuid, last_edited_by uuid);
GRANT ALL ON public.guard_soundoffs TO service_role;
${dupOld}
`

// ---- SQL helpers -----------------------------------------------------------------------------------------------
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${v}'`)
const act = (u) => (typeof u === 'string' ? `'${u}'` : `'${id(u)}'`)
const idl = (...ns) => ns.map((n) => `'${id(n)}'`).join(', ')
const tsOf = (...ns) => `ARRAY(SELECT s.submitted_at FROM ${SO_TBL} s WHERE s.id IN (${idl(...ns)}))`
const fpOf = (sa, ...ns) => `public.sa_soundoff_fingerprint('${id(sa)}', ${tsOf(...ns)})`
const verOf = (n) => `(SELECT public.sa_soundoff_edit_version(s) FROM ${SO_TBL} s WHERE s.id = '${id(n)}')`
const row = (n, c) => `(SELECT ${c} FROM ${SO_TBL} WHERE id = '${id(n)}')`
const live = (sa = EX.SA) => `(SELECT count(*) FROM ${SO_TBL} WHERE sa_id = '${id(sa)}' AND deleted_at IS NULL)`
const upd = (n, set) => `UPDATE ${SO_TBL} SET ${set} WHERE id = '${id(n)}';`
const sendBack = (n) => `UPDATE public.sa_payroll_dmcs SET submitted_at = NULL, review_status = 'pending' WHERE id = '${id(n)}';`
const asSvc = (sql) => `${asService} ${sql} ${asPostgres}`
const insRow = (type, iso, by = X.SA) =>
  `INSERT INTO ${SO_TBL} (sa_id, submitted_by, status, type, shift, submitted_at) VALUES ('${id(EX.SA)}', '${id(by)}', '${type === 'day_off' ? 'day_off' : 'on_duty'}', '${type}', ${type === 'day_off' ? 'NULL' : "'DS'"}, ${sqlTs(iso)});`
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

// calls (jsonb)
const editCall = (n, o = {}) => `public.edit_sa_soundoff_guarded(${act(o.actor ?? X.SA)}, '${id(n)}', ${o.ver === undefined ? verOf(n) : o.ver}, ${o.fp ?? fpOf(EX.SA, n)}, ${o.ts ?? tsOf(n)}, ` +
  `${lit(o.status === undefined ? 'on_duty' : o.status)}, ${lit(o.type === undefined ? 'start' : o.type)}, ${lit(o.shift === undefined ? 'NS' : o.shift)}, ${o.cities === undefined ? 'NULL' : o.cities === null ? 'NULL' : `ARRAY['${o.cities.join("','")}']::text[]`})`
const retagCall = (a, b, o = {}) => `public.retag_sa_soundoff_pair_guarded(${act(o.actor ?? U.ADMIN)}, '${id(a)}', '${id(b)}', ${o.fp ?? fpOf(EX.SA, a, b)}, ${o.ts ?? tsOf(a, b)})`
const trashCall = (ns, o = {}) => `public.trash_own_sa_soundoffs_guarded(${act(o.actor ?? X.SA)}, '${id(o.sa ?? EX.SA)}', ARRAY[${idl(...ns)}]::uuid[], ${o.fp ?? fpOf(o.sa ?? EX.SA, ...ns)}, ${o.ts ?? tsOf(...ns)})`
const copyCall = (n) => `public.soundoff_delete_duplicate_copy('sa', '${id(n)}', '${id(U.ADMIN)}')`
const keepCall = (keep, dels) => `public.soundoff_keep_earliest_delete_rest('sa', '${id(keep)}', ARRAY[${idl(...dels)}]::uuid[], '${id(U.ADMIN)}')`
const quickCall = (ids) => `(SELECT count(*) FROM public.soundoff_delete_quick_repeats(ARRAY[${ids}]::uuid[], '${id(U.ADMIN)}', 60))`
const run3 = (k, call) => `${asService} INSERT INTO public.arm_results SELECT '${k}', ${call}; ${asPostgres}`
const status = (call) => `(${call})->>'status'`
// a status-returning call that must refuse and write nothing
const refusedStatus = (setup, call, want, detail) => `${setup} ${snap('b')} ${run3('r', call)} ${expectStatus('r', want, detail)} ${unchanged('b', `${want}, but something was written`)}`

// Worlds. Settled world: the SA's May 1-15 DMC is submitted; A (Start 05-06), B (End 05-06 10:00), C (Start 05-08) are live in period 1,
// TRASHED is a trashed Start (05-07), M2ROW a Start 05-20 (period 2, unsettled), PAD a Start 05-16 09:00 PHT (period 2, but inside the padded
// window of period 1: the self rule allows it, the admin rule refuses it).
const rows = `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.B, EX.SA, X.SA, 'end', '2026-05-06T10:00:00Z')}
  ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')} ${insSo(S.TRASHED, EX.SA, X.SA, 'start', '2026-05-07T00:00:00Z', 'DS', 'now()')}
  ${insSo(S.M2ROW, EX.SA, X.SA, 'start', '2026-05-20T00:00:00Z')} ${insSo(S.PAD, EX.SA, X.SA, 'start', '2026-05-16T01:00:00Z')}`
const world = `${rows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`
const pendingWorld = `${rows} ${dmc(D.M1, EX.SA, P.M1a)}`

// R1-B3: Start 15th 23:00 PHT (period 1) + End 16th 01:00 PHT (period 2); the world's open Start C (05-08) is closed by neither
const overnightRows = `${rows} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')}`
// R2-B1: Start 15th 23:00 PHT (N1, period 1) + a stray Start 16th 00:00 PHT (DO2) + End 16th 01:00 PHT (N2); no other rows
const strayRows = `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.DO2, EX.SA, X.SA, 'start', '2026-05-15T16:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')}`
// R3-B1: a forgotten End: a lone Start on May 8 (period 1) with no End; the engine drops it as unpaired once a Start more than 24h later arrives
const forgotten = insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')
// R3-B1: Start May 10 (A2), a Start 15th 23:00 PHT (N1, period 1; more than 24h later: it REPLACES A2) and an End 16th 01:00 PHT (N2)
const replaceRows = `${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-10T00:00:00Z')} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')}`
// R1-B2: the keeper M2ROW is the 08:00 Start of 05-20 PHT; End 12:00, Start 16:00 (second duty), End 20:00; A2 = a true copy of the 08:00 Start 5 s later
const twoDuties = `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-20T04:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-20T08:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-20T12:00:00Z')}`
const twoDutiesCopy = `${twoDuties} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-20T00:00:05Z')}`
// R2-B2: Start 08:00:00 (the keeper M2ROW), End 08:00:20 (N1), Start 08:00:20 (N2, tied with the End), End 09:00 (N3): two duties
const tieRows = `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-20T00:00:20Z')} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-20T00:00:20Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-20T01:00:00Z')}`
const tieQuick = `${asSvc(`INSERT INTO public.arm_results SELECT 'q', coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) FROM public.soundoff_delete_quick_repeats(ARRAY[${idl(S.M2ROW, S.N2)}]::uuid[], '${id(U.ADMIN)}', 60) q;`)}`
const tieQuickCheck = `${tieQuick}
        ${assert(`(SELECT v = '[]'::jsonb FROM public.arm_results WHERE k = 'q') AND ${row(S.N2, 'deleted_at')} IS NULL AND ${row(S.M2ROW, 'deleted_at')} IS NULL`, 'the tied second Start must stay')}`
const notInterchangeable = (call, label) => refusedWith(`PERFORM ${call};`, 'sa_duplicate_not_interchangeable', null, label)

const RESET_A = `type = 'start', status = 'on_duty', shift = 'DS', cities = '{}', deleted_at = NULL, submitted_at = timestamptz '2026-05-20T00:00:00.000100Z', sa_id = '${id(EX.SA)}'`
const status3 = (name, setup, call, want, detail, extra = '') => ({
  name, inject: setup, check: `${snap('b')} ${run3('r', call)} ${expectStatus('r', want, detail)} ${extra}`, expect: 'pass',
})
const refusedArm = (name, setup, call, want, detail) => ({ name, inject: setup, check: refusedStatus('', call, want, detail), expect: 'pass' })

// ---- race plumbing ------------------------------------------------------------------------------------------------
// Submit-first: s1 = Submit of the SA's May 1-15 DMC holding before commit; s2 = the function, which must BLOCK on the advisory lock and then
// see the settled period. Function-first: s1 = the function holding before commit; s2 = Submit, which must block and then submit.
const FREEZE_OFF = 'ALTER TABLE public.sa_soundoffs DISABLE TRIGGER a0_sa_soundoff_settled_freeze;'   // the controls prove the FUNCTION check; the backstop trigger would mask it
const raceFor = ({ key, label, touch, setup, s2call, s1call, refused, effect, mutations }) => {
  const submitFirst = { s1: raceS1(submitCall(D.M1), true), s2: s2call }
  const fnFirst = { s1: s1call, s2: raceS2(submitCall(D.M1)) }
  // the lock-removed control holds NO advisory lock, so s2 gates on the row s1 touched instead
  const fnFirstCtl = { s1: s1call, s2: raceS2(submitCall(D.M1), rowTouchedGate('sa_soundoffs', id(touch))) }
  const arms = [
    {
      name: `RACE (Submit first) ${label}: s1 = Submit holds before commit; s2 = ${label} BLOCKS on the advisory lock, then is refused; nothing is written`,
      inject: setup, race: submitFirst, check: `${outcome('s1', 'submitted')} ${refused.check}`, ...refused.expect,
    },
    {
      name: `RACE (Submit first) CONTROL ${label}: the advisory lock removed -> s2 is never blocked -> race did not happen`,
      payload: mutations.noLock, inject: setup, race: submitFirst, check: outcome('s1', 'submitted'), ...CONTROL,
    },
    {
      name: `RACE (Submit first) CONTROL ${label}: the under-lock settled check removed -> s2 blocks, then WRITES into the submitted period (red: the check, not the lock, refuses it)`,
      payload: mutations.noSettled, inject: `${setup} ${FREEZE_OFF}`, race: submitFirst, check: `${outcome('s1', 'submitted')} ${refused.check}`, expectError: refused.controlError,
    },
    {
      name: `RACE (${label} first): s1 = ${label} holds before commit; s2 = Submit BLOCKS on the advisory lock, then submits and SEES the change`,
      inject: setup, race: fnFirst, check: `${outcome('s2', 'submitted')} ${effect}`, expect: 'pass',
    },
    {
      name: `RACE (${label} first) CONTROL: the advisory lock removed -> Submit is never blocked -> race did not happen`,
      payload: mutations.noLock, inject: setup, race: fnFirstCtl, check: outcome('s2', 'submitted'), ...CONTROL,
    },
  ]
  return arms
}
const ST = (call) => `(${call})->>'status'`
const racesSetup = {
  edit: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${stash('fp', fpOf(EX.SA, S.A))} ${stash('ver', verOf(S.A))}`,
  retag: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.C, EX.SA, X.SA, 'start', '2026-05-08T00:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${stash('fp', fpOf(EX.SA, S.A, S.C))}`,
  trash: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.B, EX.SA, X.SA, 'end', '2026-05-06T10:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${stash('fp', fpOf(EX.SA, S.B))}`,
  copy: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${dmc(D.M1, EX.SA, P.M1a)}`,
  keep: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${insSo(S.A3, EX.SA, X.SA, 'start', '2026-05-06T00:00:40Z')} ${dmc(D.M1, EX.SA, P.M1a)}`,
  quick: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${dmc(D.M1, EX.SA, P.M1a)}`,
}
const editC = editCall(S.A, { ver: kv('ver'), fp: kv('fp') })
const retagC = retagCall(S.A, S.C, { fp: kv('fp') })
const trashC = trashCall([S.B], { fp: kv('fp') })
const raises = (rowId, what) => ({ check: assert(`${row(rowId, 'deleted_at')} IS NULL AND ${row(rowId, 'shift')} = 'DS'`, `race: ${what} was deleted in the submitted period`), expect: { expectError: SETTLED }, controlError: `race: ${what} was deleted in the submitted period` })
const fnFirstTxt = (call) => `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${call}; ${waitForS2(true)} COMMIT;`
const s2Svc = (call) => `${s2Gate} ${asService} INSERT INTO public.race_results SELECT 's2', ${call};`

const raceArms = [
  ...raceFor({ key: 'edit', touch: S.A, label: 'Edit (self)', setup: racesSetup.edit, s2call: s2Svc(ST(editC)), s1call: fnFirstTxt(ST(editC)),
    refused: { check: `${assert(`${row(S.A, 'shift')} = 'DS'`, 'race: the row was edited in the submitted period')} ${outcome('s2', 'submitted_window')}`, expect: { expect: 'pass' }, controlError: 'race: the row was edited in the submitted period' },
    effect: assert(`${row(S.A, 'shift')} = 'NS'`, 'race: the edit must exist'), mutations: { noLock: noLockEdit, noSettled: noSettledEdit } }),
  ...raceFor({ key: 'retag', touch: S.C, label: 'Retag (admin)', setup: racesSetup.retag, s2call: s2Svc(ST(retagC)), s1call: fnFirstTxt(ST(retagC)),
    refused: { check: `${assert(`${row(S.C, 'type')} = 'start'`, 'race: the pair was retagged in the submitted period')} ${outcome('s2', 'submitted_window')}`, expect: { expect: 'pass' }, controlError: 'race: the pair was retagged in the submitted period' },
    effect: assert(`${row(S.C, 'type')} = 'end'`, 'race: the retag must exist'), mutations: { noLock: noLockRetag, noSettled: noSettledRetag } }),
  ...raceFor({ key: 'trash', touch: S.B, label: 'Trash (self)', setup: racesSetup.trash, s2call: s2Svc(ST(trashC)), s1call: fnFirstTxt(ST(trashC)),
    refused: { check: `${assert(`${row(S.B, 'deleted_at')} IS NULL`, 'race: the row was trashed in the submitted period')} ${outcome('s2', 'submitted_window')}`, expect: { expect: 'pass' }, controlError: 'race: the row was trashed in the submitted period' },
    effect: assert(`${row(S.B, 'deleted_at')} IS NOT NULL`, 'race: the trash must exist'), mutations: { noLock: noLockTrash, noSettled: noSettledTrash } }),
  ...raceFor({ key: 'copy', touch: S.A2, label: 'duplicate Delete-this-one', setup: racesSetup.copy, s2call: `${s2Gate} ${asService} SELECT ${copyCall(S.A2)};`, s1call: fnFirstTxt(copyCall(S.A2)),
    refused: raises(S.A2, 'the copy'), effect: assert(`${row(S.A2, 'deleted_at')} IS NOT NULL`, 'race: the copy must be deleted'), mutations: { noLock: noLockCopy, noSettled: noSettledCopy } }),
  ...raceFor({ key: 'keep', touch: S.A2, label: 'Keep-earliest', setup: racesSetup.keep, s2call: `${s2Gate} ${asService} SELECT ${keepCall(S.A, [S.A2, S.A3])};`, s1call: fnFirstTxt(`${keepCall(S.A, [S.A2, S.A3])}->>'status'`),
    refused: raises(S.A3, 'a copy'), effect: assert(`${row(S.A3, 'deleted_at')} IS NOT NULL`, 'race: the copies must be deleted'), mutations: { noLock: noLockKeep, noSettled: noSettledKeep } }),
  ...raceFor({ key: 'quick', touch: S.A2, label: 'Quick repeats', setup: racesSetup.quick, s2call: s2Svc(`${quickCall(idl(S.A, S.A2))}::text`), s1call: fnFirstTxt(`${quickCall(idl(S.A, S.A2))}::text`),
    refused: { check: `${assert(`${row(S.A2, 'deleted_at')} IS NULL`, 'race: a settled SA row was deleted')} ${outcome('s2', '0')}`, expect: { expect: 'pass' }, controlError: 'race: a settled SA row was deleted' },
    effect: assert(`${row(S.A2, 'deleted_at')} IS NOT NULL`, 'race: the quick repeat must be deleted'), mutations: { noLock: noLockQuick, noSettled: noSettledQuick } }),
]

// ---- own Trash vs a Start insert (both orders) [RC3] ----------------------------------------------------------------
// A (Start 05-20) closed by B (End 05-20 10:00), period 2 unsettled. The SA Trashes B (fingerprint taken before the race) while another tab files a new Start.
const rc3 = `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-20T00:00:00Z')} ${insSo(S.B, EX.SA, X.SA, 'end', '2026-05-20T10:00:00Z')} ${stash('fp', fpOf(EX.SA, S.B))}`
const newStart = `${asAuth(X.SA)} ${insRow('start', '2026-05-22T00:00:00Z')}`
const trashFirst = { s1: fnFirstTxt(ST(trashC)), s2: `${s2Gate} ${newStart}` }
const insertFirst = { s1: `BEGIN; ${newStart} ${waitForS2(true)} COMMIT;`, s2: raceS2(ST(trashC)) }

// ---- retag vs a city rename: both complete ---------------------------------------------------------------------------
// The rename (option_list_rename) takes the option_list lock EXCLUSIVE and then UPDATEs cities on the SA's rows; retag holds the per-SA lock and
// waits for option_list (shared). Neither needs what the other holds, so both complete.
const renameRace = (call) => ({
  s1: `BEGIN; ${asService} SELECT pg_advisory_xact_lock(hashtext('option_list')); UPDATE ${SO_TBL} SET cities = ARRAY['Pasig'] WHERE sa_id = '${id(EX.SA)}';
    INSERT INTO public.race_results VALUES ('s1', 'renamed'); ${waitForS2(true)} COMMIT;`,
  s2: raceS2(call),
})

// ---- [F8] mixed guard + SA ids vs a concurrent SA insert --------------------------------------------------------------
// Two guard quick-repeat rows and two SA End rows in the SETTLED period 1 (skipped) plus two SA End rows in period 2 (deleted). s1 = the SA files a Start (holds
// the per-SA lock); s2 = quick repeats over ALL the ids blocks on that lock; s1 then probes a guard row with NOWAIT: it only succeeds when s2 has NOT locked any
// guard row yet, i.e. when the SA locks are taken at the very TOP of the function.
const mixedWorld = `${insSo(S.A, EX.SA, X.SA, 'end', '2026-05-06T00:00:00Z')} ${insSo(S.A2, EX.SA, X.SA, 'end', '2026-05-06T00:00:30Z')}
  ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-20T00:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-20T00:00:30Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}
  INSERT INTO public.guard_soundoffs (id, guard_id, type, shift, submitted_at) VALUES
    ('${id(G.G1)}', '${id(G.GUARD)}', 'start', 'DS', timestamptz '2026-05-20T00:00:00Z'), ('${id(G.G2)}', '${id(G.GUARD)}', 'start', 'DS', timestamptz '2026-05-20T00:00:20Z');`
const mixedIds = idl(G.G1, G.G2, S.A, S.A2, S.N1, S.N2)
const mixedRace = {
  s1: `BEGIN; ${asAuth(X.SA)} ${insRow('start', '2026-05-22T00:00:00Z')} ${waitForS2(true)}
    DO $p$ BEGIN
      PERFORM 1 FROM public.guard_soundoffs WHERE id = '${id(G.G1)}' FOR UPDATE NOWAIT;
      INSERT INTO public.race_results VALUES ('s1', 'probe_got');
    EXCEPTION WHEN lock_not_available THEN
      INSERT INTO public.race_results VALUES ('s1', 'probe_blocked');
    END $p$;
    COMMIT;`,
  s2: `${s2Gate} ${asService} INSERT INTO public.race_results SELECT 's2', ${quickCall(mixedIds)}::text;`,
}

// ---- 500 ids ------------------------------------------------------------------------------------------------------------
const bulk = (sa, n, base) => `INSERT INTO ${SO_TBL} (sa_id, submitted_by, status, type, shift, submitted_at)
  SELECT '${id(sa)}', '${id(X.SA)}', 'on_duty', 'end', 'DS', timestamptz '${base}' + (g * interval '100 milliseconds') FROM generate_series(1, ${n}) g;`
const bulkWorld = `${bulk(EX.SA, 250, '2026-05-20T00:00:00Z')} ${bulk(EX.SB, 250, '2026-05-21T00:00:00Z')}`

// ---- postcondition perturbations ----------------------------------------------------------------------------------------
const fnSig = {
  edit: 'public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[])',
  retag: 'public.retag_sa_soundoff_pair_guarded(uuid, uuid, uuid, text, timestamptz[])',
  trash: 'public.trash_own_sa_soundoffs_guarded(uuid, uuid, uuid[], text, timestamptz[])',
  copy: 'public.soundoff_delete_duplicate_copy(text, uuid, uuid)',
  keep: 'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)',
  quick: 'public.soundoff_delete_quick_repeats(uuid[], uuid, integer)',
  version: 'public.sa_soundoff_edit_version(public.sa_soundoffs)',
  actor: 'public.sa_soundoff_write_actor(uuid, uuid)',
}
const callDenied = {
  edit: `SELECT public.edit_sa_soundoff_guarded('${id(X.SA)}', '${id(S.A)}', 'v', 'f', ARRAY[]::timestamptz[], 'on_duty', 'start', 'DS', NULL);`,
  retag: `SELECT public.retag_sa_soundoff_pair_guarded('${id(U.ADMIN)}', '${id(S.A)}', '${id(S.C)}', 'f', ARRAY[]::timestamptz[]);`,
  trash: `SELECT public.trash_own_sa_soundoffs_guarded('${id(X.SA)}', '${id(EX.SA)}', ARRAY['${id(S.A)}']::uuid[], 'f', ARRAY[]::timestamptz[]);`,
  copy: `SELECT public.soundoff_delete_duplicate_copy('sa', '${id(S.A)}', '${id(U.ADMIN)}');`,
  keep: `SELECT public.soundoff_keep_earliest_delete_rest('sa', '${id(S.A)}', ARRAY[]::uuid[], '${id(U.ADMIN)}');`,
  quick: `SELECT * FROM public.soundoff_delete_quick_repeats(ARRAY[]::uuid[], '${id(U.ADMIN)}', 60);`,
  version: `SELECT public.sa_soundoff_edit_version(NULL::public.sa_soundoffs);`,
  actor: `SELECT public.sa_soundoff_write_actor('${id(X.SA)}', '${id(EX.SA)}');`,
}
const fnName = { edit: 'edit_sa_soundoff_guarded', retag: 'retag_sa_soundoff_pair_guarded', trash: 'trash_own_sa_soundoffs_guarded', copy: 'soundoff_delete_duplicate_copy',
  keep: 'soundoff_keep_earliest_delete_rest', quick: 'soundoff_delete_quick_repeats', version: 'sa_soundoff_edit_version', actor: 'sa_soundoff_write_actor' }

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful ==========================================================================================
    {
      name: 'fixture faithful: BEFORE the migration the previous duplicate functions delete a copy inside a SETTLED period and the new functions do not exist (today\'s code)',
      payload: '',
      inject: `${insSo(S.A, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${asSvc(`SELECT ${copyCall(S.A2)};`)} ${assert(`${row(S.A2, 'deleted_at')} IS NOT NULL`, 'the old function should have deleted the settled copy')}
        ${assert(`to_regprocedure('${fnSig.edit}') IS NULL AND to_regprocedure('${fnSig.retag}') IS NULL AND to_regprocedure('${fnSig.trash}') IS NULL`, 'the new functions must not exist yet')}`,
      expect: 'pass',
    },

    // ===== the version ===============================================================================================
    {
      name: 'version: sa_soundoff_edit_version is the same md5 under SET timezone UTC and Asia/Manila (explicit UTC formatting), on a microsecond row with a deleted_at',
      inject: `INSERT INTO ${SO_TBL} (id, sa_id, submitted_by, status, type, shift, submitted_at, cities, deleted_at) VALUES ('${id(S.A)}', '${id(EX.SA)}', '${id(X.SA)}', 'on_duty', 'start', 'DS', timestamptz '2026-05-20T00:00:00.123456Z', ARRAY['Makati'], timestamptz '2026-05-21T01:02:03.654321Z');`,
      check: `SET timezone = 'UTC'; ${stash('v_utc', verOf(S.A))} SET timezone = 'Asia/Manila'; ${stash('v_mnl', verOf(S.A))} SET timezone = 'America/Los_Angeles'; ${stash('v_la', verOf(S.A))} RESET timezone;
        ${assert(`${kv('v_utc')} = ${kv('v_mnl')} AND ${kv('v_utc')} = ${kv('v_la')} AND length(${kv('v_utc')}) = 32`, 'the version depends on the session time zone')}`,
      expect: 'pass',
    },
    {
      name: 'version: every field the form can change moves it (type, status, shift, cities, NULL cities, a MICROSECOND of submitted_at, deleted_at, sa_id); restoring the row restores it',
      inject: insSo(S.A, EX.SA, X.SA, 'start', '2026-05-20T00:00:00.000100Z'),
      check: `${stash('v0', verOf(S.A))}
        ${[
          ["type = 'end'", 'type'], ["status = 'day_off'", 'status'], ["shift = 'NS'", 'shift'], ["cities = ARRAY['Makati']", 'cities'], ['cities = NULL', 'NULL cities'],
          ["submitted_at = submitted_at + interval '1 microsecond'", 'a microsecond'], ['deleted_at = now()', 'deleted_at'], [`sa_id = '${id(EX.SB)}'`, 'sa_id'],
        ].map(([set, what]) => `${upd(S.A, set)} ${assert(`${verOf(S.A)} <> ${kv('v0')}`, `version unchanged after a change of ${what}`)} ${upd(S.A, RESET_A)}`).join('\n        ')}
        ${assert(`${verOf(S.A)} = ${kv('v0')}`, 'restoring the row must restore the version')}`,
      expect: 'pass',
    },

    // ===== 3a edit ===================================================================================================
    status3('3a edited (self): an SA edits its own unsettled row; before/after images carry the old and new values and cities; last_edited_by = the actor', world,
      editCall(S.M2ROW, { cities: ['Makati', 'Pasig'] }), 'edited', null,
      `${assert(`${row(S.M2ROW, 'shift')} = 'NS' AND ${row(S.M2ROW, 'cities')} = ARRAY['Makati','Pasig'] AND ${row(S.M2ROW, 'last_edited_by')} = '${id(X.SA)}' AND ${row(S.M2ROW, 'updated_at')} IS NOT NULL`, 'the edit must be stored')}
       ${assert(`(SELECT v->'before'->>'shift' = 'DS' AND v->'after'->>'shift' = 'NS' AND v->'before'->'cities' = '[]'::jsonb AND v->'after'->'cities' = '["Makati", "Pasig"]'::jsonb AND jsonb_typeof(v->'windows') = 'array' FROM public.arm_results WHERE k = 'r')`, 'before / after images wrong')}`),
    status3('3a edited via the LINKED login of the SA', world, editCall(S.M2ROW, { actor: X.LINK }), 'edited', null, assert(`${row(S.M2ROW, 'shift')} = 'NS'`, 'the linked login must be able to edit')),
    status3('3a edited (admin tier): admin / super_admin / department_manager edit an unsettled row', world, editCall(S.M2ROW, { actor: U.SUPER, shift: 'DS', type: 'end' }), 'edited', null,
      assert(`${row(S.M2ROW, 'type')} = 'end' AND ${row(S.M2ROW, 'last_edited_by')} = '${id(U.SUPER)}'`, 'the admin edit must be stored')),
    status3('3a edited (a day-off: status day_off, no shift, no cities)', world, editCall(S.M2ROW, { status: 'day_off', type: 'day_off', shift: null, cities: null }), 'edited', null,
      assert(`${row(S.M2ROW, 'type')} = 'day_off' AND ${row(S.M2ROW, 'shift')} IS NULL`, 'the day-off edit must be stored')),
    status3('3a pad zone: SELF may edit a row of period 2 that lies in the padded window of the submitted period 1 (the Manila rule) ...', world, editCall(S.PAD), 'edited', null, assert(`${row(S.PAD, 'shift')} = 'NS'`, 'self pad-zone edit must be stored')),
    refusedArm('... while an ADMIN-tier edit of the very same row is refused with the padded codes', world, editCall(S.PAD, { actor: U.ADMIN }), 'submitted_window', null),
    refusedArm('3a submitted_window (self): a row of a submitted period is refused; nothing written', world, editCall(S.A), 'submitted_window', null),
    {
      name: '3a submitted_window carries the period codes: self -> the row\'s Manila period, admin -> every settled period of the padded windows',
      inject: world,
      check: `${run3('s', editCall(S.A))} ${run3('a', editCall(S.A, { actor: U.ADMIN }))}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 's') AND (SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'a')`, 'the period codes are wrong')}`,
      expect: 'pass',
    },
    refusedArm('3a forbidden: another SA\'s login, a plain guard, an INACTIVE admin and an unknown actor may not edit', pendingWorld, editCall(S.M2ROW, { actor: U.OTHER_SA }), 'forbidden', null),
    refusedArm('3a forbidden (plain guard)', pendingWorld, editCall(S.M2ROW, { actor: U.PLAIN }), 'forbidden', null),
    refusedArm('3a forbidden (inactive admin)', pendingWorld, editCall(S.M2ROW, { actor: X.INADM }), 'forbidden', null),
    refusedArm('3a forbidden (unknown actor)', pendingWorld, editCall(S.M2ROW, { actor: id(999) }), 'forbidden', null),
    {
      name: '3a conflict (version) on a CITIES-ONLY change the window fingerprint cannot see: same fingerprint, different version -> conflict, the other edit is kept',
      inject: `${pendingWorld} ${stash('v0', verOf(S.M2ROW))} ${stash('f0', fpOf(EX.SA, S.M2ROW))} ${asSvc(upd(S.M2ROW, "cities = ARRAY['Taguig']"))}`,
      check: `${assert(`${fpOf(EX.SA, S.M2ROW)} = ${kv('f0')}`, 'fixture: a cities-only change must not move the fingerprint')}
        ${snap('b')} ${run3('r', editCall(S.M2ROW, { ver: kv('v0'), fp: kv('f0') }))} ${expectStatus('r', 'conflict', 'version')} ${unchanged('b', 'a stale-version edit wrote something')}`,
      expect: 'pass',
    },
    refusedArm('3a conflict (fingerprint): another row appeared in the window after the page was read', `${pendingWorld} ${stash('f0', fpOf(EX.SA, S.M2ROW))} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-21T00:00:00Z')}`,
      editCall(S.M2ROW, { fp: kv('f0') }), 'conflict', 'sound-offs changed'),
    refusedArm('3a conflict: an unknown id', pendingWorld, editCall(S.N3, { ver: "'x'", fp: "'x'" }), 'conflict', 'target_missing'),
    refusedArm('3a conflict (trashed row)', pendingWorld, editCall(S.TRASHED), 'conflict', 'trashed'),
    ...[
      ['NULL version', { ver: 'NULL' }, 'version'],
      ['a type that is not start / end / day_off', { type: 'lunch' }, 'shape'],
      ['a status that does not follow the type', { status: 'day_off' }, 'shape'],
      ['a day-off carrying a shift', { type: 'day_off', status: 'day_off', shift: 'DS' }, 'shape'],
      ['a day-off carrying cities', { type: 'day_off', status: 'day_off', shift: null, cities: ['X'] }, 'shape'],
      ['a shift that is not DS / NS', { shift: 'XS' }, 'shape'],
    ].map(([what, o, detail]) => refusedArm(`3a invalid: ${what}`, pendingWorld, editCall(S.M2ROW, o), 'invalid', detail)),
    refusedArm('3a one_day_off: turning a Start into a day-off on a day that already has one -> one_day_off, the row is unchanged',
      `${pendingWorld} ${insSo(S.DO1, EX.SA, X.SA, 'day_off', '2026-05-21T01:00:00Z', null)} ${insSo(S.DO2, EX.SA, X.SA, 'start', '2026-05-21T02:00:00Z')}`,
      editCall(S.DO2, { status: 'day_off', type: 'day_off', shift: null, cities: null }), 'one_day_off', null),
    {
      name: '3a malformed calls RAISE (22023): no actor, no fingerprint',
      inject: pendingWorld,
      check: `${asService} ${refusedWith(`PERFORM public.edit_sa_soundoff_guarded(NULL, '${id(S.M2ROW)}', 'v', 'f', NULL, 'on_duty', 'start', 'DS', NULL);`, 'edit_sa_soundoff_guarded: actor, sound-off and fingerprint are required', null, 'no actor')}
        ${refusedWith(`PERFORM public.edit_sa_soundoff_guarded('${id(U.ADMIN)}', '${id(S.M2ROW)}', 'v', NULL, NULL, 'on_duty', 'start', 'DS', NULL);`, 'edit_sa_soundoff_guarded: actor, sound-off and fingerprint are required', null, 'no fingerprint')} ${asPostgres}`,
      expect: 'pass',
    },

    // ===== 3b retag ==================================================================================================
    {
      name: '3b retagged: effect (second row of the pair becomes End; the first stays Start)',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')}`,
      check: `${run3('r', retagCall(S.M2ROW, S.N1))} ${expectStatus('r', 'retagged')}
        ${assert(`${row(S.M2ROW, 'type')} = 'start' AND ${row(S.N1, 'type')} = 'end' AND ${row(S.N1, 'last_edited_by')} = '${id(U.ADMIN)}' AND ${row(S.N1, 'status')} = 'on_duty'`, 'the retag must be stored')}
        ${assert(`(SELECT jsonb_array_length(v->'before') = 2 AND v->'before'->1->>'type' = 'start' AND v->'after'->1->>'type' = 'end' FROM public.arm_results WHERE k = 'r')`, 'before / after images wrong')}`,
      expect: 'pass',
    },
    refusedArm('3b forbidden: the SA\'s OWN login may not retag (a reviewer tool); neither may a plain guard',
      `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')}`, retagCall(S.M2ROW, S.N1, { actor: X.SA }), 'forbidden', null),
    refusedArm('3b forbidden (plain guard)', `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')}`, retagCall(S.M2ROW, S.N1, { actor: U.PLAIN }), 'forbidden', null),
    refusedArm('3b submitted_window: a pair inside a submitted period is refused (padded rule)', `${world} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-07T00:00:00Z')}`, retagCall(S.A, S.N1), 'submitted_window', null),
    refusedArm('3b invalid: the later row is passed as the first (the start must be earlier)', `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')}`, retagCall(S.N1, S.M2ROW), 'invalid', 'shape'),
    refusedArm('3b invalid: two Ends are NOT a retag', `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-21T00:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-22T00:00:00Z')}`, retagCall(S.N1, S.N2), 'invalid', 'shape'),
    refusedArm('3b invalid: a trashed row', pendingWorld, retagCall(S.M2ROW, S.TRASHED), 'invalid', 'shape'),
    refusedArm('3b invalid: rows of two different SAs', `${pendingWorld} ${insSo(S.N1, EX.SB, X.SA, 'start', '2026-05-21T00:00:00Z')}`, retagCall(S.M2ROW, S.N1, { fp: "'x'" }), 'invalid', 'ids'),
    refusedArm('3b invalid: a missing row', pendingWorld, retagCall(S.M2ROW, S.N3, { fp: "'x'" }), 'invalid', 'ids'),
    refusedArm('3b conflict: a row appeared in the window after the page was read', `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')} ${stash('f0', fpOf(EX.SA, S.M2ROW, S.N1))} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-21T05:00:00Z')}`,
      retagCall(S.M2ROW, S.N1, { fp: kv('f0') }), 'conflict', 'sound-offs changed'),
    {
      name: '3b ATOMIC [G4]: a fixture trigger that skips ONE of the two rows -> the call RAISES and the OTHER row is unchanged too (all or nothing)',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')}
        CREATE FUNCTION public.arm_skip_row() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.id = '${id(S.N1)}' THEN RETURN NULL; END IF; RETURN NEW; END $f$;
        CREATE TRIGGER z_skip BEFORE UPDATE ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.arm_skip_row();
        ${snap('b')}`,
      check: `${asService} ${refusedWith(`PERFORM ${retagCall(S.M2ROW, S.N1)};`, 'retag_sa_soundoff_pair_guarded: retagged 1 of 2 rows, rolled back', null, 'one row skipped')} ${asPostgres}
        ${unchanged('b', 'a half retag survived')}`,
      expect: 'pass',
    },
    {
      name: '3b RACE vs a city rename [option_list]: s1 = rename holds option_list EXCLUSIVE + the SA\'s row locks; s2 = retag blocks on option_list (advisory), then completes after the rename commits (no deadlock)',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')} ${stash('fp', fpOf(EX.SA, S.M2ROW, S.N1))}`,
      race: renameRace(ST(retagCall(S.M2ROW, S.N1, { fp: kv('fp') }))),
      check: `${outcome('s1', 'renamed')} ${outcome('s2', 'retagged')} ${assert(`${row(S.N1, 'type')} = 'end' AND ${row(S.N1, 'cities')} = ARRAY['Pasig']`, 'both the rename and the retag must be stored')}`,
      expect: 'pass',
    },
    {
      name: '3b RACE CONTROL: the option_list lock removed from retag -> s2 waits on a ROW lock, not on option_list -> race did not happen (red: the rename arm bites on that lock)',
      payload: noOptionRetag,
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')} ${stash('fp', fpOf(EX.SA, S.M2ROW, S.N1))}`,
      race: renameRace(ST(retagCall(S.M2ROW, S.N1, { fp: kv('fp') }))),
      check: outcome('s2', 'retagged'),
      ...CONTROL,
    },

    // ===== 3c own Trash ==============================================================================================
    status3('3c trashed (self): the SA trashes two of its own live rows in one call; deleted_by / last_edited_by = the actor; count = 2', pendingWorld, trashCall([S.M2ROW, S.PAD]), 'trashed', null,
      `${assert(`${row(S.M2ROW, 'deleted_at')} IS NOT NULL AND ${row(S.PAD, 'deleted_at')} IS NOT NULL AND ${row(S.M2ROW, 'deleted_by')} = '${id(X.SA)}'`, 'both rows must be trashed')}
       ${assert(`(SELECT (v->>'count')::int = 2 FROM public.arm_results WHERE k = 'r')`, 'count wrong')}`),
    status3('3c trashed via the LINKED login', pendingWorld, trashCall([S.M2ROW], { actor: X.LINK }), 'trashed', null, assert(`${row(S.M2ROW, 'deleted_at')} IS NOT NULL`, 'linked login must be able to trash')),
    refusedArm('3c forbidden: an ADMIN (not the SA\'s own login) uses trash_sa_soundoffs_guarded, not this', pendingWorld, trashCall([S.M2ROW], { actor: U.ADMIN }), 'forbidden', null),
    refusedArm('3c forbidden: another SA\'s login', pendingWorld, trashCall([S.M2ROW], { actor: U.OTHER_SA }), 'forbidden', null),
    refusedArm('3c submitted_window (Manila rule): a row inside a submitted period is refused; the rows of the call are all untouched', `${world}`, trashCall([S.M2ROW, S.A]), 'submitted_window', null),
    status3('3c the first morning of the next period (pad zone of the submitted one) IS trashable by the SA (Manila rule)', world, trashCall([S.PAD]), 'trashed', null, assert(`${row(S.PAD, 'deleted_at')} IS NOT NULL`, 'pad-zone trash must be stored')),
    refusedArm('3c invalid: another SA\'s row (id 351 of the kit world) does not count as matching', pendingWorld, trashCall([S.M2ROW, 351]), 'invalid', 'ids'),
    refusedArm('3c invalid: an already-trashed row', pendingWorld, trashCall([S.M2ROW, S.TRASHED]), 'invalid', 'ids'),
    refusedArm('3c conflict (fingerprint): a Start appeared in the window after the page was read', `${pendingWorld} ${stash('f0', fpOf(EX.SA, S.M2ROW))} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')}`,
      trashCall([S.M2ROW], { fp: kv('f0') }), 'conflict', 'sound-offs changed'),
    {
      name: '3c malformed calls RAISE (22023): 0 ids, 201 ids, duplicate ids, NULL id',
      inject: pendingWorld,
      check: `${asService} ${[
        ["ARRAY[]::uuid[]", '1 to 200 sound-off ids are required'],
        ["(SELECT array_agg(gen_random_uuid()) FROM generate_series(1, 201))", '1 to 200 sound-off ids are required'],
        [`ARRAY['${id(S.M2ROW)}', '${id(S.M2ROW)}']::uuid[]`, 'sound-off ids must be distinct and non-null'],
        [`ARRAY['${id(S.M2ROW)}', NULL]::uuid[]`, 'sound-off ids must be distinct and non-null'],
      ].map(([ids, msg], i) => refusedWith(`PERFORM public.trash_own_sa_soundoffs_guarded('${id(X.SA)}', '${id(EX.SA)}', ${ids}, 'f', ARRAY[]::timestamptz[]);`, `trash_own_sa_soundoffs_guarded: ${msg}`, null, `malformed ${i}`)).join('\n')} ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: '3c ATOMIC: a fixture trigger that skips one of the rows -> the call RAISES, no row is trashed',
      inject: `${pendingWorld}
        CREATE FUNCTION public.arm_skip_row() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.id = '${id(S.PAD)}' THEN RETURN NULL; END IF; RETURN NEW; END $f$;
        CREATE TRIGGER z_skip BEFORE UPDATE ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.arm_skip_row(); ${snap('b')}`,
      check: `${asService} ${refusedWith(`PERFORM ${trashCall([S.M2ROW, S.PAD])};`, 'trash_own_sa_soundoffs_guarded: trashed 1 of 2 rows, rolled back', null, 'one row skipped')} ${asPostgres} ${unchanged('b', 'a partial trash survived')}`,
      expect: 'pass',
    },
    {
      name: '3c RACE [RC3] (Trash first): s1 = the SA trashes the closing End (holds before commit); s2 = a new Start BLOCKS on the lock, then is refused sa_start_already_open (the old Start is open again)',
      inject: rc3, race: trashFirst, check: `${outcome('s1', 'trashed')} ${assert(`${live()} = 1`, 'race: only the open Start may be live')}`, expectError: 'sa_start_already_open',
    },
    {
      name: '3c RACE [RC3] (insert first): s1 = the SA files a new Start (holds before commit); s2 = the Trash BLOCKS on the lock, then is a `conflict` (the fingerprint moved): the End stays, no split duty',
      inject: rc3, race: insertFirst, check: `${outcome('s2', 'conflict')} ${assert(`${row(S.B, 'deleted_at')} IS NULL AND ${live()} = 3`, 'race: the End must stay live and the new Start exist')}`, expect: 'pass',
    },
    {
      name: '3c RACE CONTROL [RC3] (Trash first): the lock removed from the Trash -> the insert is never blocked -> race did not happen',
      payload: noLockTrash, inject: rc3, race: { s1: trashFirst.s1, s2: `${rowTouchedGate('sa_soundoffs', id(S.B))} ${newStart}` }, check: outcome('s1', 'trashed'), ...CONTROL,
    },
    {
      name: '3c RACE CONTROL [RC3] (insert first): the fingerprint check removed from the Trash -> the Trash TRASHES the End after the insert (red: the conflict arm bites on that check)',
      payload: noFpTrash, inject: rc3, race: insertFirst, check: `${outcome('s2', 'conflict')}`, expectError: 'race: s2 must be conflict',
    },

    // ===== 3c overnight End: the paired Start's period [R1-B3] =========================================================
    {
      name: '3c overnight End: Start 15th 23:00 PHT, End 16th 01:00 PHT, first period SUBMITTED -> trashing the End is submitted_window with the Start\'s period code (the End alone is in the unsettled next period); nothing changes',
      inject: `${overnightRows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'r')`, 'the Start period code must be reported')}
        ${unchanged('b', 'the End was trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End: the SAME pair with the first period NOT submitted -> the End is trashed (scope: the paired Start only)',
      inject: `${overnightRows} ${dmc(D.M1, EX.SA, P.M1a)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'trashed')} ${assert(`${row(S.N2, 'deleted_at')} IS NOT NULL`, 'the End must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End: an unrelated live row of the next period does not matter -- a SECOND End whose own Start is unsettled is trashable with the first period submitted',
      inject: `${overnightRows} ${insSo(S.N3, EX.SA, X.SA, 'start', '2026-05-20T00:00:00Z')} ${insSo(S.DO1, EX.SA, X.SA, 'end', '2026-05-20T04:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.DO1]))} ${expectStatus('r', 'trashed')} ${assert(`${row(S.DO1, 'deleted_at')} IS NOT NULL`, 'the unsettled-duty End must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End [R2-B1]: Start 15th 23:00 PHT, a STRAY Start 16th 00:00 PHT, End 16th 01:00 PHT, first period SUBMITTED -> trashing the End is submitted_window with the FIRST Start\'s period code (the engine pairs the first Start); nothing changes',
      inject: `${strayRows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'r')`, 'the first Start period code must be reported')}
        ${unchanged('b', 'the End was trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End [R2-B1]: the SAME stray-Start shape with the first period NOT submitted -> the End is trashed',
      inject: `${strayRows} ${dmc(D.M1, EX.SA, P.M1a)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'trashed')} ${assert(`${row(S.N2, 'deleted_at')} IS NOT NULL`, 'the End must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c CONTROL [R2-B1]: only the LATEST Start judged (the pre-fix check) -> the End over a settled first Start + stray Start IS trashed (red: the stray-Start arm bites on judging every Start)',
      payload: latestOnlyTrash,
      inject: `${strayRows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}`,
      expectError: 'expected submitted_window',
    },
    // R3-B1: which Start an End closes is the duty engine's pairing (24h replace / pair rules), not "every Start with no later End"
    {
      name: '3c overnight End [R3-B1]: a forgotten End on May 8 (settled) + a May 20 Start: trashing the May 20 End is TRASHED (the May 20 Start replaced the old one in the engine)',
      inject: `${forgotten} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-20T00:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-20T04:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N3]))} ${expectStatus('r', 'trashed')} ${assert(`${row(S.N3, 'deleted_at')} IS NOT NULL`, 'the End must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End [R3-B1]: an End MORE than 24h after a settled Start pairs with nothing in the engine -> trashing it is TRASHED',
      inject: `${forgotten} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-20T04:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N3]))} ${expectStatus('r', 'trashed')} ${assert(`${row(S.N3, 'deleted_at')} IS NOT NULL`, 'the End must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End [R3-B1]: the 24h boundary matches the engine -- an End exactly 24h after a settled Start pairs with it (submitted_window), one second later does not (trashed)',
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-16T14:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-16T14:00:01Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N3]))} ${expectStatus('r', 'trashed')} ${assert(`${row(S.N3, 'deleted_at')} IS NOT NULL`, 'the End 24h + 1 s after must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End [R3-B1]: the End exactly 24h after the settled Start (the other half of the boundary) -> submitted_window with the Start\'s period; nothing changes',
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-16T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'r')`, 'the Start period code must be reported')}
        ${unchanged('b', 'the End was trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c overnight End [R3-B1]: Start May 10, a later Start 15th 23:00 PHT (settled; more than 24h later, so it replaces the first), End 16th 01:00 PHT -> the End closes the settled replacing Start -> submitted_window',
      inject: `${replaceRows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'r')`, 'the replacing Start period code must be reported')}
        ${unchanged('b', 'the End was trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c CONTROL [R3-B1]: the pairing window removed -> the End over a forgotten settled Start is submitted_window (red: the trashed-after-24h arm bites on the window)',
      payload: noPairWindowTrash,
      inject: `${forgotten} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-20T04:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N3]))} ${expectStatus('r', 'trashed')}`,
      expectError: 'expected trashed',
    },
    {
      name: '3c CONTROL [R3-B1]: the replace rule removed -> the End closing a settled replacing Start IS trashed (red: the replace arm bites on the rule)',
      payload: noReplaceTrash,
      inject: `${replaceRows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}`,
      expectError: 'expected submitted_window',
    },
    {
      name: '3c CONTROL [R3-B1]: the 24h boundary EXCLUDED -> the End exactly 24h after the settled Start IS trashed (red: the boundary arm bites)',
      payload: exclusiveBoundaryTrash,
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T14:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-16T14:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}`,
      expectError: 'expected submitted_window',
    },
    {
      name: '3c CONTROL: the paired-Start check removed -> the overnight End IS trashed (red: the submitted_window arm bites on that check)',
      payload: noPairedStartTrash,
      inject: `${overnightRows} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}`,
      expectError: 'expected submitted_window',
    },

    // R4-B1: two live Ends of one SA at the same instant. The engine pairs only the first (which one is loader-dependent), so a sibling that
    // stays keeps the settled duty closed; refuse only when the trash removes every live End at that instant.
    {
      name: '3c tied Ends [R4-B1]: Start 15th 23:00 PHT (settled) + TWO live Ends at the same instant -> trashing ONE is trashed (the sibling keeps the duty closed)',
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'trashed')}
        ${assert(`${row(S.N2, 'deleted_at')} IS NOT NULL AND ${row(S.N3, 'deleted_at')} IS NULL AND ${row(S.N1, 'deleted_at')} IS NULL`, 'only the named End must be trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c tied Ends [R4-B1]: the SAME pair, trashing BOTH Ends of the instant -> submitted_window with the Start\'s period code; nothing changes',
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N2, S.N3]))} ${expectStatus('r', 'submitted_window')}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'r')`, 'the Start period code must be reported')}
        ${unchanged('b', 'a tied End was trashed')}`,
      expect: 'pass',
    },
    {
      name: '3c CONTROL [R4-B1]: the same-instant sibling clause removed -> trashing ONE of two tied Ends is submitted_window (red: the trashed arm bites on the clause)',
      payload: noSameInstantTrash,
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'trashed')}`,
      expectError: 'expected trashed',
    },

    // R5-B1: a retained type='end' status='day_off' row is dropped by the engine before pairing (duty-ledger.ts, sa_engine_open_start_at), so it
    // is NOT a surviving sibling End: trashing the one real End of the instant reopens the settled duty.
    {
      name: '3c tied Ends [R5-B1]: the same-instant sibling is a day_off-status End (the engine drops it) -> trashing the real End is submitted_window with the Start\'s period code; nothing changes',
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} UPDATE public.sa_soundoffs SET status = 'day_off' WHERE id = '${id(S.N3)}'; ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}
        ${assert(`(SELECT v->'periods' = '["0526"]'::jsonb FROM public.arm_results WHERE k = 'r')`, 'the Start period code must be reported')}
        ${unchanged('b', 'a day_off-status sibling End must not count as a surviving End')}`,
      expect: 'pass',
    },

    {
      name: '3c CONTROL [R5-B1]: the sibling day_off exclusion removed -> trashing the real End beside a day_off-status End is trashed (red: the R5-B1 arm bites on the clause)',
      payload: noSiblingDayOffTrash,
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T17:00:00Z')} UPDATE public.sa_soundoffs SET status = 'day_off' WHERE id = '${id(S.N3)}'; ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N2]))} ${expectStatus('r', 'submitted_window')}`,
      expectError: 'expected submitted_window',
    },

    // R5-B1b: the outer row. A type='end' status='day_off' row is dropped by the engine before pairing, so trashing it never reopens a duty and the
    // overnight rule must not refuse it. Its own PHT day (16th 02:00) is in the unsettled second period, so step 6 passes and only §6b could refuse;
    // the Start (15th 23:00 PHT, period 0526) is settled and the live on-duty End after it pairs it.
    {
      name: '3c day_off-status End [R5-B1b]: trashing ONLY the day_off End row (engine-invisible; its own day is unsettled) is trashed, not submitted_window',
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T18:00:00Z')} UPDATE public.sa_soundoffs SET status = 'day_off' WHERE id = '${id(S.N3)}'; ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T19:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)} ${snap('b')}`,
      check: `${run3('r', trashCall([S.N3]))} ${expectStatus('r', 'trashed')}
        ${assert(`${row(S.N3, 'deleted_at')} IS NOT NULL AND ${row(S.N2, 'deleted_at')} IS NULL AND ${row(S.N1, 'deleted_at')} IS NULL`, 'only the day_off End must be trashed')}`,
      expect: 'pass',
    },

    {
      name: '3c CONTROL [R5-B1b]: the outer-row day_off exclusion removed -> trashing the day_off End is submitted_window (red: the R5-B1b arm bites on the clause)',
      payload: noOuterDayOffTrash,
      inject: `${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-15T15:00:00Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-15T18:00:00Z')} UPDATE public.sa_soundoffs SET status = 'day_off' WHERE id = '${id(S.N3)}'; ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-15T19:00:00Z')} ${dmc(D.M1, EX.SA, P.M1a)} ${settle(D.M1)}`,
      check: `${run3('r', trashCall([S.N3]))} ${expectStatus('r', 'trashed')}`,
      expectError: 'expected trashed',
    },

    // ===== 3d the duplicate-page functions ===========================================================================
    {
      name: '3d copy: deleted (unsettled), last_copy, not_found (missing and trashed) -- the same return values as before',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-21T00:00:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-21T00:00:30Z')} ${insSo(S.N3, EX.SA, X.SA, 'end', '2026-05-22T00:00:00Z')}`,
      check: `${asSvc(`INSERT INTO public.arm_results SELECT 'c1', to_jsonb(${copyCall(S.N2)}); INSERT INTO public.arm_results SELECT 'c2', to_jsonb(${copyCall(S.N1)}); INSERT INTO public.arm_results SELECT 'c3', to_jsonb(${copyCall(S.TRASHED)}); INSERT INTO public.arm_results SELECT 'c4', to_jsonb(${copyCall(S.N3)});`)}
        ${assert(`(SELECT v FROM public.arm_results WHERE k = 'c1') = '"deleted"'::jsonb AND (SELECT v FROM public.arm_results WHERE k = 'c2') = '"last_copy"'::jsonb AND (SELECT v FROM public.arm_results WHERE k = 'c3') = '"not_found"'::jsonb AND (SELECT v FROM public.arm_results WHERE k = 'c4') = '"last_copy"'::jsonb`, 'copy outcomes wrong')}
        ${assert(`${row(S.N2, 'deleted_at')} IS NOT NULL AND ${row(S.N2, 'deleted_by')} = '${id(U.ADMIN)}' AND ${row(S.N1, 'deleted_at')} IS NULL`, 'copy: only the copy may be deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d copy: a copy inside a SETTLED period -> RAISE sa_settled_window, DETAIL = the code; a copy in the PADDED zone of the submitted period too; nothing deleted',
      inject: `${world} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${insSo(S.PAD2, EX.SA, X.SA, 'start', '2026-05-16T01:00:30Z')} ${snap('b')}`,
      check: `${asService} ${refusedWith(`PERFORM ${copyCall(S.A2)};`, SETTLED, '0526', 'settled copy')} ${refusedWith(`PERFORM ${copyCall(S.PAD2)};`, SETTLED, '0526', 'pad-zone copy')} ${asPostgres} ${unchanged('b', 'a settled copy was deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d copy: the GUARD branch is unchanged (guard rows delete; a settled SA period does not matter to guards)',
      inject: `${world} INSERT INTO public.guard_soundoffs (id, guard_id, type, shift, submitted_at) VALUES ('${id(G.G1)}', '${id(G.GUARD)}', 'start', 'DS', timestamptz '2026-05-06T00:00:00Z'), ('${id(G.G2)}', '${id(G.GUARD)}', 'start', 'DS', timestamptz '2026-05-06T00:00:20Z');`,
      check: `${asSvc(`INSERT INTO public.arm_results SELECT 'g', to_jsonb(public.soundoff_delete_duplicate_copy('guard', '${id(G.G2)}', '${id(U.ADMIN)}'));`)}
        ${assert(`(SELECT v FROM public.arm_results WHERE k = 'g') = '"deleted"'::jsonb AND (SELECT deleted_at IS NOT NULL FROM public.guard_soundoffs WHERE id = '${id(G.G2)}')`, 'the guard copy must be deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d keep-earliest: ok deletes the copies it was shown and returns the same jsonb shape; an admin-EDITED copy is skipped (listed) as before',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-20T00:00:20Z')} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-20T00:00:40Z')} ${insSo(S.N3, EX.SA, X.SA, 'start', '2026-05-20T00:01:00Z')}
        ${upd(S.N3, `last_edited_by = '${id(U.ADMIN)}'`)}`,
      check: `${run3('k', keepCall(S.M2ROW, [S.N1, S.N2, S.N3]))} ${expectStatus('k', 'ok')}
        ${assert(`(SELECT v->'deleted_ids' @> to_jsonb(ARRAY['${id(S.N1)}', '${id(S.N2)}']) AND jsonb_array_length(v->'deleted_ids') = 2 AND v->'skipped_edited_ids' = to_jsonb(ARRAY['${id(S.N3)}']) AND v->>'kept_id' = '${id(S.M2ROW)}' FROM public.arm_results WHERE k = 'k')`, 'keep-earliest shape wrong')}
        ${assert(`${row(S.N3, 'deleted_at')} IS NULL AND ${row(S.M2ROW, 'deleted_at')} IS NULL`, 'the edited copy and the keeper must stay')}`,
      expect: 'pass',
    },
    {
      name: '3d keep-earliest: changed (the keeper is not the earliest) and not_found keep their statuses',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'start', '2026-05-20T00:00:20Z')}`,
      check: `${run3('k1', keepCall(S.N1, [S.M2ROW]))} ${expectStatus('k1', 'changed')} ${run3('k2', keepCall(S.TRASHED, [S.M2ROW]))} ${expectStatus('k2', 'not_found')}`,
      expect: 'pass',
    },
    {
      name: '3d keep-earliest: copies inside a SETTLED period -> RAISE sa_settled_window (DETAIL code), nothing deleted; but NOTHING to delete (only an edited copy listed) does not raise',
      inject: `${world} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${insSo(S.A3, EX.SA, X.SA, 'start', '2026-05-06T00:00:40Z')} ${upd(S.A3, `last_edited_by = '${id(U.ADMIN)}'`)} ${snap('b')}`,
      check: `${asService} ${refusedWith(`PERFORM ${keepCall(S.A, [S.A2, S.A3])};`, SETTLED, '0526', 'settled keep-earliest')} ${asPostgres}
        ${unchanged('b', 'a settled copy was deleted')}
        ${run3('k', keepCall(S.A, [S.A3]))} ${expectStatus('k', 'ok')} ${unchanged('b', 'the edited-only call must write nothing')}`,
      expect: 'pass',
    },
    {
      name: '3d quick repeats: an unsettled SA pair is deleted (one row returned: source sa, the copy, the keeper); a SETTLED SA\'s pair is SKIPPED (not deleted, not returned)',
      inject: `${world} ${insSo(S.A2, EX.SA, X.SA, 'start', '2026-05-06T00:00:30Z')} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-20T00:10:00Z')} ${insSo(S.N2, EX.SA, X.SA, 'end', '2026-05-20T00:10:30Z')}`,
      check: `${asSvc(`INSERT INTO public.arm_results SELECT 'q', coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) FROM public.soundoff_delete_quick_repeats(ARRAY[${idl(S.A, S.A2, S.N1, S.N2)}]::uuid[], '${id(U.ADMIN)}', 60) q;`)}
        ${assert(`(SELECT jsonb_array_length(v) = 1 AND v->0->>'source' = 'sa' AND v->0->>'deleted_id' = '${id(S.N2)}' AND v->0->>'kept_id' = '${id(S.N1)}' FROM public.arm_results WHERE k = 'q')`, 'quick-repeat result shape wrong')}
        ${assert(`${row(S.A, 'deleted_at')} IS NULL AND ${row(S.A2, 'deleted_at')} IS NULL AND ${row(S.N2, 'deleted_at')} IS NOT NULL AND ${row(S.N1, 'deleted_at')} IS NULL`, 'settled rows skipped, unsettled copy deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d copy [R1-B2]: Start 08:00 / End 12:00 / Start 16:00 / End 20:00 -- deleting the 16:00 Start "as a duplicate" of 08:00 (or the 08:00 Start, or the 20:00 End) RAISES sa_duplicate_not_interchangeable; nothing deleted',
      inject: `${twoDuties} ${snap('b')}`,
      check: `${asService} ${notInterchangeable(copyCall(S.N2), 'second Start')} ${notInterchangeable(copyCall(S.M2ROW), 'first Start')} ${notInterchangeable(copyCall(S.N3), 'second End')} ${asPostgres} ${unchanged('b', 'a real duty row was deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d copy [R1-B2]: a TRUE copy (08:00:05) deletes; the original 08:00 Start can then not be deleted (its only stand-in is the 16:00 Start across the End); the 16:00 Start is still refused while the copy exists',
      inject: twoDutiesCopy,
      check: `${asService} ${notInterchangeable(copyCall(S.N2), 'second Start with a true copy present')} ${asPostgres}
        ${run3('c1', `to_jsonb(${copyCall(S.A2)})`)} ${assert(`(SELECT v = '"deleted"'::jsonb FROM public.arm_results WHERE k = 'c1') AND ${row(S.A2, 'deleted_at')} IS NOT NULL`, 'the true copy must be deleted')}
        ${asService} ${notInterchangeable(copyCall(S.M2ROW), 'the original once the copy is gone')} ${asPostgres}
        ${assert(`${row(S.M2ROW, 'deleted_at')} IS NULL AND ${row(S.N2, 'deleted_at')} IS NULL`, 'the real duties must stay')}`,
      expect: 'pass',
    },
    {
      name: '3d copy [R1-B2]: the ORIGINAL 08:00 Start is deletable while its true copy stands in (no End between them)',
      inject: twoDutiesCopy,
      check: `${run3('c1', `to_jsonb(${copyCall(S.M2ROW)})`)} ${assert(`(SELECT v = '"deleted"'::jsonb FROM public.arm_results WHERE k = 'c1') AND ${row(S.M2ROW, 'deleted_at')} IS NOT NULL AND ${row(S.A2, 'deleted_at')} IS NULL`, 'the original must be deleted, the copy kept')}`,
      expect: 'pass',
    },
    {
      name: '3d copy [R1-B2] CONTROL: the interchangeability test removed -> the 16:00 Start is DELETED (red: the refusal arm bites on that test)',
      payload: noInterchangeCopy,
      inject: twoDuties,
      check: `${asService} ${notInterchangeable(copyCall(S.N2), 'second Start')} ${asPostgres}`,
      expectError: 'NOT REFUSED',
    },
    {
      name: '3d keep-earliest [R1-B2]: keeper 08:00, delete [08:00:05 copy, 16:00 Start] -> the copy goes, the 16:00 Start is SKIPPED and reported in skipped_not_interchangeable_ids',
      inject: twoDutiesCopy,
      check: `${run3('k', keepCall(S.M2ROW, [S.A2, S.N2]))} ${expectStatus('k', 'ok')}
        ${assert(`(SELECT v->'deleted_ids' = to_jsonb(ARRAY['${id(S.A2)}']) AND v->'skipped_not_interchangeable_ids' = to_jsonb(ARRAY['${id(S.N2)}']) AND v->'skipped_edited_ids' = '[]'::jsonb FROM public.arm_results WHERE k = 'k')`, 'keep-earliest result wrong')}
        ${assert(`${row(S.A2, 'deleted_at')} IS NOT NULL AND ${row(S.N2, 'deleted_at')} IS NULL AND ${row(S.M2ROW, 'deleted_at')} IS NULL`, 'only the true copy may be deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d keep-earliest [R1-B2] CONTROL: the interchangeability test removed -> the 16:00 Start is DELETED (red: the skip arm bites on that test)',
      payload: noInterchangeKeep,
      inject: twoDutiesCopy,
      check: `${run3('k', keepCall(S.M2ROW, [S.A2, S.N2]))} ${assert(`${row(S.N2, 'deleted_at')} IS NULL`, 'the second duty Start must stay')}`,
      expectError: 'the second duty Start must stay',
    },
    {
      name: '3d quick repeats [R1-B2]: Start 08:00:00 / End 08:00:20 / Start 08:00:40 (inside the gap) -> the second Start is NOT a repeat: skipped, not deleted, not returned',
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-20T00:00:20Z')} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-20T00:00:40Z')}`,
      check: `${asSvc(`INSERT INTO public.arm_results SELECT 'q', coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb) FROM public.soundoff_delete_quick_repeats(ARRAY[${idl(S.M2ROW, S.N2)}]::uuid[], '${id(U.ADMIN)}', 60) q;`)}
        ${assert(`(SELECT v = '[]'::jsonb FROM public.arm_results WHERE k = 'q') AND ${row(S.N2, 'deleted_at')} IS NULL AND ${row(S.M2ROW, 'deleted_at')} IS NULL`, 'nothing may be deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d quick repeats [R1-B2] CONTROL: the interchangeability test removed -> the second Start is DELETED (red: the skip arm bites on that test)',
      payload: noInterchangeQuick,
      inject: `${pendingWorld} ${insSo(S.N1, EX.SA, X.SA, 'end', '2026-05-20T00:00:20Z')} ${insSo(S.N2, EX.SA, X.SA, 'start', '2026-05-20T00:00:40Z')}`,
      check: `${asSvc(`SELECT count(*) FROM public.soundoff_delete_quick_repeats(ARRAY[${idl(S.M2ROW, S.N2)}]::uuid[], '${id(U.ADMIN)}', 60);`)}
        ${assert(`${row(S.N2, 'deleted_at')} IS NULL`, 'the second Start must stay')}`,
      expectError: 'the second Start must stay',
    },
    // ===== 3d [R2-B2] a tied opposite-type row sits between two compared rows =========================================
    {
      name: '3d quick repeats [R2-B2]: Start 08:00:00 / End 08:00:20 / Start 08:00:20 / End 09:00, ids [08:00:00 Start, 08:00:20 Start], 60 s -> nothing deleted, nothing returned (the End tied with the second Start sits between them)',
      inject: tieRows,
      check: tieQuickCheck,
      expect: 'pass',
    },
    {
      name: '3d quick repeats [R2-B2] CONTROL: the bounds back to strict -> the tied second Start is DELETED (red: the tie arm bites on the inclusive bounds)',
      payload: strictQuick,
      inject: tieRows,
      check: tieQuickCheck,
      expectError: 'the tied second Start must stay',
    },
    {
      name: '3d quick repeats [R2-B2] CONTROL: the interchangeability test removed -> the tied second Start is DELETED (red: the tie arm bites on that test)',
      payload: noInterchangeQuick,
      inject: tieRows,
      check: tieQuickCheck,
      expectError: 'the tied second Start must stay',
    },
    {
      name: '3d copy [R2-B2]: the same tie shape -> deleting the 08:00:20 Start "as a duplicate" of 08:00:00 (or the 08:00:00 Start) RAISES sa_duplicate_not_interchangeable; nothing deleted',
      inject: `${tieRows} ${snap('b')}`,
      check: `${asService} ${notInterchangeable(copyCall(S.N2), 'tied second Start')} ${notInterchangeable(copyCall(S.M2ROW), 'first Start')} ${asPostgres} ${unchanged('b', 'a real duty row was deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d copy [R2-B2] CONTROL: the bounds back to strict -> the tied second Start is DELETED (red: the tie arm bites on the inclusive bounds)',
      payload: strictCopy,
      inject: tieRows,
      check: `${asService} ${notInterchangeable(copyCall(S.N2), 'tied second Start')} ${asPostgres}`,
      expectError: 'NOT REFUSED',
    },
    {
      name: '3d copy [R2-B2] CONTROL: the interchangeability test removed -> the tied second Start is DELETED (red: the tie arm bites on that test)',
      payload: noInterchangeCopy,
      inject: tieRows,
      check: `${asService} ${notInterchangeable(copyCall(S.N2), 'tied second Start')} ${asPostgres}`,
      expectError: 'NOT REFUSED',
    },
    {
      name: '3d keep-earliest [R2-B2]: keeper 08:00:00, delete [08:00:20 Start] with an End tied at 08:00:20 -> nothing deleted, the Start is SKIPPED and reported in skipped_not_interchangeable_ids',
      inject: tieRows,
      check: `${run3('k', keepCall(S.M2ROW, [S.N2]))} ${expectStatus('k', 'ok')}
        ${assert(`(SELECT v->'deleted_ids' = '[]'::jsonb AND v->'skipped_not_interchangeable_ids' = to_jsonb(ARRAY['${id(S.N2)}']) FROM public.arm_results WHERE k = 'k')`, 'keep-earliest result wrong')}
        ${assert(`${row(S.N2, 'deleted_at')} IS NULL AND ${row(S.M2ROW, 'deleted_at')} IS NULL`, 'nothing may be deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d keep-earliest [R2-B2] CONTROL: the bounds back to strict -> the tied second Start is DELETED (red: the tie arm bites on the inclusive bounds)',
      payload: strictKeep,
      inject: tieRows,
      check: `${run3('k', keepCall(S.M2ROW, [S.N2]))} ${assert(`${row(S.N2, 'deleted_at')} IS NULL`, 'the tied second Start must stay')}`,
      expectError: 'the tied second Start must stay',
    },
    {
      name: '3d keep-earliest [R2-B2] CONTROL: the interchangeability test removed -> the tied second Start is DELETED (red: the tie arm bites on that test)',
      payload: noInterchangeKeep,
      inject: tieRows,
      check: `${run3('k', keepCall(S.M2ROW, [S.N2]))} ${assert(`${row(S.N2, 'deleted_at')} IS NULL`, 'the tied second Start must stay')}`,
      expectError: 'the tied second Start must stay',
    },
    {
      name: '3d quick repeats: guard + SA ids in ONE call both delete (unchanged behaviour for guards)',
      inject: `${mixedWorld} ${sendBack(D.M1)}`,
      check: `${asSvc(`INSERT INTO public.arm_results SELECT 'q', ${quickCall(mixedIds)}::text::jsonb;`)}
        ${assert(`(SELECT v = '3'::jsonb FROM public.arm_results WHERE k = 'q')`, 'expected 3 deleted rows after the send-back (one guard copy, one pair in each SA period)')}`,
      expect: 'pass',
    },
    {
      name: '3d quick repeats at 500 ids over 2 SAs: ONE advisory lock per distinct SA (2), not per id; every copy beyond the keeper deleted',
      inject: bulkWorld,
      check: `BEGIN; ${asService}
        INSERT INTO public.arm_results SELECT 'n', to_jsonb((SELECT count(*) FROM public.soundoff_delete_quick_repeats((SELECT array_agg(id) FROM ${SO_TBL} WHERE sa_id IN ('${id(EX.SA)}', '${id(EX.SB)}')), '${id(U.ADMIN)}', 60)));
        INSERT INTO public.arm_results SELECT 'locks', to_jsonb(count(*)) FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted;
        INSERT INTO public.arm_results SELECT 'ids', to_jsonb(cardinality((SELECT array_agg(id) FROM ${SO_TBL} WHERE sa_id IN ('${id(EX.SA)}', '${id(EX.SB)}'))));
        COMMIT; ${asPostgres}
        ${assert(`(SELECT v = '500'::jsonb FROM public.arm_results WHERE k = 'ids') AND (SELECT v = '2'::jsonb FROM public.arm_results WHERE k = 'locks') AND (SELECT v = '498'::jsonb FROM public.arm_results WHERE k = 'n')`, 'lock count / deleted count wrong at 500 ids')}`,
      expect: 'pass',
    },
    {
      name: '3d [F8] RACE: quick repeats over a MIXED guard + SA id set vs a concurrent SA insert -> no deadlock; the SA lock is taken BEFORE any guard row lock (the probe gets the guard row), settled SA rows skipped, the rest deleted',
      inject: mixedWorld, race: mixedRace,
      check: `${outcome('s1', 'probe_got')} ${outcome('s2', '2')} ${assert(`${row(S.A, 'deleted_at')} IS NULL AND ${row(S.A2, 'deleted_at')} IS NULL AND ${row(S.N2, 'deleted_at')} IS NOT NULL AND (SELECT deleted_at IS NOT NULL FROM public.guard_soundoffs WHERE id = '${id(G.G2)}')`, 'settled skipped, unsettled + guard deleted')}`,
      expect: 'pass',
    },
    {
      name: '3d [F8] RACE CONTROL: the SA locks moved into the SA loop (after the guard rows are locked) -> the probe FAILS (red: the mixed-set arm bites on the lock position)',
      payload: lateLockQuick, inject: mixedWorld, race: mixedRace, check: outcome('s1', 'probe_got'), expectError: 'race: s1 must be probe_got', alsoExpect: 'race: ',
    },

    // ===== Submit races, every function, both orders (generated) ======================================================
    ...raceArms,

    // ===== born closed / catalog ======================================================================================
    ...Object.keys(fnSig).map((k) => ({
      name: `grants: ${fnName[k]} -- service_role yes; authenticated, anon, PUBLIC no; SECURITY INVOKER with a pinned search_path`,
      check: `${assert(`has_function_privilege('service_role', '${fnSig[k]}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
        ${assert(`NOT has_function_privilege('authenticated', '${fnSig[k]}', 'EXECUTE') AND NOT has_function_privilege('anon', '${fnSig[k]}', 'EXECUTE')`, 'a session role has EXECUTE')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${fnSig[k]}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}
        ${assert(`(SELECT NOT prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc WHERE oid = '${fnSig[k]}'::regprocedure)`, 'not INVOKER with a pinned search_path')}`,
      expect: 'pass',
    })),
    ...['authenticated', 'anon'].flatMap((who) => Object.keys(callDenied).map((k) => ({
      name: `${who} cannot EXECUTE ${fnName[k]} (permission denied)`,
      check: `${who === 'anon' ? 'RESET ROLE; SET ROLE anon;' : asAuth(X.SA)} ${callDenied[k]}`,
      expectError: `permission denied for function ${fnName[k]}`,
    }))),
    {
      name: '3d the replaced duplicate functions keep their signatures, return types and grants (service_role only), and the guard / app callers still see `text` / `jsonb` / TABLE(source, deleted_id, kept_id)',
      check: `${assert(`pg_get_function_result('${fnSig.copy}'::regprocedure) = 'text' AND pg_get_function_result('${fnSig.keep}'::regprocedure) = 'jsonb' AND pg_get_function_result('${fnSig.quick}'::regprocedure) = 'TABLE(source text, deleted_id uuid, kept_id uuid)'`, 'return types changed')}
        ${assert(`(SELECT count(*) FROM pg_proc WHERE proname IN ('soundoff_delete_duplicate_copy', 'soundoff_keep_earliest_delete_rest', 'soundoff_delete_quick_repeats')) = 3`, 'an overload appeared')}`,
      expect: 'pass',
    },
    {
      name: 'trigger order: the freeze still sorts first for UPDATE and DELETE and the insert lock trigger first for INSERT after the whole payload (the locked writes add no trigger)',
      check: assert(`(SELECT t.tgname FROM pg_trigger t WHERE t.tgrelid = '${SO_TBL}'::regclass AND NOT t.tgisinternal AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2 AND t.tgtype & 16 <> 0 ORDER BY t.tgname COLLATE "C" LIMIT 1) = 'a0_sa_soundoff_settled_freeze'
        AND (SELECT t.tgname FROM pg_trigger t WHERE t.tgrelid = '${SO_TBL}'::regclass AND NOT t.tgisinternal AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2 AND t.tgtype & 4 = 4 ORDER BY t.tgname COLLATE "C" LIMIT 1) = 'a_sa_soundoff_end_open_start'`, 'trigger order changed'),
      expect: 'pass',
    },
    ...[
      ['edit is SECURITY DEFINER', `ALTER FUNCTION ${fnSig.edit} SECURITY DEFINER;`, 'is SECURITY DEFINER'],
      ['retag lost its search_path pin', `ALTER FUNCTION ${fnSig.retag} RESET search_path;`, 'does not pin search_path'],
      ['authenticated can EXECUTE the own-Trash function', `GRANT EXECUTE ON FUNCTION ${fnSig.trash} TO authenticated;`, 'authenticated can EXECUTE'],
      ['anon can EXECUTE the version function', `GRANT EXECUTE ON FUNCTION ${fnSig.version} TO anon;`, 'anon can EXECUTE'],
      ['PUBLIC can EXECUTE the duplicate-copy function', `GRANT EXECUTE ON FUNCTION ${fnSig.copy} TO PUBLIC;`, 'PUBLIC can EXECUTE'],
      ['service_role lost keep-earliest', `REVOKE EXECUTE ON FUNCTION ${fnSig.keep} FROM service_role;`, 'service_role cannot EXECUTE'],
      ['the own-Trash function lost its advisory lock', noLockTrash.slice(noLockTrash.indexOf('CREATE OR REPLACE FUNCTION public.trash_own_sa_soundoffs_guarded'), noLockTrash.indexOf('\n$$;', noLockTrash.indexOf('CREATE OR REPLACE FUNCTION public.trash_own_sa_soundoffs_guarded')) + 4)
        .replace(KEPT, '-- gone'), 'does not take the per-SA advisory lock'],
      ['quick repeats takes its locks AFTER its first row lock (stub)', `CREATE OR REPLACE FUNCTION public.soundoff_delete_quick_repeats(p_delete_ids uuid[], p_actor uuid, p_max_gap_seconds integer default 60)
         RETURNS TABLE (source text, deleted_id uuid, kept_id uuid) LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp AS $$ BEGIN
         PERFORM 1 FROM public.guard_soundoffs FOR UPDATE; PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || 'x')); PERFORM public.sa_correction_settled_periods(NULL, NULL); RETURN; END $$;`,
        'does not take the per-SA locks before its first row lock'],
      ['keep-earliest no longer raises sa_settled_window (stub)', `CREATE OR REPLACE FUNCTION public.soundoff_keep_earliest_delete_rest(p_source text, p_keep_id uuid, p_delete_ids uuid[], p_actor uuid)
         RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp AS $$ BEGIN
         PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || 'x')); PERFORM public.sa_correction_settled_periods(NULL, NULL); RETURN '{}'::jsonb; END $$;`,
        'does not raise sa_settled_window'],
      ['the retag function lost its option_list lock', noOptionRetag.slice(noOptionRetag.indexOf('CREATE OR REPLACE FUNCTION public.retag_sa_soundoff_pair_guarded'), noOptionRetag.indexOf('\n$$;', noOptionRetag.indexOf('CREATE OR REPLACE FUNCTION public.retag_sa_soundoff_pair_guarded')) + 4)
        .replace("-- option_list lock removed for the control arm: pg_advisory_xact_lock_shared(hashtext('option_list'))", '-- gone'), 'does not take the shared option_list lock'],
    ].map(([what, perturb, want]) => ({
      name: `postcondition bites: ${what} -> re-running the migration's locked-writes DO block fails`,
      inject: perturb,
      check: post,
      expectError: want,
    })),

    // ===== idempotent ===================================================================================================
    {
      name: 'idempotent: the whole payload run twice leaves one overload of each function and the guards and writes still work',
      payload: `${payload}\n${payload}`,
      inject: world,
      check: `${assert(`(SELECT count(*) FROM pg_proc WHERE proname IN ('edit_sa_soundoff_guarded', 'retag_sa_soundoff_pair_guarded', 'trash_own_sa_soundoffs_guarded', 'sa_soundoff_edit_version', 'soundoff_delete_duplicate_copy', 'soundoff_keep_earliest_delete_rest', 'soundoff_delete_quick_repeats')) = 7`, 'an overload appeared after two runs')}
        ${run3('r', editCall(S.M2ROW))} ${expectStatus('r', 'edited')}`,
      expect: 'pass',
    },
  ],
}
