// scripts/sql-arms/20261029100000-sa-correction-reviewer-time.mjs
// SA payroll follow-ups, item A (migration M1): approve a correction request at a DIFFERENT time, in one locked call.
// World = migration A (corrections schema) + B (the plain apply/revert RPCs) + 4b (SA INSERT policy, cap trigger), then M1 is the payload.
// Proves, per guard, an ALLOW and a DENY:
//  (1) happy paths: add_end / add_start / correct_time at the reviewer time; the SA proposed_at is never overwritten; reviewer_proposed_at +
//      decision stamped; images carry the reviewer time; edge shapes accepted (exactly +24h / +48h);
//  (2) an UNCHANGED time (also sub-millisecond different, note NULL) behaves like today: reviewer_proposed_at NULL, the SA's own instant applied;
//  (3) every refusal writes NOTHING and stores NO reviewer time: note_required (NULL / blank), no_time_to_adjust (trash, day-off), shape (before
//      the Start, at the target instant, +24h+1ms, +48h+1ms), time_in_future, time_clash (and a soft-deleted row at that instant does NOT clash),
//      conflict (stale fingerprint; fingerprint taken for the SA time when the edited time reaches a second pay window; target changed),
//      submitted_window (edited time INSIDE a settled period; target period settled; unchanged time in a settled period),
//      actor matrix (forbidden x4, own_record), not_requested (already applied by the plain function, cancelled, applied twice), not_found, 22023 on NULLs;
//  (4) the table CHECK: a reviewer time on a waiting row / a trash row is refused (service_role), an SA session INSERT carrying one is refused (23514) and
//      the same INSERT without it is admitted (so the deny is not vacuous); revert of an adjusted correction restores the rows and keeps the history;
//  (5) grants (service_role only, INVOKER, pinned search_path) + denied calls; the migration is replay-safe; its postcondition bites;
//  (6) MUTATION arms: removing each guard line of the function makes the matching arm red (a control that cannot fail is a vacuous test);
//  (7) RACES on the per-SA lock: adjust-and-apply vs Submit in BOTH orders (+ a control per order with the lock line removed), the edited time
//      reaching a window that Submit is settling, and two OUTCOME arms (labelled; they also contend on row locks): adjusted vs adjusted, plain vs adjusted on one correction.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261029100000_sa_correction_reviewer_time.sql'
const MIG_REQ = 'supabase/migrations/20261014140000_sa_soundoff_correction_requests.sql'
const payload = slice(MIG, '-- BEGIN ADJUSTED', '-- END ADJUSTED')
const requests = slice(MIG_REQ, '-- BEGIN REQUESTS', '-- END REQUESTS')
const FN = 'apply_sa_soundoff_correction_adjusted'
const SIG = `public.${FN}(uuid,uuid,text,text,timestamptz)`

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the M1 payload')
if (/FUNCTION public\.apply_sa_soundoff_correction\(/.test(payload)) throw new Error('M1 must not redefine the plain apply function (4a proofs would stop covering what is live)')
const inFn = (name, from, to, label) => inFnOf(payload, name, from, to, label)
const noLock = inFn(FN, LOCK_RE, '-- lock removed for the control arm', 'noLock')
if (noLock === payload) throw new Error('race control: noLock did not change the payload')
const noNote = inFn(FN, "IF v_rev IS NOT NULL AND (p_decision_note IS NULL OR btrim(p_decision_note) = '') THEN", 'IF false THEN', 'noNote')
const noOverride = inFn(FN, 'IF v_rev IS NOT NULL THEN v_c.proposed_at := v_rev; END IF;', '', 'noOverride')
const noStore = inFn(FN, ', reviewer_proposed_at = v_rev', '', 'noStore')
const noUnchanged = inFn(FN, "IF v_rev = date_trunc('milliseconds', v_c.proposed_at) THEN v_rev := NULL; END IF;", '', 'noUnchanged')
const noTimeKind = inFn(FN, "IF v_c.proposed_at IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'no_time_to_adjust'); END IF;", '', 'noTimeKind')

const { U, E, P, D, S, C, GHOST, ccol, col, kv, stash, snap, unchanged, res, insSo, corr, dmc, settle, expectStatus,
  raceS1, raceS2, outcome, submitCall, CONTROL } = kit

const fixture = `${kit.fixture}
${kit.payload}
${requests}
-- Independent twin of the app: the fingerprint a reviewer sees for an ADJUSTED time = rows in the windows of {target, edited time}.
CREATE FUNCTION public.arm_fp_adj(p_cid uuid, p_rev timestamptz) RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT public.sa_soundoff_fingerprint(c.sa_id, ARRAY[t.submitted_at, p_rev])
          FROM public.sa_soundoff_corrections c JOIN public.sa_soundoffs t ON t.id = c.soundoff_id WHERE c.id = p_cid);
END $$;
`

// ---- helpers ------------------------------------------------------------------------------------------------
const ts = (iso) => `timestamptz '${iso}'`
const colE = (idExpr, c) => `(SELECT s.${c} FROM public.sa_soundoffs s WHERE s.id = ${idExpr})`
const newId = (k) => `(${res(k)}->>'created_soundoff_id')::uuid`
const actorSql = (a) => (a === undefined ? `'${id(U.ADMIN)}'` : a === null ? 'NULL' : typeof a === 'string' ? `'${a}'` : `'${id(a)}'`)
// The adjusted call as an expression. revSql = the SQL of the reviewer time (default: the ISO given); fp defaults to the fingerprint for THAT time.
const adjExpr = (cid, rev, o = {}) => {
  const revSql = o.revSql ?? (rev === null ? 'NULL' : ts(rev))
  const fp = o.fp ?? (rev === null && !o.revSql ? `public.arm_fp('${id(cid)}')` : `public.arm_fp_adj('${id(cid)}', ${revSql})`)
  const note = o.note === undefined ? `'checked the log'` : o.note === null ? 'NULL' : `'${o.note}'`
  return `public.${FN}('${id(cid)}', ${actorSql(o.actor)}, ${fp}, ${note}, ${revSql})`
}
const adj = (k, cid, rev, o) => `${asService} INSERT INTO public.arm_results SELECT '${k}', ${adjExpr(cid, rev, o)}; ${asPostgres}`
const adjStatus = (cid, rev, o) => `(${adjExpr(cid, rev, o)})->>'status'`
const rrun = (k, cid) => `${asService} INSERT INTO public.arm_results SELECT '${k}', public.revert_sa_soundoff_correction('${id(cid)}', '${id(U.ADMIN)}', public.arm_rfp('${id(cid)}'), 'undo'); ${asPostgres}`
// A refusal: right status/detail, NOTHING written (md5 of every sound-off and correction row), the request still waiting with NO reviewer time.
const refusedAdj = (setupSql, cid, rev, status, detail, o = {}) => `${setupSql}
  ${snap('before')}
  ${adj('r', cid, rev, o)}
  ${expectStatus('r', status, detail)}
  ${unchanged('before', 'refused, but something was written')}
  ${assert(`${ccol(cid, 'status')} = 'requested' AND ${ccol(cid, 'reviewer_proposed_at')} IS NULL`, 'a refused adjusted apply must leave the request waiting with NO reviewer time stored')}`
const mutation = (what, pl, base, want) => ({ name: `MUTATION ${what} -> the arm above goes red`, payload: pl, check: base.check, expectError: want })

const ASK = '2026-05-06T09:00:00Z'   // the SA asked for an End at 09:00 on the Start S.A (2026-05-06T00:00Z)
const SET = '2026-05-06T09:30:00Z'   // the reviewer applies 09:30

// ---- happy path bases (reused by the mutation arms) -------------------------------------------------------------
const addEndAdjusted = {
  check: `${corr(C.c1, 'add_end', S.A, ASK)}
    ${adj('r', C.c1, SET, { actor: U.SUPER })}
    ${expectStatus('r', 'applied')}
    ${assert(`${res('r')}->'adjusted' = 'true'::jsonb`, 'the reply must say adjusted')}
    ${assert(`${colE(newId('r'), 'submitted_at')} = ${ts(SET)} AND ${colE(newId('r'), 'type')} = 'end'`, 'the End must be written at the REVIEWER time')}
    ${assert(`${colE(newId('r'), 'created_by_correction_id')} = '${id(C.c1)}' AND ${colE(newId('r'), 'submitted_by')} = '${id(U.SUPER)}'`, 'provenance of the new row')}
    ${assert(`${ccol(C.c1, 'proposed_at')} = ${ts(ASK)}`, 'the SA proposal must never be overwritten')}
    ${assert(`${ccol(C.c1, 'reviewer_proposed_at')} = ${ts(SET)} AND ${ccol(C.c1, 'status')} = 'applied' AND ${ccol(C.c1, 'decision_note')} = 'checked the log' AND ${ccol(C.c1, 'decided_by')} = '${id(U.SUPER)}'`, 'the decision must be stamped with the reviewer time and note')}
    ${assert(`${ccol(C.c1, 'after')}->0->>'submitted_at' = '2026-05-06T09:30:00.000000Z' AND ${ccol(C.c1, 'before')} = '[]'::jsonb`, 'before/after images must show the reviewer time')}`,
}
const unchangedTime = {
  check: `${corr(C.c1, 'add_end', S.A, ASK)}
    ${adj('r', C.c1, ASK, { note: null })}
    ${expectStatus('r', 'applied')}
    ${assert(`${res('r')}->'adjusted' = 'false'::jsonb`, 'an unchanged time is not an adjustment')}
    ${assert(`${ccol(C.c1, 'reviewer_proposed_at')} IS NULL AND ${ccol(C.c1, 'decision_note')} IS NULL AND ${ccol(C.c1, 'status')} = 'applied'`, 'unchanged time: no reviewer time, note optional')}
    ${assert(`${colE(newId('r'), 'submitted_at')} = ${ts(ASK)}`, 'unchanged time: the End goes at the SA time')}`,
}
const noteRequired = { check: refusedAdj(corr(C.c1, 'add_end', S.A, ASK), C.c1, SET, 'invalid', 'note_required', { note: null }) }
const dayOffKind = { check: refusedAdj(corr(C.c1, 'mark_day_off', S.D), C.c1, SET, 'invalid', 'no_time_to_adjust') }

// ---- grants -----------------------------------------------------------------------------------------------
const grantCheck = `${assert(`has_function_privilege('service_role', '${SIG}', 'EXECUTE')`, 'service_role lacks EXECUTE')}
    ${assert(`NOT has_function_privilege('authenticated', '${SIG}', 'EXECUTE')`, 'authenticated has EXECUTE')}
    ${assert(`NOT has_function_privilege('anon', '${SIG}', 'EXECUTE')`, 'anon has EXECUTE')}
    ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = '${SIG}'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC has EXECUTE')}
    ${assert(`(SELECT NOT prosecdef FROM pg_proc WHERE oid = '${SIG}'::regprocedure)`, 'function is SECURITY DEFINER')}
    ${assert(`(SELECT proconfig FROM pg_proc WHERE oid = '${SIG}'::regprocedure) @> ARRAY['search_path=public, pg_temp']`, 'search_path not pinned')}`
const denyCall = `SELECT public.${FN}('${id(C.c1)}', '${id(U.ADMIN)}', 'x', 'n', now());`

// ---- shape edges: [name, kind, target, asked, edited, want] ---------------------------------------------------
const SHAPES = [
  ['add_end edited to BEFORE the Start', 'add_end', S.A, ASK, '2026-05-05T23:59:00Z'],
  ['add_end edited to exactly the Start instant', 'add_end', S.A, ASK, '2026-05-06T00:00:00Z'],
  ['add_end edited to 24h + 1 ms after the Start', 'add_end', S.A, ASK, '2026-05-07T00:00:00.001Z'],
  ['add_start edited to AFTER the End', 'add_start', S.B, '2026-05-12T00:00:00Z', '2026-05-12T10:30:00Z'],
  ['add_start edited to 24h + 1 ms before the End', 'add_start', S.B, '2026-05-12T00:00:00Z', '2026-05-11T09:59:59.999Z'],
  ['correct_time edited to the target instant itself (no change at all)', 'correct_time', S.C, '2026-05-08T00:30:00Z', '2026-05-08T00:00:00Z'],
  ['correct_time edited to 48h + 1 ms away', 'correct_time', S.C, '2026-05-08T00:30:00Z', '2026-05-10T00:00:00.001Z'],
]

export default {
  fixture,
  payload,
  arms: [
    // ===== (1) happy paths ===================================================================================
    { name: 'ALLOW add_end at the reviewer time: End written at 09:30, SA proposed_at untouched, reviewer_proposed_at + note + actor stamped, images show 09:30', ...addEndAdjusted, expect: 'pass' },
    {
      name: 'ALLOW add_start at the reviewer time (SA asked 00:00, reviewer 02:00 on the 12th)',
      check: `${corr(C.c1, 'add_start', S.B, '2026-05-12T00:00:00Z')}
        ${adj('r', C.c1, '2026-05-12T02:00:00Z')} ${expectStatus('r', 'applied')}
        ${assert(`${colE(newId('r'), 'type')} = 'start' AND ${colE(newId('r'), 'submitted_at')} = ${ts('2026-05-12T02:00:00Z')}`, 'the Start must be written at the reviewer time')}
        ${assert(`${ccol(C.c1, 'proposed_at')} = ${ts('2026-05-12T00:00:00Z')} AND ${ccol(C.c1, 'reviewer_proposed_at')} = ${ts('2026-05-12T02:00:00Z')}`, 'proposal kept, reviewer time stored')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW correct_time at the reviewer time: the row MOVES to 00:45 (SA asked 00:30); before/after images exact; created_soundoff_id NULL',
      check: `${corr(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')}
        ${adj('r', C.c1, '2026-05-08T00:45:00Z')} ${expectStatus('r', 'applied')}
        ${assert(`${col(S.C, 'submitted_at')} = ${ts('2026-05-08T00:45:00Z')} AND ${col(S.C, 'last_edited_by')} = '${id(U.ADMIN)}'`, 'the target must move to the reviewer time')}
        ${assert(`${ccol(C.c1, 'before')}->0->>'submitted_at' = '2026-05-08T00:00:00.000000Z' AND ${ccol(C.c1, 'after')}->0->>'submitted_at' = '2026-05-08T00:45:00.000000Z'`, 'images')}
        ${assert(`${res('r')}->>'created_soundoff_id' IS NULL`, 'no row may be created')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW edge: add_end edited to EXACTLY 24h after the Start is accepted (the engine pairs at <= 24h)',
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${adj('r', C.c1, '2026-05-07T00:00:00Z')} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW edge: correct_time edited to EXACTLY 48h away is accepted',
      check: `${corr(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')} ${adj('r', C.c1, '2026-05-10T00:00:00Z')} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW an edited time that crosses the 15th/16th cut-off returns BOTH windows (correct_time S.F 14th -> 15th 12:00Z)',
      check: `${corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z')} ${adj('r', C.c1, '2026-05-15T12:00:00Z')} ${expectStatus('r', 'applied')}
        ${assert(`${res('r')}->'windows' = '[{"start":"2026-05-01","end":"2026-05-15"},{"start":"2026-05-16","end":"2026-05-31"}]'::jsonb`, 'both windows expected')}`,
      expect: 'pass',
    },

    // ===== (2) unchanged time behaves like today =============================================================
    { name: 'ALLOW unchanged time through the adjusted function (note NULL): reviewer_proposed_at stays NULL, adjusted=false, End at the SA time', ...unchangedTime, expect: 'pass' },
    {
      name: 'ALLOW a SUB-MILLISECOND difference is NOT an adjustment: the SA instant (with its microseconds) is applied, no reviewer time, no note needed',
      check: `${corr(C.c1, 'add_end', S.A, '2026-05-06T09:00:00.123456Z')}
        ${adj('r', C.c1, '2026-05-06T09:00:00.123Z', { note: null })} ${expectStatus('r', 'applied')}
        ${assert(`${ccol(C.c1, 'reviewer_proposed_at')} IS NULL AND ${colE(newId('r'), 'submitted_at')} = ${ts('2026-05-06T09:00:00.123456Z')}`, 'sub-ms difference must apply the SA instant untouched')}`,
      expect: 'pass',
    },

    // ===== (3) DENY: every refusal writes nothing and stores no reviewer time =================================
    { name: 'DENY a changed time with NO note -> invalid/note_required (NULL note)', ...noteRequired, expect: 'pass' },
    {
      name: 'DENY a changed time with a BLANK note ("   ") -> invalid/note_required',
      check: refusedAdj(corr(C.c1, 'add_end', S.A, ASK), C.c1, SET, 'invalid', 'note_required', { note: '   ' }),
      expect: 'pass',
    },
    { name: 'DENY mark_day_off has no time to adjust -> invalid/no_time_to_adjust', ...dayOffKind, expect: 'pass' },
    {
      name: 'DENY trash has no time to adjust -> invalid/no_time_to_adjust',
      check: refusedAdj(corr(C.c1, 'trash', S.H), C.c1, '2026-05-20T01:00:00Z', 'invalid', 'no_time_to_adjust'),
      expect: 'pass',
    },
    ...SHAPES.map(([what, kind, target, asked, edited]) => ({
      name: `DENY shape: ${what} -> invalid/shape`,
      check: refusedAdj(corr(C.c1, kind, target, asked), C.c1, edited, 'invalid', 'shape'),
      expect: 'pass',
    })),
    {
      name: 'DENY an edited time in the FUTURE -> invalid/time_in_future (the future check reads the EDITED time; the SA time is in the past)',
      check: refusedAdj(corr(C.c1, 'add_end', S.A, ASK), C.c1, null, 'invalid', 'time_in_future', { revSql: "now() + interval '1 day'" }),
      expect: 'pass',
    },
    {
      name: 'DENY time_clash: another LIVE sound-off of the SA sits exactly at the edited instant (the SA own time is free)',
      check: refusedAdj(`${corr(C.c1, 'add_end', S.A, ASK)} ${insSo(395, E.SA, U.SA, 'day_off', SET, null)}`, C.c1, SET, 'time_clash'),
      expect: 'pass',
    },
    {
      name: 'ALLOW control for the clash: the same row SOFT-DELETED does not clash',
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${insSo(395, E.SA, U.SA, 'day_off', SET, null, 'now()')} ${adj('r', C.c1, SET)} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'DENY stale fingerprint: a row was added after the reviewer looked -> conflict/sound-offs changed, no reviewer time stored',
      check: refusedAdj(`${corr(C.c1, 'add_end', S.A, ASK)} ${stash('fp', `public.arm_fp_adj('${id(C.c1)}', ${ts(SET)})`)} ${insSo(396, E.SA, U.SA, 'day_off', '2026-05-07T01:00:00Z', null)}`,
        C.c1, SET, 'conflict', 'sound-offs changed', { fp: kv('fp') }),
      expect: 'pass',
    },
    {
      name: 'DENY the fingerprint taken for the SA OWN time when the EDITED time reaches a second pay window -> conflict (the fingerprint follows the edited time)',
      check: `${corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z')}
        ${assert(`public.arm_fp('${id(C.c1)}') <> public.arm_fp_adj('${id(C.c1)}', ${ts('2026-05-15T12:00:00Z')})`, 'fixture: the edited time must reach a window the SA time does not')}
        ${refusedAdj('', C.c1, '2026-05-15T12:00:00Z', 'conflict', 'sound-offs changed', { fp: `public.arm_fp('${id(C.c1)}')` })}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW control: the fingerprint taken for the EDITED time (both windows) applies',
      check: `${corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z')} ${adj('r', C.c1, '2026-05-15T12:00:00Z')} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'DENY the target changed since the request (type edited) -> conflict/target changed, no reviewer time stored',
      check: refusedAdj(`${corr(C.c1, 'add_end', S.A, ASK)} UPDATE public.sa_soundoffs SET type = 'end' WHERE id = '${id(S.A)}';`, C.c1, SET, 'conflict', 'target changed', { fp: `public.arm_fp_adj('${id(C.c1)}', ${ts(SET)})` }),
      expect: 'pass',
    },
    // settled periods (D-a guard: the edited time is judged like any other)
    {
      name: 'DENY an edited time INSIDE a settled period (SA asked 14th 12:00Z in an open window, reviewer 15th 12:00Z which lies in the settled 16-31 window) -> submitted_window [0626]',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M2a)}
        ${refusedAdj(corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z'), C.c1, '2026-05-15T12:00:00Z', 'submitted_window')}
        ${assert(`${res('r')}->'periods' = '["0626"]'::jsonb`, 'periods must be [0626]')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW control: the SA OWN time (14th 12:00Z) is fine while 16-31 is settled -> the settled window only blocks the EDITED time',
      check: `${dmc(D.M2a, E.SA, P.M2a)} ${settle(D.M2a)} ${corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z')} ${adj('r', C.c1, '2026-05-14T12:00:00Z', { note: null })} ${expectStatus('r', 'applied')}`,
      expect: 'pass',
    },
    {
      name: 'DENY the TARGET window is settled (1-15 submitted) and the time is edited inside it -> submitted_window [0526]',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${settle(D.M1a)}
        ${refusedAdj(corr(C.c1, 'add_end', S.A, ASK), C.c1, SET, 'submitted_window')}
        ${assert(`${res('r')}->'periods' = '["0526"]'::jsonb`, 'periods must be [0526]')}`,
      expect: 'pass',
    },
    {
      name: 'DENY an UNCHANGED time in a settled period is refused exactly like the plain apply (submitted_window)',
      check: `${dmc(D.M1a, E.SA, P.M1a)} ${settle(D.M1a)}
        ${refusedAdj(corr(C.c1, 'add_end', S.A, ASK), C.c1, ASK, 'submitted_window', undefined, { note: null })}`,
      expect: 'pass',
    },
    // actors
    ...[
      [U.SA, 'forbidden'], [U.PLAIN, 'forbidden'], [U.SA_LINKED, 'forbidden'], [GHOST, 'forbidden'], [U.ADMIN_LINKED, 'own_record'],
    ].map(([actor, want]) => ({
      name: `DENY actor ${actor} on the SA record -> ${want}, nothing written, no reviewer time`,
      check: refusedAdj(corr(C.c1, 'add_end', S.A, ASK), C.c1, SET, want, undefined, { actor }),
      expect: 'pass',
    })),
    ...[U.ADMIN, U.SUPER, U.DEPT].map((actor) => ({
      name: `ALLOW actor ${actor} (admin tier, not the SA own record) applies`,
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${adj('r', C.c1, SET, { actor })} ${expectStatus('r', 'applied')}
        ${assert(`${ccol(C.c1, 'decided_by')} = '${id(actor)}'`, 'decided_by must be the actor')}`,
      expect: 'pass',
    })),
    // states
    {
      name: 'DENY not_requested: already applied by the PLAIN function -> the adjusted call changes nothing and stores no reviewer time',
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${kit.run('a', C.c1)} ${expectStatus('a', 'applied')}
        ${snap('before')} ${adj('r', C.c1, SET)} ${expectStatus('r', 'not_requested')} ${unchanged('before', 'a second decision wrote something')}
        ${assert(`${ccol(C.c1, 'reviewer_proposed_at')} IS NULL`, 'reviewer time attached to an already-decided request')}`,
      expect: 'pass',
    },
    {
      name: 'DENY not_requested: applied twice -> the second is refused, the first reviewer time stands',
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${adj('a', C.c1, SET)} ${expectStatus('a', 'applied')}
        ${snap('before')} ${adj('r', C.c1, '2026-05-06T10:00:00Z')} ${expectStatus('r', 'not_requested')} ${unchanged('before', 'a second adjusted apply wrote something')}
        ${assert(`${ccol(C.c1, 'reviewer_proposed_at')} = ${ts(SET)}`, 'the first reviewer time must stand')}`,
      expect: 'pass',
    },
    {
      name: 'DENY not_requested: a cancelled request',
      check: `${corr(C.c1, 'add_end', S.A, ASK, { status: 'cancelled' })} ${snap('before')} ${adj('r', C.c1, SET)} ${expectStatus('r', 'not_requested')} ${unchanged('before', 'a cancelled request was touched')}
        ${assert(`${ccol(C.c1, 'status')} = 'cancelled' AND ${ccol(C.c1, 'reviewer_proposed_at')} IS NULL`, 'a cancelled request must stay cancelled with no reviewer time')}`,
      expect: 'pass',
    },
    {
      name: 'DENY not_found for an unknown correction id',
      check: `${asService} INSERT INTO public.arm_results SELECT 'r', public.${FN}('${id(998)}', '${id(U.ADMIN)}', 'x', 'n', ${ts(SET)}); ${asPostgres} ${expectStatus('r', 'not_found')}`,
      expect: 'pass',
    },
    ...[
      ['a NULL reviewer time', `'${id(U.ADMIN)}', 'fp', 'n', NULL`],
      ['a NULL actor', `NULL, 'fp', 'n', ${ts(SET)}`],
      ['a NULL fingerprint', `'${id(U.ADMIN)}', NULL, 'n', ${ts(SET)}`],
    ].map(([what, args]) => ({
      name: `DENY ${what} raises 22023 (the app never sends it)`,
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${asService} SELECT public.${FN}('${id(C.c1)}', ${args});`,
      expectError: 'actor, fingerprint and reviewer time are required',
    })),

    // ===== (4) the table CHECK, the SA session, revert ======================================================
    {
      name: 'DENY the CHECK: a reviewer time on a WAITING row is refused even for service_role',
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${asService} UPDATE public.sa_soundoff_corrections SET reviewer_proposed_at = ${ts(SET)} WHERE id = '${id(C.c1)}';`,
      expectError: 'sa_soundoff_corrections_reviewer_time_decided',
    },
    {
      name: 'DENY the CHECK: a reviewer time on a decided TRASH row (no proposed_at) is refused',
      check: `${corr(C.c1, 'trash', S.H)} ${kit.run('a', C.c1)} ${expectStatus('a', 'applied')} ${asService} UPDATE public.sa_soundoff_corrections SET reviewer_proposed_at = ${ts(SET)} WHERE id = '${id(C.c1)}';`,
      expectError: 'sa_soundoff_corrections_reviewer_time_decided',
    },
    (() => {
      const ins = (withTime) => `${asAuth(U.SA)}
        INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, requested_at, target_snapshot${withTime ? ', reviewer_proposed_at' : ''})
        VALUES ('${id(E.SA)}', '${id(S.A)}', 'add_end', ${ts(ASK)}, 'because', 'requested', '${id(U.SA)}', now(), jsonb_build_object('id', '${id(S.A)}')${withTime ? `, ${ts(SET)}` : ''});`
      return { name: 'DENY an SA SESSION insert that carries reviewer_proposed_at -> 23514 from the CHECK (not an RLS 42501: the row passes the policy)', check: ins(true), expectError: 'sa_soundoff_corrections_reviewer_time_decided' }
    })(),
    {
      name: 'ALLOW control: the same SA SESSION insert WITHOUT reviewer_proposed_at is admitted (so the deny above is not vacuous)',
      check: `${asAuth(U.SA)}
        INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, requested_at, target_snapshot)
        VALUES ('${id(E.SA)}', '${id(S.A)}', 'add_end', ${ts(ASK)}, 'because', 'requested', '${id(U.SA)}', now(), jsonb_build_object('id', '${id(S.A)}'));
        ${asPostgres} ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections WHERE soundoff_id = '${id(S.A)}' AND requested_by = '${id(U.SA)}') = 1`, 'the SA request must be stored')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW revert of an ADJUSTED add_end: the created End is soft-deleted, the correction becomes reverted AND keeps its reviewer time (history)',
      check: `${corr(C.c1, 'add_end', S.A, ASK)} ${adj('a', C.c1, SET)} ${expectStatus('a', 'applied')} ${rrun('v', C.c1)} ${expectStatus('v', 'reverted')}
        ${assert(`${colE(`(${res('a')}->>'created_soundoff_id')::uuid`, 'deleted_at')} IS NOT NULL`, 'the created End must be soft-deleted')}
        ${assert(`${ccol(C.c1, 'status')} = 'reverted' AND ${ccol(C.c1, 'reviewer_proposed_at')} = ${ts(SET)}`, 'a reverted correction keeps what the reviewer approved')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW revert of an ADJUSTED correct_time restores the ORIGINAL instant (before image), not the SA proposal',
      check: `${corr(C.c1, 'correct_time', S.C, '2026-05-08T00:30:00Z')} ${adj('a', C.c1, '2026-05-08T00:45:00Z')} ${expectStatus('a', 'applied')} ${rrun('v', C.c1)} ${expectStatus('v', 'reverted')}
        ${assert(`${col(S.C, 'submitted_at')} = ${ts('2026-05-08T00:00:00Z')}`, 'the target must be back at its original instant')}`,
      expect: 'pass',
    },

    // ===== (5) grants, replay, postcondition, plain function untouched ======================================
    { name: `grants: ${FN} — service_role yes; authenticated, anon, PUBLIC no; SECURITY INVOKER with a pinned search_path`, check: grantCheck, expect: 'pass' },
    { name: 'authenticated cannot EXECUTE the adjusted function (permission denied)', check: `${asAuth(U.ADMIN)} ${denyCall}`, expectError: `permission denied for function ${FN}` },
    { name: 'anon cannot EXECUTE the adjusted function (permission denied)', check: `RESET ROLE; SET ROLE anon; ${denyCall}`, expectError: `permission denied for function ${FN}` },
    {
      name: 'the plain apply function is untouched: still service_role only, its source does not mention reviewer_proposed_at',
      check: `${assert(`has_function_privilege('service_role', 'public.apply_sa_soundoff_correction(uuid,uuid,text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.apply_sa_soundoff_correction(uuid,uuid,text,text)', 'EXECUTE')`, 'plain apply grants changed')}
        ${assert(`(SELECT prosrc NOT LIKE '%reviewer_proposed_at%' FROM pg_proc WHERE oid = 'public.apply_sa_soundoff_correction(uuid,uuid,text,text)'::regprocedure)`, 'the plain apply source was modified')}`,
      expect: 'pass',
    },
    { name: 'replay: applying the M1 payload a SECOND time is a clean no-op (column, constraint, function, grants)', setup: payload, check: grantCheck, expect: 'pass' },
    ...[
      ['REVOKE of the adjusted function removed', payload.replace(/REVOKE ALL ON FUNCTION public\.apply_sa_soundoff_correction_adjusted\([^)]*\)\s+FROM PUBLIC, anon, authenticated;\n/, ''), 'authenticated can EXECUTE public.apply_sa_soundoff_correction_adjusted'],
      ['the adjusted function is SECURITY DEFINER', inFn(FN, 'SECURITY INVOKER', 'SECURITY DEFINER', 'definer'), 'is SECURITY DEFINER'],
      ['the adjusted function loses its pinned search_path', inFn(FN, ' SET search_path = public, pg_temp', '', 'path'), 'does not pin search_path'],
      ['the CHECK constraint is never created', payload.replace('IF NOT EXISTS (SELECT 1 FROM pg_constraint', 'IF false AND NOT EXISTS (SELECT 1 FROM pg_constraint'), 'sa_soundoff_corrections_reviewer_time_decided is missing or not validated'],
    ].map(([what, pl, want]) => {
      if (pl === payload) throw new Error(`postcondition arm "${what}": the mutation did not change the payload`)
      return { name: `postcondition: ${what} -> the migration itself refuses`, payload: pl, check: 'SELECT 1;', expectError: want }
    }),

    // ===== (6) MUTATIONS: each guard line removed turns its arm red ========================================
    mutation('the note guard removed', noNote, noteRequired, 'expected invalid / note_required'),
    mutation('the reviewer-time override (v_c.proposed_at := v_rev) removed (the SA time would be applied)', noOverride, addEndAdjusted, 'the End must be written at the REVIEWER time'),
    mutation('the reviewer_proposed_at write removed from the final UPDATE', noStore, addEndAdjusted, 'the decision must be stamped with the reviewer time and note'),
    mutation('the "same instant is not a change" rule removed', noUnchanged, unchangedTime, 'expected applied for r'),
    mutation('the no-time-kind guard removed (the table CHECK is then the last line of defence and refuses the write)', noTimeKind, dayOffKind, 'sa_soundoff_corrections_reviewer_time_decided'),

    // ===== (7) RACES ========================================================================================
    // adjust-and-apply HELD, Submit second: Submit blocks on the per-SA advisory lock until the apply commits, then submits.
    {
      name: 'LOCK NECESSITY vs Submit (adjusted apply held): submit_sa_payroll_dmc for the same SA blocks on the advisory lock until the apply commits, then submits',
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, ASK)}`,
      race: { s1: raceS1(adjStatus(C.c1, SET), true), s2: raceS2(submitCall(D.M1a)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'submitted')}
        ${assert(`(SELECT submitted_at FROM public.sa_payroll_dmcs WHERE id = '${id(D.M1a)}') IS NOT NULL`, 'race: the DMC must be submitted')}
        ${assert(`${ccol(C.c1, 'status')} = 'applied' AND ${ccol(C.c1, 'reviewer_proposed_at')} = ${ts(SET)}`, 'race: the correction must be applied with its reviewer time')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL vs Submit (adjusted apply held): per-SA lock removed -> Submit is never blocked -> race did not happen',
      payload: noLock,
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, ASK)}`,
      race: { s1: raceS1(adjStatus(C.c1, SET), true), s2: raceS2(submitCall(D.M1a)) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'submitted')}`,
      ...CONTROL,
    },
    // Submit HELD, adjusted apply second: the apply waits, then REFUSES — a corrected time can never land in a window being submitted.
    {
      name: 'LOCK NECESSITY vs Submit (Submit held): the adjusted apply blocks until the submit commits and then REFUSES with submitted_window; nothing written, no reviewer time stored',
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, ASK)}
        ${stash('fpa', `public.arm_fp_adj('${id(C.c1)}', ${ts(SET)})`)}`,
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(adjStatus(C.c1, SET, { fp: kv('fpa') })) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}
        ${assert(`${ccol(C.c1, 'status')} = 'requested' AND ${ccol(C.c1, 'reviewer_proposed_at') } IS NULL`, 'race: the request must stay waiting with no reviewer time')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE created_by_correction_id IS NOT NULL) = 0`, 'race: a row was added to a submitted window')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL vs Submit (Submit held): without the per-SA lock the adjusted apply is never blocked -> race did not happen',
      payload: noLock,
      inject: `${dmc(D.M1a, E.SA, P.M1a)} ${corr(C.c1, 'add_end', S.A, ASK)}
        ${stash('fpa', `public.arm_fp_adj('${id(C.c1)}', ${ts(SET)})`)}`,
      race: { s1: raceS1(submitCall(D.M1a), true), s2: raceS2(adjStatus(C.c1, SET, { fp: kv('fpa') })) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}`,
      ...CONTROL,
    },
    // The case only an ADJUSTED time has: the SA asked inside an open window, the reviewer's time lies in the window Submit is settling.
    {
      name: 'LOCK NECESSITY vs Submit, EDITED time in the window being submitted (SA asked 14th 12:00Z, reviewer 15th 12:00Z, Submit holds the 16-31 DMC): refused submitted_window [0626]',
      inject: `${dmc(D.M2a, E.SA, P.M2a)} ${corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z')}
        ${stash('fpx', `public.arm_fp_adj('${id(C.c1)}', ${ts('2026-05-15T12:00:00Z')})`)}
        ${assert(`public.arm_fp('${id(C.c1)}') <> ${kv('fpx')}`, 'fixture: the edited time must reach the window being submitted')}`,
      race: { s1: raceS1(submitCall(D.M2a), true), s2: raceS2(adjStatus(C.c1, '2026-05-15T12:00:00Z', { fp: kv('fpx') })) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}
        ${assert(`${ccol(C.c1, 'status')} = 'requested' AND ${ccol(C.c1, 'reviewer_proposed_at')} IS NULL AND ${col(S.F, 'submitted_at')} = ${ts('2026-05-14T00:00:00Z')}`, 'race: nothing may have moved')}`,
      expect: 'pass',
    },
    {
      name: 'LOCK NECESSITY CONTROL, edited time in the window being submitted: per-SA lock removed -> race did not happen',
      payload: noLock,
      inject: `${dmc(D.M2a, E.SA, P.M2a)} ${corr(C.c1, 'correct_time', S.F, '2026-05-14T12:00:00Z')}
        ${stash('fpx', `public.arm_fp_adj('${id(C.c1)}', ${ts('2026-05-15T12:00:00Z')})`)}`,
      race: { s1: raceS1(submitCall(D.M2a), true), s2: raceS2(adjStatus(C.c1, '2026-05-15T12:00:00Z', { fp: kv('fpx') })) },
      check: `${outcome('s1', 'submitted')} ${outcome('s2', 'submitted_window')}`,
      ...CONTROL,
    },
    // OUTCOME arms (not lock proofs: both sides also contend on row locks) — labelled as such.
    {
      name: 'RACE (OUTCOME arm, not a lock proof): two adjusted applies for the same SA in overlapping windows — the second sees the first and returns conflict',
      inject: `${corr(C.c1, 'add_end', S.A, ASK)} ${corr(C.c2, 'add_end', S.D, '2026-05-09T09:00:00Z')}
        ${stash('fp2', `public.arm_fp_adj('${id(C.c2)}', ${ts('2026-05-09T09:30:00Z')})`)}`,
      race: { s1: raceS1(adjStatus(C.c1, SET), true), s2: raceS2(adjStatus(C.c2, '2026-05-09T09:30:00Z', { fp: kv('fp2') })) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'conflict')}
        ${assert(`${ccol(C.c2, 'status')} = 'requested' AND ${ccol(C.c2, 'reviewer_proposed_at')} IS NULL AND ${ccol(C.c1, 'reviewer_proposed_at')} = ${ts(SET)}`, 'race: only the first reviewer time may be stored')}`,
      expect: 'pass',
    },
    {
      name: 'RACE (OUTCOME arm): reviewer A approves the SA time (plain apply) while reviewer B approves a DIFFERENT time — B is refused not_requested and NO reviewer time is attached to A decision',
      inject: `${corr(C.c1, 'add_end', S.A, ASK)} ${stash('fpb', `public.arm_fp_adj('${id(C.c1)}', ${ts(SET)})`)}`,
      race: { s1: raceS1(kit.applyCall(C.c1), true), s2: raceS2(adjStatus(C.c1, SET, { fp: kv('fpb') })) },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'not_requested')}
        ${assert(`${ccol(C.c1, 'reviewer_proposed_at')} IS NULL AND ${ccol(C.c1, 'decision_note')} = 'race'`, 'race: reviewer B time leaked onto reviewer A decision')}
        ${assert(`(SELECT submitted_at FROM public.sa_soundoffs WHERE created_by_correction_id = '${id(C.c1)}') = ${ts(ASK)}`, 'race: the End must be at the SA time A approved')}`,
      expect: 'pass',
    },
  ],
}
