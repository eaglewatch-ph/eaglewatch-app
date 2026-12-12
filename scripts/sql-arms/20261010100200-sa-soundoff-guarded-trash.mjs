// scripts/sql-arms/20261010100200-sa-soundoff-guarded-trash.mjs
// SA payroll PR 4a-2, migration C — trash_sa_soundoffs_guarded (multi-row Trash for the duplicate-merge flow).
// The world is migration A + migration B (this file reuses the rpcs arm file's fixture and B's payload: C calls B's helpers).
// Proves: (1) happy paths (1 row, 2 rows, rows in the overlap of two windows, 10 ids, a 500-char reason) with exact deleted_* stamps
// and nothing else touched; (2) the CUT-OFF BOUNDARY (the caller's instant set T must contain every deleted row's instant, else conflict);
// (3) a settled DMC in ANY affected window refuses for EVERY admin tier actor — submitted, approved, denied, under the other twin id,
// in the neighbouring window, in a window only p_ts reaches — and a draft / another SA's DMC / an untouched settled window does not;
// (4) input validation: argument errors raise 22023 (11 ids, duplicates, empty, NULL, bad reason) and membership errors return
// invalid/ids (another SA's row, a deleted row, an unknown id) — both write nothing; (5) ATOMICITY: a fixture trigger that silently skips
// one row's UPDATE makes the count check raise and the whole call rolls back; (6) conflict (insert / retype / soft-delete since the
// fingerprint; a stale hash) and the actor matrix (forbidden / own_record / inactive / allowed); (7) grants + the postcondition;
// (8) LOCKS: the per-SA lock against Submit in both directions (+ controls), against a disjoint window of the same SA (+ control),
// ordinary-writer-first on a window row and on an id-named row outside every SA window (+ controls), the deterministic ROW LOCK ORDER proof
// (+ control), the option_list omission (property arm: it never waits on an EXCLUSIVE holder), and that ANOTHER SA's row is never locked
// (two controls, one per row predicate). Guarded trash vs apply is an OUTCOME pair, labelled as such (they share row locks).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import rpcs, { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG_C = 'supabase/migrations/20261010100200_sa_soundoff_guarded_trash.sql'
const payload = slice(MIG_C, '-- BEGIN GTRASH', '-- END GTRASH')

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
const FN = 'trash_sa_soundoffs_guarded'
// Controls are text mutations of the function: the first match inside its own text only (and a throw when nothing matched).
const inFn = (name, from, to, label) => inFnOf(payload, name, from, to, label)
const noLock = inFn(FN, LOCK_RE, '-- lock removed for the control arm', 'noLock')
if (noLock === payload) throw new Error('race control: noLock did not change the payload')
const noRowLock = inFn(FN, 'ORDER BY s.id FOR UPDATE;', 'ORDER BY s.id;', 'noRowLock')
const noOrderBy = inFn(FN, 'ORDER BY s.id FOR UPDATE;', 'FOR UPDATE;', 'noOrderBy')
const noIdBranch = inFn(FN, '      OR (s.sa_id = p_sa_id AND s.id = ANY (p_ids))\n', '', 'noIdBranch')
const noRecheck = inFn(FN, 'AND NOT coalesce(s.submitted_at = ANY (v_ts), false)) THEN', 'AND false) THEN', 'noRecheck')
const noOwnerIdBranch = inFn(FN, 'OR (s.sa_id = p_sa_id AND s.id = ANY (p_ids))', 'OR (s.id = ANY (p_ids))', 'noOwnerIdBranch')
const noOwnerWindowBranch = inFn(FN, 'WHERE (s.sa_id = p_sa_id\n          AND EXISTS', 'WHERE (true\n          AND EXISTS', 'noOwnerWindowBranch')

const { U, E, P, D, S, C, GHOST, col, kv, stash, snap, unchanged, res, insSo, corr, dmc, settle,
  expectStatus, waitForS2, s2Gate, raceS1, raceS2, outcome, submitCall, applyCall, rowTouchedGate, ordRows, ordFixtureAssert, ORD, ordS1,
  CONTROL, ORDER_CONTROL } = kit

// C runs in the world A + B built.
const fixture = `${kit.fixture}\n${kit.payload}`

const FUNC_SIG = 'public.trash_sa_soundoffs_guarded(uuid,uuid,uuid[],timestamptz[],text,text)'
const uuid = (x) => (typeof x === 'number' ? id(x) : x)
const idsArr = (ids) => `ARRAY[${ids.map((n) => `'${uuid(n)}'`).join(', ')}]::uuid[]`
const actorSql = (a) => (a === undefined ? `'${id(U.ADMIN)}'` : a === null ? 'NULL' : typeof a === 'string' ? `'${a}'` : `'${id(a)}'`)
// The function call as an expression. Defaults: the standard admin, SA E.SA, the caller's T = the instants of the named rows (what the
// app builds), a fingerprint over that T, a valid reason. Every part is overridable (SQL text).
const trashFn = (ids, o = {}) => {
  const sa = o.sa === null ? 'NULL' : `'${id(o.sa ?? E.SA)}'`
  const arr = o.idsSql ?? idsArr(ids)
  const ts = o.ts ?? `ARRAY(SELECT submitted_at FROM public.sa_soundoffs WHERE id = ANY (${arr}))`
  const fp = o.fp === undefined ? `public.sa_soundoff_fingerprint(${sa}, ${ts})` : o.fp === null ? 'NULL' : o.fp
  const reason = o.reason === undefined ? `'duplicate merge'` : o.reason === null ? 'NULL' : `'${o.reason}'`
  return `public.${FN}(${actorSql(o.actor)}, ${sa}, ${arr}, ${ts}, ${fp}, ${reason})`
}
const trash = (k, ids, o = {}) => `${asService} INSERT INTO public.arm_results SELECT '${k}', ${trashFn(ids, o)}; ${asPostgres}`
const trashStatus = (ids, o = {}) => `(${trashFn(ids, o)})->>'status'`
const trashDetail = (ids, o = {}) => `(SELECT q.x->>'status' || '/' || coalesce(q.x->>'detail', '') FROM (SELECT ${trashFn(ids, o)} AS x) q)`
// refused: status (and detail) as expected AND nothing written (md5 of every sound-off and correction row)
const refused = (setupSql, ids, status, detail, o = {}) => `${setupSql}
  ${snap('before')}
  ${trash('r', ids, o)}
  ${expectStatus('r', status, detail)}
  ${unchanged('before', 'refused, but something was written')}`
// an argument error RAISES: caught in a sub-block so the arm can still prove nothing was written afterwards
const raised = (setupSql, ids, wantState, wantText, o = {}) => `${setupSql}
  ${snap('before')}
  ${asService}
  DO $r$ BEGIN PERFORM ${trashFn(ids, o)}; INSERT INTO public.arm_kv VALUES ('err', 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.arm_kv VALUES ('err', SQLSTATE || ' ' || SQLERRM); END $r$;
  ${asPostgres}
  ${assert(`${kv('err')} LIKE '${wantState} %${wantText}%'`, `expected ${wantState} ${wantText}`)}
  ${unchanged('before', 'raised, but something was written')}`
const live = (n) => `${col(n, 'deleted_at')} IS NULL`
const deletedBy = (n, who) => assert(`${col(n, 'deleted_at')} IS NOT NULL AND ${col(n, 'deleted_by')} = '${id(who)}' AND ${col(n, 'last_edited_by')} = '${id(who)}' AND ${col(n, 'updated_at')} IS NOT NULL`, `row ${n}: deleted_at / deleted_by / last_edited_by / updated_at not stamped`)
const settledM1 = `${dmc(D.M1a, E.SA, P.M1a)} ${settle(D.M1a)}`
const APPROVED = (n) => `UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${id(n)}';`
const DENIED = (n) => `UPDATE public.sa_payroll_dmcs SET review_status = 'denied' WHERE id = '${id(n)}';`
const W1 = '{"start":"2026-05-01","end":"2026-05-15"}'
const W2 = '{"start":"2026-05-16","end":"2026-05-31"}'

// A split duty on 10 May (Start, a duplicate Start, End) — every happy-path arm trashes the duplicates.
const split = `${insSo(391, E.SA, U.SA, 'start', '2026-05-10T00:00:00Z')} ${insSo(392, E.SA, U.SA, 'start', '2026-05-10T01:00:00Z')} ${insSo(393, E.SA, U.SA, 'end', '2026-05-10T10:00:00Z')}`
// The cut-off boundary rows: 23:30Z on the 14th lies in window 1-15 only, 00:10Z on the 15th in BOTH windows, 02:00Z on the 18th in 16-31 only.
const boundary = `${insSo(401, E.SA, U.SA, 'start', '2026-05-14T23:30:00Z')} ${insSo(402, E.SA, U.SA, 'start', '2026-05-15T00:10:00Z')} ${insSo(403, E.SA, U.SA, 'start', '2026-05-18T02:00:00Z')}`
const T1 = "timestamptz '2026-05-14T23:30:00Z'"
const T2 = "timestamptz '2026-05-15T00:10:00Z'"

// ---- grants ---------------------------------------------------------------------------------------------
const grantCheck = `${assert(`has_function_privilege('service_role', '${FUNC_SIG}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
    ${assert(`NOT has_function_privilege('authenticated', '${FUNC_SIG}', 'EXECUTE')`, 'authenticated has EXECUTE')}
    ${assert(`NOT has_function_privilege('anon', '${FUNC_SIG}', 'EXECUTE')`, 'anon has EXECUTE')}
    ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${FUNC_SIG}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}`
const denyCall = `SELECT public.${FN}('${id(U.ADMIN)}', '${id(E.SA)}', ARRAY[]::uuid[], ARRAY[]::timestamptz[], 'x', 'n');`

export default {
  fixture,
  payload,
  arms: [
    // ===== happy paths ======================================================================================
    {
      name: 'happy path, 1 row (the duplicate second Start of a split duty): trashed, count 1, the window; exactly that row gets deleted_at / deleted_by / last_edited_by / updated_at',
      check: `${split} ${snap('before')} ${trash('r', [392])} ${expectStatus('r', 'trashed')}
        ${assert(`${res('r')}->'count' = '1'::jsonb AND ${res('r')}->'windows' = '[${W1}]'::jsonb`, 'result count/windows')}
        ${deletedBy(392, U.ADMIN)}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE deleted_at IS NOT NULL) = 1`, 'exactly one row may be deleted')}
        ${assert(`${live(391)} AND ${live(393)} AND ${live(S.D)}`, 'sibling rows must stay live')}
        ${assert(`${col(392, 'submitted_at')} = timestamptz '2026-05-10T01:00:00Z' AND ${col(392, 'type')} = 'start' AND ${col(392, 'sa_id')} = '${id(E.SA)}'`, 'the trashed row must keep its time / type / owner')}`,
      expect: 'pass',
    },
    {
      name: 'happy path, 2 rows (End + Start): trashed, count 2, both stamped, the rest live',
      check: `${split} ${trash('r', [393, 392])} ${expectStatus('r', 'trashed')}
        ${assert(`${res('r')}->'count' = '2'::jsonb`, 'count must be 2')}
        ${deletedBy(392, U.ADMIN)} ${deletedBy(393, U.ADMIN)}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE deleted_at IS NOT NULL) = 2 AND ${live(391)}`, 'exactly the two named rows may be deleted')}`,
      expect: 'pass',
    },
    {
      name: 'happy path: a row on the 15th (PHT evening, inside BOTH windows) returns both windows, sorted',
      check: `${trash('r', [S.I])} ${expectStatus('r', 'trashed')}
        ${assert(`${res('r')}->'windows' = '[${W1},${W2}]'::jsonb`, 'both windows must be listed')} ${deletedBy(S.I, U.ADMIN)}`,
      expect: 'pass',
    },
    {
      name: 'happy path: exactly 10 ids and a reason of exactly 500 characters are accepted',
      check: `${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => insSo(600 + i, E.SA, U.SA, 'start', `2026-05-0${i === 9 ? 9 : i + 1}T0${i}:30:00Z`)).join(' ')}
        ${trash('r', [600, 601, 602, 603, 604, 605, 606, 607, 608, 609], { reason: 'x'.repeat(500) })} ${expectStatus('r', 'trashed')}
        ${assert(`${res('r')}->'count' = '10'::jsonb AND (SELECT count(*) FROM public.sa_soundoffs WHERE id::text LIKE '%0000000006__' AND deleted_at IS NOT NULL) = 10`, 'ten rows must be trashed')}`,
      expect: 'pass',
    },
    {
      name: 'a row outside every SA window (August) is trashed too (named by id) and the result lists the windows of the instant set (none)',
      check: `${insSo(380, E.SA, U.SA, 'start', '2026-08-10T00:00:00Z')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-08-10T00:00:00Z']))`, 'fixture: the row must sit outside every SA window')}
        ${trash('r', [380])} ${expectStatus('r', 'trashed')} ${assert(`${res('r')}->'windows' = '[]'::jsonb`, 'no windows')} ${deletedBy(380, U.ADMIN)}`,
      expect: 'pass',
    },

    // ===== cut-off boundary (window agreement, ruling F14) ====================================================
    {
      name: 'CUT-OFF BOUNDARY: Starts at 23:30Z on the 14th and 00:10Z on the 15th, another sound-off on the 18th; the fingerprint taken over BOTH instants -> trashed',
      check: `${boundary}
        ${assert(`public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[${T1}]) <> public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY[${T1}, ${T2}])`, 'fixture: the two instant sets must hash differently (the 15th straddles both windows)')}
        ${trash('r', [401, 402], { ts: `ARRAY[${T1}, ${T2}]` })} ${expectStatus('r', 'trashed')}
        ${deletedBy(401, U.ADMIN)} ${deletedBy(402, U.ADMIN)} ${assert(live(403), 'the 18th must stay live')}`,
      expect: 'pass',
    },
    {
      name: 'CUT-OFF BOUNDARY: the same call with a fingerprint (and T) taken from the 23:30Z instant alone — the old caller\'s mistake — is a conflict, nothing written',
      check: refused(boundary, [401, 402], 'conflict', 'sound-offs changed', { ts: `ARRAY[${T1}]` }),
      expect: 'pass',
    },

    // ===== settled-window refusal, for everyone ================================================================
    ...[
      ['a DMC with submitted_at set', settledM1],
      ['a DMC APPROVED with submitted_at NULL', `${dmc(D.M1a, E.SA, P.M1a)} ${APPROVED(D.M1a)}`],
      ['a DMC DENIED with submitted_at NULL', `${dmc(D.M1a, E.SA, P.M1a)} ${DENIED(D.M1a)}`],
      ['a DMC submitted under the OTHER twin payroll_periods id of the same window', `${dmc(D.M1b, E.SA, P.M1b)} ${settle(D.M1b)}`],
    ].map(([what, setup]) => ({
      name: `submitted_window (admin actor): ${what} -> refused naming the period, nothing written`,
      check: `${refused(setup, [S.D], 'submitted_window')} ${assert(`${res('r')}->'periods' = '["0526"]'::jsonb`, 'periods must be exactly [0526]')}`,
      expect: 'pass',
    })),
    ...[['super_admin', U.SUPER], ['department_manager', U.DEPT]].map(([what, actor]) => ({
      name: `submitted_window has NO admin exception: a ${what} is refused too`,
      check: `${refused(settledM1, [S.D], 'submitted_window', undefined, { actor })} ${assert(`${res('r')}->'periods' = '["0526"]'::jsonb`, 'periods must be [0526]')}`,
      expect: 'pass',
    })),
    {
      name: 'neighbouring window: a row on the 15th (both windows) with only 16-31 settled is refused naming 0626',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M2a)}
        ${refused('', [S.I], 'submitted_window')} ${assert(`${res('r')}->'periods' = '["0626"]'::jsonb`, 'periods must be exactly [0626]')}`,
      expect: 'pass',
    },
    {
      name: 'neighbouring window: the same row with only 1-15 settled is refused naming 0526',
      check: `${settledM1} ${refused('', [S.I], 'submitted_window')} ${assert(`${res('r')}->'periods' = '["0526"]'::jsonb`, 'periods must be exactly [0526]')}`,
      expect: 'pass',
    },
    {
      name: 'every affected window counts: rows in 1-15 (open) and 16-31 (approved) -> refused naming 0626 only',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${APPROVED(D.M2a)}
        ${refused('', [S.D, S.H], 'submitted_window')} ${assert(`${res('r')}->'periods' = '["0626"]'::jsonb`, 'periods must be exactly [0626]')}`,
      expect: 'pass',
    },
    {
      name: 'the caller\'s instant set counts: p_ts reaches a settled window (16-31) the named row (1-15) does not -> submitted_window (not a conflict)',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M2a)}
        ${refused('', [S.D], 'submitted_window', undefined, { ts: `ARRAY[(SELECT submitted_at FROM public.sa_soundoffs WHERE id = '${id(S.D)}'), timestamptz '2026-05-20T00:00:00Z']` })}
        ${assert(`${res('r')}->'periods' = '["0626"]'::jsonb`, 'periods must be exactly [0626]')}`,
      expect: 'pass',
    },
    {
      name: 'a plain draft DMC (pending, never submitted; both twins) does not block',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${dmc(D.M1b, E.SA, P.M1b)} ${trash('r', [S.D])} ${expectStatus('r', 'trashed')} ${deletedBy(S.D, U.ADMIN)}`,
      expect: 'pass',
    },
    {
      name: 'another SA\'s settled DMC in the window does not block',
      check: `${dmc(D.OTHER_M1, E.OTHER, P.M1a)} ${settle(D.OTHER_M1)} ${trash('r', [S.D])} ${expectStatus('r', 'trashed')} ${deletedBy(S.D, U.ADMIN)}`,
      expect: 'pass',
    },
    {
      name: 'a settled window the call does not touch (16-31 settled, the row is 1-15 only) does not block',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M2a)} ${trash('r', [S.D])} ${expectStatus('r', 'trashed')} ${deletedBy(S.D, U.ADMIN)}`,
      expect: 'pass',
    },

    // ===== input validation (all rejected BEFORE the update: they prove validation, not atomicity) =================
    {
      name: 'invalid/ids: one id belongs to ANOTHER SA -> refused, the other SA\'s row and the SA\'s own row stay live',
      check: `${refused('', [S.D, S.X4], 'invalid', 'ids')} ${assert(`${live(S.D)} AND ${live(S.X4)}`, 'both rows must stay live')}`,
      expect: 'pass',
    },
    {
      name: 'invalid/ids: another SA\'s row never widens the instant set — the caller\'s T holds only its own row\'s instant (fingerprint over 1-15), the foreign row sits in 16-31 -> invalid, not conflict',
      check: `${refused('', [S.D, S.X4], 'invalid', 'ids', { ts: "ARRAY[(SELECT submitted_at FROM public.sa_soundoffs WHERE id = '" + id(S.D) + "')]" })} ${assert(live(S.X4), 'the other SA row must stay live')}`,
      expect: 'pass',
    },
    {
      name: 'invalid/ids: one id is ALREADY deleted -> refused, the live row stays live',
      check: `${refused(insSo(395, E.SA, U.SA, 'start', '2026-05-11T00:00:00Z', 'DS', 'now()'), [S.D, 395], 'invalid', 'ids')} ${assert(live(S.D), 'the live row must stay live')}`,
      expect: 'pass',
    },
    {
      name: 'invalid/ids: an unknown id -> refused',
      check: refused('', [S.D, '99999999-9999-4999-8999-999999999999'], 'invalid', 'ids'),
      expect: 'pass',
    },
    ...[
      ['11 ids', { idsSql: 'ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 11))' }, '1 to 10 sound-off ids are required'],
      ['an empty id list', { idsSql: 'ARRAY[]::uuid[]' }, '1 to 10 sound-off ids are required'],
      ['a NULL id list', { idsSql: 'NULL::uuid[]' }, '1 to 10 sound-off ids are required'],
      ['duplicate ids', { idsSql: `ARRAY['${id(S.D)}', '${id(S.D)}']::uuid[]` }, 'distinct and non-null'],
      ['a NULL element', { idsSql: `ARRAY['${id(S.D)}', NULL]::uuid[]` }, 'distinct and non-null'],
      ['a NULL actor', { actor: null }, 'actor, SA and fingerprint are required'],
      ['a NULL SA', { sa: null }, 'actor, SA and fingerprint are required'],
      ['a NULL fingerprint', { fp: null }, 'actor, SA and fingerprint are required'],
      ['a NULL reason', { reason: null }, 'a reason is required'],
      ['a blank reason', { reason: '   ' }, 'a reason is required'],
      ['a reason of 501 characters', { reason: 'x'.repeat(501) }, 'a reason is required'],
    ].map(([what, o, text]) => ({
      name: `argument error (22023, nothing written): ${what}`,
      check: raised('', [S.D], '22023', text, o),
      expect: 'pass',
    })),

    // ===== atomicity (post-update count check) =====================================================================
    {
      name: 'ATOMICITY: a trigger silently skips one of the two rows\' UPDATE -> the count check raises and the OTHER row is NOT left deleted (the first update rolled back)',
      check: `${split}
        CREATE FUNCTION public.arm_skip_one() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF OLD.id = '${id(392)}' THEN RETURN NULL; END IF; RETURN NEW; END $f$;
        CREATE TRIGGER arm_skip BEFORE UPDATE ON public.sa_soundoffs FOR EACH ROW EXECUTE FUNCTION public.arm_skip_one();
        -- The P0001 "trashed 1 of 2 rows, rolled back" error IS the atomicity proof (the count check fires). The "both live afterwards" assert below is
        -- plan-mandated but weak on its own: raised() runs the call in a DO ... EXCEPTION sub-transaction, which rolls the first update back by itself.
        ${raised('', [393, 392], 'P0001', 'trashed 1 of 2 rows, rolled back')}
        ${assert(`${live(393)} AND ${live(392)}`, 'the row whose update was not skipped must be live again (all or nothing)')}`,
      expect: 'pass',
    },
    {
      name: 'ATOMICITY fixture is faithful: with the skip trigger but a single named row that is not skipped, the call still trashes it',
      check: `${split}
        CREATE FUNCTION public.arm_skip_one() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF OLD.id = '${id(392)}' THEN RETURN NULL; END IF; RETURN NEW; END $f$;
        CREATE TRIGGER arm_skip BEFORE UPDATE ON public.sa_soundoffs FOR EACH ROW EXECUTE FUNCTION public.arm_skip_one();
        ${trash('r', [393])} ${expectStatus('r', 'trashed')} ${deletedBy(393, U.ADMIN)}`,
      expect: 'pass',
    },

    // ===== conflict ===================================================================================================
    {
      name: 'conflict: an ordinary session inserted a sound-off in the window after the fingerprint was taken -> conflict, nothing written',
      check: refused(`${stash('fp', `public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY(SELECT submitted_at FROM public.sa_soundoffs WHERE id = '${id(S.D)}'))`)}
        ${insSo(396, E.SA, U.SA, 'start', '2026-05-10T05:00:00Z')}`, [S.D], 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'conflict: a row in the window was retyped after the fingerprint was taken',
      check: refused(`${stash('fp', `public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY(SELECT submitted_at FROM public.sa_soundoffs WHERE id = '${id(S.D)}'))`)}
        UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.A)}';`, [S.D], 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'conflict: a row in the window was soft-deleted after the fingerprint was taken',
      check: refused(`${stash('fp', `public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY(SELECT submitted_at FROM public.sa_soundoffs WHERE id = '${id(S.D)}'))`)}
        UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(S.A)}';`, [S.D], 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'conflict: a wrong fingerprint is refused',
      check: refused('', [S.D], 'conflict', 'sound-offs changed', { fp: "'not-a-hash'" }),
      expect: 'pass',
    },
    {
      name: 'NOT a conflict: another SA\'s sound-off inserted in the same window after the fingerprint was taken (the fingerprint is per SA)',
      check: `${stash('fp', `public.sa_soundoff_fingerprint('${id(E.SA)}', ARRAY(SELECT submitted_at FROM public.sa_soundoffs WHERE id = '${id(S.D)}'))`)}
        ${insSo(397, E.OTHER, U.OTHER_SA, 'start', '2026-05-10T05:00:00Z')}
        ${trash('r', [S.D], { fp: kv('fp') })} ${expectStatus('r', 'trashed')}`,
      expect: 'pass',
    },

    // ===== actors =========================================================================================================
    ...[
      ['an actor with no tier role (the SA login itself)', U.SA, 'forbidden'],
      ['a plain guard profile', U.PLAIN, 'forbidden'],
      ['an actor with no profile at all', GHOST, 'forbidden'],
      ['an SA\'s linked login without a tier role (forbidden is judged before own_record)', U.SA_LINKED, 'forbidden'],
    ].map(([what, actor, status]) => ({
      name: `${status}: ${what}`,
      check: refused('', [S.D], status, undefined, { actor }),
      expect: 'pass',
    })),
    {
      name: 'forbidden: an admin-tier actor whose profile is deactivated (warm cookie) cannot trash; nothing is written',
      check: refused(`UPDATE public.profiles SET status = 'inactive' WHERE id = '${id(U.ADMIN)}';`, [S.D], 'forbidden'),
      expect: 'pass',
    },
    {
      name: 'own_record: an admin who IS the SA (employees.user_id) cannot trash their own sound-offs',
      check: refused('', [S.ADM], 'own_record', undefined, { actor: U.ADMIN_SA, sa: E.ADM }),
      expect: 'pass',
    },
    {
      name: 'own_record: an admin whose login is LINKED to the SA record cannot trash that SA\'s sound-offs',
      check: refused('', [S.D], 'own_record', undefined, { actor: U.ADMIN_LINKED }),
      expect: 'pass',
    },
    ...[
      ['admin', U.ADMIN, E.SA, S.D], ['super_admin', U.SUPER, E.SA, S.D], ['department_manager', U.DEPT, E.SA, S.D],
      ['an admin who is an SA, on ANOTHER SA record', U.ADMIN_SA, E.SA, S.D], ['an admin linked to one SA record, on another', U.ADMIN_LINKED, E.OTHER, S.X4],
    ].map(([what, actor, sa, row]) => ({
      name: `actor allowed: ${what}`,
      check: `${trash('r', [row], { actor, sa })} ${expectStatus('r', 'trashed')} ${deletedBy(row, actor)}`,
      expect: 'pass',
    })),

    // ===== grants / postcondition =========================================================================================
    {
      name: `grants: ${FN} — service_role yes; authenticated, anon, PUBLIC no; SECURITY INVOKER with a pinned search_path`,
      check: `${grantCheck}
        ${assert(`(SELECT NOT prosecdef FROM pg_proc WHERE oid = '${FUNC_SIG}'::regprocedure)`, 'function is SECURITY DEFINER')}
        ${assert(`(SELECT proconfig FROM pg_proc WHERE oid = '${FUNC_SIG}'::regprocedure) @> ARRAY['search_path=public, pg_temp']`, 'search_path not pinned')}`,
      expect: 'pass',
    },
    {
      name: `grants on a database with NO default function ACL for API roles: ${FN} — the explicit GRANT gives service_role EXECUTE, authenticated / anon / PUBLIC get none`,
      setup: `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;`,
      check: grantCheck,
      expect: 'pass',
    },
    {
      name: `authenticated cannot EXECUTE ${FN} (permission denied)`,
      check: `${asAuth(U.ADMIN)} ${denyCall}`,
      expectError: `permission denied for function ${FN}`,
    },
    {
      name: `anon cannot EXECUTE ${FN} (permission denied)`,
      check: `RESET ROLE; SET ROLE anon; ${denyCall}`,
      expectError: `permission denied for function ${FN}`,
    },
    {
      name: 'idempotent: the payload applies twice (CREATE OR REPLACE + REVOKE/GRANT) and the function still works',
      payload: `${payload}\n${payload}`,
      check: `${trash('r', [S.D])} ${expectStatus('r', 'trashed')}`,
      expect: 'pass',
    },
    // The postcondition proves the grants / definer / search_path of the function at apply time; each arm breaks one thing.
    ...[
      ['REVOKE removed', payload.replace('REVOKE ALL ON FUNCTION public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text) FROM PUBLIC, anon, authenticated;\n', ''), '', 'authenticated can EXECUTE public.trash_sa_soundoffs_guarded'],
      ['REVOKE leaves PUBLIC in place', payload.replace('FROM PUBLIC, anon, authenticated;', 'FROM anon, authenticated;'), '', 'PUBLIC can EXECUTE public.trash_sa_soundoffs_guarded'],
      ['the function is SECURITY DEFINER', inFn(FN, 'SECURITY INVOKER', 'SECURITY DEFINER', 'definer'), '', 'public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text) is SECURITY DEFINER'],
      ['a misspelled signature is in the checked list (the function does not exist)', payload.replace("v_sig    text := 'public.trash_sa_soundoffs_guarded(", "v_sig    text := 'public.trash_sa_soundoffs_guardedx("), '', 'public.trash_sa_soundoffs_guardedx(uuid, uuid, uuid[], timestamptz[], text, text) does not exist'],
      ['anon is GRANTed EXECUTE after the REVOKE', payload.replace('TO service_role;\n', 'TO service_role;\nGRANT EXECUTE ON FUNCTION public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text) TO anon;\n'), '', 'anon can EXECUTE public.trash_sa_soundoffs_guarded'],
      ['the function loses its pinned search_path', inFn(FN, 'LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp', 'LANGUAGE plpgsql SECURITY INVOKER', 'searchpath'), '', 'does not pin search_path'],
      ['the GRANT to service_role is missing (database without a default function ACL)', payload.replace('GRANT EXECUTE ON FUNCTION public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text) TO service_role;\n', ''),
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;', 'service_role cannot EXECUTE public.trash_sa_soundoffs_guarded'],
    ].map(([what, pl, setup, want]) => {
      if (pl === payload) throw new Error(`postcondition arm "${what}": the mutation did not change the payload`)
      return { name: `postcondition: ${what} -> the migration itself refuses`, setup, payload: pl, check: 'SELECT 1;', expectError: want }
    }),

    // ===== LOCKS ============================================================================================================
    // LOCK NECESSITY vs Submit: Submit touches no sa_soundoffs row and trash takes no DMC row lock, so the per-SA advisory lock is the ONLY
    // thing s2 can block on (the strict wait refuses a block on anything else).
    {
      name: 'LOCK NECESSITY vs Submit (trash held): submit_sa_payroll_dmc for the same SA blocks on the per-SA advisory lock until the trash commits, then submits',
      inject: dmc(D.M1a, E.SA, P.M1a),
      race: { s1: raceS1(trashStatus([S.A]), true), s2: raceS2(submitCall(D.M1a)) },
      check: `${outcome('s1', 'trashed')} ${outcome('s2', 'submitted')}
        ${assert(`(SELECT submitted_at FROM public.sa_payroll_dmcs WHERE id = '${id(D.M1a)}') IS NOT NULL AND ${col(S.A, 'deleted_at')} IS NOT NULL`, 'race: the DMC must be submitted and the row trashed')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL vs Submit: per-SA lock removed -> submit is never blocked -> race did not happen',
      payload: noLock,
      inject: dmc(D.M1a, E.SA, P.M1a),
      // no advisory lock is taken in the control, so s2 starts once s1 has touched its row instead (the real arm's gate is the advisory lock)
      race: { s1: raceS1(trashStatus([S.A]), true), s2: raceS2(submitCall(D.M1a), rowTouchedGate('sa_soundoffs', id(S.A))) },
      check: `${outcome('s1', 'trashed')} ${outcome('s2', 'submitted')}`,
      ...CONTROL,
    },
    {
      name: 'LOCK NECESSITY vs Submit (Submit held): the trash blocks until the submit commits and then REFUSES with submitted_window — nothing lands in a window being submitted',
      inject: dmc(D.M1a, E.SA, P.M1a),
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(trashStatus([S.A])) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}
        ${assert(`${col(S.A, 'deleted_at')} IS NULL`, 'race: a row was trashed in a window being submitted')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL (Submit held): the trash without the per-SA lock is never blocked -> race did not happen',
      payload: noLock,
      inject: dmc(D.M1a, E.SA, P.M1a),
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(trashStatus([S.A])) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}`,
      ...CONTROL,
    },
    // LOCK NECESSITY on DISJOINT windows of one SA: J (5 May, window 1-15 only) and K (25 May, 16-31 only) have disjoint row sets, so only the
    // advisory lock can block s2.
    {
      name: 'LOCK NECESSITY, disjoint windows: a guarded trash in window 1-15 vs a guarded trash in window 16-31 of the SAME SA — s2 blocks on the per-SA advisory lock alone, then both trash',
      inject: assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-05-05T00:00:00Z']) w1
            JOIN public.sa_correction_windows(ARRAY[timestamptz '2026-05-25T00:00:00Z']) w2 USING (start_date))`, 'fixture: the two trashes must touch disjoint windows'),
      race: { s1: raceS1(trashStatus([S.J], { sa: E.RACE }), true), s2: raceS2(trashStatus([S.K], { sa: E.RACE })) },
      check: `${outcome('s1', 'trashed')} ${outcome('s2', 'trashed')}
        ${assert(`${col(S.J, 'deleted_at')} IS NOT NULL AND ${col(S.K, 'deleted_at')} IS NOT NULL`, 'race: both rows must be trashed')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL, disjoint windows: per-SA lock removed -> s2 is never blocked -> race did not happen',
      payload: noLock,
      race: { s1: raceS1(trashStatus([S.J], { sa: E.RACE }), true), s2: raceS2(trashStatus([S.K], { sa: E.RACE }), rowTouchedGate('sa_soundoffs', id(S.J))) },
      check: `${outcome('s1', 'trashed')} ${outcome('s2', 'trashed')}`,
      ...CONTROL,
    },
    // OUTCOME arms (NOT lock proofs): the guarded trash and apply share row locks, so removing the advisory lock would not change the outcome.
    {
      name: 'RACE (OUTCOME arm, not a lock proof): trash holds, apply of a correction in the same windows waits and then returns conflict (the trash changed the fingerprint) — nothing is created',
      inject: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z')} ${stash('fp1', `public.arm_fp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(trashStatus([S.D]), true), s2: raceS2(`(SELECT q.x->>'status' || '/' || coalesce(q.x->>'detail', '') FROM (SELECT public.apply_sa_soundoff_correction('${id(C.c1)}', '${id(U.ADMIN)}', ${kv('fp1')}, 'race') AS x) q)`) },
      check: `${outcome('s1', 'trashed')} ${outcome('s2', 'conflict/sound-offs changed')}
        ${assert(`(SELECT status FROM public.sa_soundoff_corrections WHERE id = '${id(C.c1)}') = 'requested' AND (SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id IS NOT NULL) = 0`, 'race: the correction must stay requested and nothing may be created')}`,
      expect: 'pass',
    },
    {
      name: 'RACE (OUTCOME arm, not a lock proof): apply holds, a guarded trash in the same windows waits and then returns conflict (the apply added a row) — nothing is trashed',
      inject: corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00Z'),
      race: { s1: raceS1(applyCall(C.c1), true), s2: raceS2(trashStatus([S.D])) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'conflict')}
        ${assert(`${col(S.D, 'deleted_at')} IS NULL`, 'race: the row must not be trashed')}`,
      expect: 'pass',
    },
    // ORDINARY WRITER FIRST (window row): an ordinary session holds an uncommitted retype of S.D; the trash must WAIT for it at the lock query, before the
    // fingerprint is read, and then see the change (conflict). Without FOR UPDATE it does not wait, reads the committed state, and wrongly succeeds.
    ...[
      ['ORDINARY WRITER FIRST: an ordinary retype of a window row holds it; the guarded trash blocks on the row lock, then returns conflict / sound-offs changed and writes nothing', payload, { expect: 'pass' }],
      ['ORDINARY WRITER FIRST CONTROL: without FOR UPDATE on the SA rows the ordinary writer never blocks the trash -> race did not happen', noRowLock, CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.A)}'; INSERT INTO public.race_results VALUES ('s1', 'retyped'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(trashDetail([S.D]), rowTouchedGate('sa_soundoffs', id(S.A))),
      },
      check: `${outcome('s1', 'retyped')} ${outcome('s2', 'conflict/sound-offs changed')}
        ${assert(`${col(S.D, 'deleted_at')} IS NULL AND ${col(S.A, 'type')} = 'end'`, 'race: the trash must not have landed and the ordinary edit must stand')}`,
      ...o,
    })),
    // ID-NAMED ROW (outside every SA window). The fingerprint covers no row there (no window), so only the row lock can order the trash after a concurrent
    // writer: an ordinary session holds an uncommitted SOFT DELETE of the named row. With the id branch the trash waits at the lock query and then finds the
    // row gone (invalid/ids). Without it the trash passes every read, its UPDATE waits for the writer and then matches 0 rows: the count check raises.
    ...[
      ['ID-NAMED ROW LOCK: an ordinary soft delete holds a named row in August (no SA window, so the fingerprint is blind to it); the guarded trash blocks at the lock query, then returns invalid / ids', payload, { expect: 'pass' }],
      ['ID-NAMED ROW LOCK CONTROL: without the id branch in the lock set the trash only meets the writer at its UPDATE, which matches 0 rows -> the count check raises instead of invalid / ids', noIdBranch, { expectError: 'trashed 0 of 1 rows, rolled back', alsoExpect: 'race: ' }],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${insSo(380, E.SA, U.SA, 'start', '2026-08-10T00:00:00Z')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-08-10T00:00:00Z']))`, 'fixture: the row must sit outside every SA window')}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET deleted_at = now() WHERE id = '${id(380)}'; INSERT INTO public.race_results VALUES ('s1', 'deleted'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(trashDetail([380]), rowTouchedGate('sa_soundoffs', id(380))),
      },
      check: `${outcome('s1', 'deleted')} ${outcome('s2', 'invalid/ids')}`,
      ...o,
    })),
    // TOCTOU re-read: the instant set is read BEFORE the row locks. A lock-less service_role UPDATE moves a named August row (outside every SA window, so the
    // fingerprint over the old windows is blind to it) INTO a settled window while the trash waits at the lock query. After the wait, the re-read of the named
    // rows' submitted_at finds an instant that is not in the set the windows came from -> conflict. Without the re-read the trash lands in the settled period.
    ...[
      ['TOCTOU: a named row is moved (service_role, no lock) from August into a SETTLED window while the trash waits for its row lock -> conflict / sound-offs changed, the row stays live', payload, { expect: 'pass' }],
      ['TOCTOU CONTROL: without the post-lock re-read the trash lands in the settled window -> the outcome assertion fails', noRecheck, { expectError: 'race: s2 must be conflict/sound-offs changed', alsoExpect: 'race: ' }],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${insSo(380, E.SA, U.SA, 'start', '2026-08-10T00:00:00Z')} ${settledM1}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.sa_correction_windows(ARRAY[timestamptz '2026-08-10T00:00:00Z']))`, 'fixture: the row must start outside every SA window')}`,
      race: {
        s1: `BEGIN; ${asService} UPDATE public.sa_soundoffs SET submitted_at = timestamptz '2026-05-09T05:00:00Z' WHERE id = '${id(380)}'; INSERT INTO public.race_results VALUES ('s1', 'moved'); ${waitForS2(false)} COMMIT;`,
        s2: raceS2(trashDetail([380]), rowTouchedGate('sa_soundoffs', id(380))),
      },
      check: `${outcome('s1', 'moved')} ${outcome('s2', 'conflict/sound-offs changed')}
        ${assert(`${col(380, 'deleted_at')} IS NULL AND ${col(380, 'submitted_at')} = timestamptz '2026-05-09T05:00:00Z'`, 'race: the row must stay live at its new instant')}`,
      ...o,
    })),
    // ROW LOCK ORDER (same proof as apply and revert): the SA's rows were inserted in DESCENDING id order, s1 holds the HIGHEST id and probes the
    // LOWEST with NOWAIT: it fails only if the trash already locked the lower ids first, i.e. locked in ascending id order.
    ...[
      ['ROW LOCK ORDER: rows are locked in ascending id order — with s1 holding the HIGHEST id, a NOWAIT probe of the LOWEST id fails because the guarded trash already holds it', payload, { expect: 'pass' }],
      ['ROW LOCK ORDER CONTROL: ORDER BY s.id removed -> the trash blocks on the highest id first, the probe of the lowest id succeeds -> the arm reds', noOrderBy, ORDER_CONTROL],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      inject: `${ordRows}
        ${ordFixtureAssert}`,
      race: { s1: ordS1, s2: raceS2(trashStatus([ORD.M], { sa: E.ORD })) },
      check: `${outcome('s1', 'probe_blocked')} ${outcome('s2', 'trashed')}`,
      ...o,
    })),
    // PROPERTY (no removal control is possible: a lock that is not taken cannot be seen failing). Pins the option_list omission: the trash only UPDATEs
    // deleted_* / updated_at / last_edited_by (the statement trigger fires on INSERT or UPDATE OF cities), so it must complete while another session
    // holds option_list EXCLUSIVELY (as option_list_rename does).
    {
      name: 'PROPERTY (no removal control): the guarded trash completes while another session holds the option_list lock EXCLUSIVE — it never waits on option_list',
      inject: `${assert(`(SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.sa_soundoffs'::regclass AND t.tgname = 'option_list_lock_soundoffs'
              AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16 AND (t.tgtype & 1) = 0 AND pg_get_triggerdef(t.oid) LIKE '%UPDATE OF cities%') = 1`,
        'fixture: option_list_lock_soundoffs must be a statement-level BEFORE INSERT OR UPDATE OF cities trigger')}`,
      race: {
        s1: `BEGIN; SELECT pg_advisory_xact_lock(hashtext('option_list')); RESET ROLE;
          DO $w$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
            IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
            PERFORM pg_sleep(0.1);
          END LOOP; RAISE EXCEPTION 'the guarded trash did not complete while option_list was held exclusively'; END $w$;
          INSERT INTO public.race_results VALUES ('s1', 'held'); COMMIT;`,
        s2: raceS2(trashStatus([S.D])),
      },
      check: `${outcome('s1', 'held')} ${outcome('s2', 'trashed')} ${assert(`${col(S.D, 'deleted_at')} IS NOT NULL`, 'race: the row must be trashed')}`,
      expect: 'pass',
    },
    // ANOTHER SA's row is never locked: the call names S.D (own) and S.X4 (another SA, 16-31 window), and the caller's T reaches both windows. s1 holds its
    // transaction open after the call (invalid/ids); s2 updates X4 and must NOT wait. Each control drops the owner predicate of one row predicate in the lock query.
    ...[
      ['PROPERTY: a guarded trash that names another SA\'s row never locks it (an ordinary update of that row completes while the trash transaction is open)', payload, { expect: 'pass' }],
      ['PROPERTY CONTROL: owner predicate removed from the id branch of the lock set -> the other SA\'s row is locked -> the arm reds', noOwnerIdBranch, { expectError: 'race: another SA row was locked', alsoExpect: 'race: ' }],
      ['PROPERTY CONTROL: owner predicate removed from the window branch of the lock set -> the other SA\'s row is locked -> the arm reds', noOwnerWindowBranch, { expectError: 'race: another SA row was locked', alsoExpect: 'race: ' }],
    ].map(([name, pl, o]) => ({
      name,
      payload: pl,
      race: {
        s1: `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${trashStatus([S.D, S.X4])}; RESET ROLE;
          DO $w$ DECLARE i int; BEGIN FOR i IN 1..60 LOOP
            IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
            PERFORM pg_sleep(0.1);
          END LOOP; RAISE EXCEPTION 'race: another SA row was locked (s2 never completed)'; END $w$;
          COMMIT;`,
        s2: `${s2Gate} ${asService} UPDATE public.sa_soundoffs SET updated_at = now() WHERE id = '${id(S.X4)}'; INSERT INTO public.race_results VALUES ('s2', 'edited');`,
      },
      check: `${outcome('s1', 'invalid')} ${outcome('s2', 'edited')} ${assert(`${col(S.X4, 'deleted_at')} IS NULL AND ${col(S.D, 'deleted_at')} IS NULL`, 'race: nothing may be trashed')}`,
      ...o,
    })),
  ],
}
