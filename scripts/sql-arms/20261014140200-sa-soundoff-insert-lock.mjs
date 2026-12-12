// scripts/sql-arms/20261014140200-sa-soundoff-insert-lock.mjs
// GitHub #1490 (SA payroll PR 4b, folded follow-up FU-1) — enforce_sa_soundoff_end_open_start: a BEFORE INSERT row trigger on
// sa_soundoffs that, for an End filed by the SA's own `authenticated` session, takes the per-SA advisory lock and re-checks under it
// that a Start is still open (findOpenSaStart's rule), so an End can never land after a reviewer's Trash / Edit of its Start.
// The world is migration A + B (4a) + M-1 (4b requests, for the cap-trigger probes) plus a few extra people, exactly like the M-1 arm file.
// Proves: (1) THE RACE: s1 = a reviewer's Trash correction holds its transaction, s2 = the SA's End insert BLOCKS on the advisory lock
// and is then refused with sa_end_start_changed -> no orphan End. CONTROLS: the same arm with the lock line removed (s2 never blocks ->
// "race did not happen"), and with the trigger dropped altogether = today's code: the End is inserted and the orphan is OBSERVED (red);
// (2) the re-check itself: an ordinary End with a live Start passes (primary and linked login); no Start / only a soft-deleted Start /
// a Start turned into a day-off / a Start already closed by a later End -> refused; Start / day-off inserts are never checked; service_role,
// postgres and no-JWT End inserts are never checked; (3) the trigger never queues on a foreign SA's key nor on a Start / day-off insert
// (+ controls); (4) lock-order probes against 4a apply (both directions), revert, submit_sa_payroll_dmc and the M-1 cap trigger (both
// directions); (5) the function is born closed, SECURITY DEFINER with a pinned search_path, and fires FIRST of the row triggers; the migration's own
// postcondition bites; (6) idempotent; (7) two concurrent Ends of ONE submission (same client_submission_id): the loser is refused by the
// trigger (it runs BEFORE the unique index) and the winner's row is findable by client_submission_id, which is what the action's re-probe uses.
// NOT proved here: the reason for SECURITY DEFINER (the re-check must not depend on the caller's sa_soundoffs read policy) - the fixture has no RLS on
// sa_soundoffs, so INVOKER would pass every arm too. It is covered by the prod rehearsal / role smoke (Task 12); do not flip it to INVOKER to match the cap trigger.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { kit } from './20261010100100-sa-soundoff-corrections-rpcs.mjs'
import { slice, LOCK_RE, inFn as inFnOf, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261014140200_sa_soundoff_insert_lock.sql'
const MIG_M1 = 'supabase/migrations/20261014140000_sa_soundoff_correction_requests.sql'
const payload = slice(MIG, '-- BEGIN INSERT LOCK', '-- END INSERT LOCK')
const m1 = slice(MIG_M1, '-- BEGIN REQUESTS', '-- END REQUESTS')
const FN = 'enforce_sa_soundoff_end_open_start'
const TRG = 'a_sa_soundoff_end_open_start'
const SO_TBL = 'public.sa_soundoffs'
const REFUSED = 'sa_end_start_changed'

if (!LOCK_RE.test(payload)) throw new Error('race control: per-SA lock line not found in the migration payload')
const inFn = (from, to, label) => inFnOf(payload, FN, from, to, label)
const noLock = inFn(LOCK_RE, "-- lock removed for the control arm (text kept for the prosrc postcondition): pg_advisory_xact_lock(hashtext('sa_payroll_sa:'", 'noLock')
if (noLock === payload) throw new Error('race control: noLock did not change the payload')
// The function exactly as shipped but WITHOUT the lock line (no comment left behind): for the postcondition arm.
const noLockFn = (() => {
  const p = inFn(LOCK_RE, '', 'noLockFn')
  const i = p.indexOf('CREATE OR REPLACE FUNCTION public.' + FN)
  return p.slice(i, p.indexOf('\n$$;', i) + 4)
})()
const noOwnerOnly = inFn('IF v_uid IS NULL OR NOT EXISTS (', 'IF v_uid IS NULL OR false AND NOT EXISTS (', 'noOwnerOnly')
const noEndOnly = inFn("OR NEW.type <> 'end'", 'OR false', 'noEndOnly')
const noRecheck = inFn('IF v_start_at IS NULL OR EXISTS (', 'IF false AND v_start_at IS NULL OR EXISTS (', 'noRecheck')
const noClosedCheck = inFn('IF v_start_at IS NULL OR EXISTS (', 'IF v_start_at IS NULL OR false AND EXISTS (', 'noClosedCheck')
const post = payload.slice(payload.indexOf('DO $post$'), payload.lastIndexOf('-- END INSERT LOCK'))
if (!post.startsWith('DO $post$') || !post.includes('END $post$;')) throw new Error('postcondition block not found in the payload')

const { U, E, C, P, stash, kv, corr, dmc, insSo, run, expectStatus, waitForS2, s2Gate, raceS1, raceS2, outcome, applyCall, submitCall, CONTROL } = kit

const X = { SA: 31, LINK: 32 }                // auth users: the SA of this file and a linked login
const EX = { SA: 121 }                        // employees: ONE open Start, nothing else
const SOE = { START1: 452, EARLY: 453, LATE: 454 }
const DEND = 515                               // a DMC of EX.SA (period M1a)

const fixture = `${kit.fixture}
${kit.payload}
${m1}
INSERT INTO auth.users VALUES ('${id(X.SA)}'), ('${id(X.LINK)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(X.SA)}',  ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(X.LINK)}', ARRAY['guard','supervisor','sa'], 'active');
INSERT INTO public.employees VALUES ('${id(EX.SA)}', '${id(X.SA)}', ARRAY['${id(X.LINK)}'::uuid]);
-- ONE open Start for the End-filing SA (2026-05-06, inside the May 1-15 window).
${insSo(SOE.START1, EX.SA, X.SA, 'start', '2026-05-06T00:00:00Z')}
-- The app's role may INSERT a sound-off (the live policy "sa_soundoffs: sa insert" is submitted_by = auth.uid(); the fixture has no RLS on it).
ALTER TABLE ${SO_TBL} ADD COLUMN client_submission_id text;
ALTER TABLE ${SO_TBL} ADD CONSTRAINT sa_soundoffs_client_submission_id_key UNIQUE (client_submission_id);
GRANT INSERT ON ${SO_TBL} TO authenticated;
GRANT SELECT ON public.arm_kv, public.race_results TO authenticated;
`

// ---- SQL helpers ---------------------------------------------------------------------------------
const insSa = (sa, by, type, shift = 'DS') => `INSERT INTO ${SO_TBL} (sa_id, submitted_by, status, type, shift) VALUES ('${id(sa)}', '${id(by)}', '${type === 'day_off' ? 'day_off' : 'on_duty'}', '${type}', ${type === 'day_off' ? 'NULL' : `'${shift}'`});`
const endIns = (who = X.SA, sa = EX.SA) => insSa(sa, who, 'end')
const asEnd = (who = X.SA, sa = EX.SA) => `${asAuth(who)} ${endIns(who, sa)} ${asPostgres}`
const endCsid = (csid) => `INSERT INTO ${SO_TBL} (sa_id, submitted_by, status, type, shift, client_submission_id) VALUES ('${id(EX.SA)}', '${id(X.SA)}', 'on_duty', 'end', 'DS', '${csid}');`
const endsOf = (sa = EX.SA) => `(SELECT count(*) FROM ${SO_TBL} WHERE sa_id = '${id(sa)}' AND type = 'end' AND deleted_at IS NULL)`
// An End with no live Start before it: what the race leaves behind.
const orphanEnds = `(SELECT count(*) FROM ${SO_TBL} e WHERE e.sa_id = '${id(EX.SA)}' AND e.type = 'end' AND e.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM ${SO_TBL} s WHERE s.sa_id = e.sa_id AND s.type = 'start' AND s.deleted_at IS NULL AND s.submitted_at < e.submitted_at))`
const reqIns = `INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, reason, requested_by, target_snapshot)
  VALUES ('${id(EX.SA)}', '${id(SOE.START1)}', 'trash', 'because', auth.uid(), '{"k":1}'::jsonb);`
const trashStart = `${corr(C.c1, 'trash', SOE.START1)}`
const earlyTrash = `${insSo(SOE.EARLY, EX.SA, X.SA, 'start', '2026-05-02T00:00:00Z')} ${corr(C.c1, 'trash', SOE.EARLY)}`
const revertCall = (cid, fp) => `(public.revert_sa_soundoff_correction('${id(cid)}', '${id(U.ADMIN)}', ${fp}, 'race'))->>'status'`
// An End that must be refused with sa_end_start_changed (inside a DO block so the arm continues).
const refusedEnd = (who = X.SA) => `${asAuth(who)} DO $x$ BEGIN ${endIns(who)} RAISE EXCEPTION 'the End was not refused'; EXCEPTION WHEN OTHERS THEN IF SQLERRM <> '${REFUSED}' THEN RAISE; END IF; END $x$; ${asPostgres}`
const s1Holds = (sql) => `BEGIN; ${sql} ${waitForS2(true)} COMMIT;`

// s1's "stay open until s2 has FINISHED" wait (a non-blocked s2 finishes at once; a queued one never does, and s1 reports it).
const waitUntilS2Finished = (msg) => `DO $w$ DECLARE i int; BEGIN
      FOR i IN 1..100 LOOP
        IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
        PERFORM pg_sleep(0.1);
      END LOOP;
      RAISE EXCEPTION '${msg}';
    END $w$;`
// Hold the per-SA key of `holdSa` from s1 until s2 has FINISHED; s2 (an SA session) does `sql` and reports its error text (or NO ERROR) into race_results.
const holdKeyRace = (holdSa, s2sql) => ({
  s1: `BEGIN; RESET ROLE; SELECT pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || '${id(holdSa)}'::text));
    ${waitUntilS2Finished('race: s2 never finished (it queued on the held advisory lock)')}
    COMMIT;`,
  s2: `${s2Gate} ${asAuth(X.SA)}
    DO $x$ BEGIN ${s2sql} PERFORM set_config('arm.err', 'NO ERROR', false);
    EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLERRM, false); END $x$;
    RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
})
const NEVER_FINISHED = 'race: s2 never finished'

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful ====================================================================================
    {
      name: 'fixture faithful: BEFORE the migration the SA\'s End is inserted whatever happened to the Start (today\'s code: no lock, no re-check)',
      payload: '',
      inject: `${asService} UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}'; ${asPostgres}`,
      check: `${asEnd()} ${assert(`${orphanEnds} = 1`, 'the orphan End was not written')}`,
      expect: 'pass',
    },
    {
      name: 'fixture faithful: sa_soundoffs carries the option_list statement lock and the 4a provenance guard next to the new trigger, and ours sorts FIRST of the BEFORE INSERT row triggers',
      check: `${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '${SO_TBL}'::regclass AND tgname = 'option_list_lock_soundoffs')`, 'option_list statement trigger missing')}
        ${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '${SO_TBL}'::regclass AND tgname = 'trg_sa_soundoffs_provenance_guard')`, 'provenance guard missing')}
        ${assert(`(SELECT t.tgname FROM pg_trigger t WHERE t.tgrelid = '${SO_TBL}'::regclass AND NOT t.tgisinternal AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2 AND t.tgtype & 4 = 4
                   ORDER BY t.tgname COLLATE "C" LIMIT 1) = '${TRG}'`, 'the lock trigger does not fire first')}`,
      expect: 'pass',
    },

    // ===== THE RACE (#1490) =====================================================================================
    {
      name: 'RACE #1490 (two sessions): s1 = reviewer Trash of the open Start holds before commit; s2 = the SA\'s End BLOCKS on the advisory lock, then is refused sa_end_start_changed; no orphan End exists',
      inject: trashStart,
      race: { s1: raceS1(applyCall(C.c1), true), s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()}` },
      check: `${outcome('s1', 'applied')}
        ${assert(`(SELECT deleted_at IS NOT NULL FROM ${SO_TBL} WHERE id = '${id(SOE.START1)}')`, 'race: the Start must be trashed')}
        ${assert(`${endsOf()} = 0`, 'race: no End may exist after the Trash')}
        ${assert(`${orphanEnds} = 0`, 'race: orphan End observed')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE #1490, linked login: the same race with the End filed from the SA\'s LINKED login -> blocks, then refused',
      inject: trashStart,
      race: { s1: raceS1(applyCall(C.c1), true), s2: `${s2Gate} ${asAuth(X.LINK)} ${endIns(X.LINK)}` },
      check: `${outcome('s1', 'applied')} ${assert(`${orphanEnds} = 0`, 'race: orphan End observed')}`,
      expectError: REFUSED,
    },
    {
      name: 'RACE #1490 CONTROL: the same arm with the pg_advisory_xact_lock line removed -> s2 is never blocked -> race did not happen (without it the race arm could not fail)',
      payload: noLock,
      inject: trashStart,
      race: { s1: raceS1(applyCall(C.c1), true), s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()}` },
      check: `${outcome('s1', 'applied')} ${assert(`${orphanEnds} = 0`, 'race: orphan End observed')}`,
      ...CONTROL,
    },
    {
      name: 'RACE #1490 CONTROL (today\'s code): the trigger is dropped -> s2 inserts its End while the Trash is uncommitted -> the ORPHAN End is observed after both commit (red)',
      inject: `${trashStart} DROP TRIGGER ${TRG} ON ${SO_TBL};`,
      race: {
        // s1 commits only after s2 has finished (a non-blocked s2 finishes at once), instead of waiting for s2 to block.
        s1: `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${applyCall(C.c1)}; RESET ROLE;
          ${waitUntilS2Finished('race did not happen: s2 never finished')}
          COMMIT;`,
        s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()} RESET ROLE; INSERT INTO public.race_results VALUES ('s2', 'inserted');`,
      },
      check: `${outcome('s1', 'applied')} ${outcome('s2', 'inserted')} ${assert(`${orphanEnds} = 0`, 'race: orphan End observed')}`,
      expectError: 'race: orphan End observed',
    },
    {
      name: 'RACE (End first): s1 = the SA\'s End holds before commit; s2 = the Trash blocks on the advisory lock, then applies; the End stays (it was filed while the Start was open)',
      inject: trashStart,
      race: { s1: s1Holds(`${asAuth(X.SA)} ${endIns()}`), s2: raceS2(applyCall(C.c1)) },
      check: `${outcome('s2', 'applied')} ${assert(`${endsOf()} = 1`, 'race: the End must exist')}`,
      expect: 'pass',
    },

    // ===== the re-check itself ==================================================================================
    {
      name: 'an ordinary End with a live open Start passes (the trigger changes nothing for the normal case)',
      check: `${asEnd()} ${assert(`${endsOf()} = 1 AND ${orphanEnds} = 0`, 'the ordinary End was not written')}`,
      expect: 'pass',
    },
    {
      name: 'the SA\'s LINKED login files the End with a live open Start -> passes',
      check: `${asEnd(X.LINK)} ${assert(`${endsOf()} = 1`, 'the linked login End was not written')}`,
      expect: 'pass',
    },
    {
      name: 'an End with NO Start at all -> sa_end_start_changed',
      inject: `DELETE FROM ${SO_TBL} WHERE id = '${id(SOE.START1)}';`,
      check: asEnd(),
      expectError: REFUSED,
    },
    {
      name: 'an End when the only Start is soft-deleted (Trashed) -> sa_end_start_changed, nothing written',
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: asEnd(),
      expectError: REFUSED,
    },
    {
      name: 'an End when the Start was turned into a day-off (mark_day_off / Edit) -> sa_end_start_changed',
      inject: `UPDATE ${SO_TBL} SET type = 'day_off', status = 'day_off', shift = NULL WHERE id = '${id(SOE.START1)}';`,
      check: asEnd(),
      expectError: REFUSED,
    },
    {
      name: 'an End when the latest Start is already closed by a later End (a double submit) -> sa_end_start_changed; exactly one End exists',
      check: `${asEnd()} ${refusedEnd()} ${assert(`${endsOf()} = 1`, 'exactly one End must exist')}`,
      expect: 'pass',
    },
    {
      name: 'a SOFT-DELETED later End does not count as closing the Start -> a new End passes (findOpenSaStart ignores deleted rows)',
      inject: `${insSo(SOE.LATE, EX.SA, X.SA, 'end', '2026-05-06T10:00:00Z')} UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.LATE)}';`,
      check: `${asEnd()} ${assert(`${endsOf()} = 1`, 'the End was not written')}`,
      expect: 'pass',
    },
    {
      name: 'the LATEST Start decides: an older Start closed by an older End and a NEWER open Start -> an End passes; a second End after the newer Start closed -> refused',
      inject: `${insSo(SOE.EARLY, EX.SA, X.SA, 'start', '2026-05-01T00:00:00Z')} ${insSo(SOE.LATE, EX.SA, X.SA, 'end', '2026-05-05T10:00:00Z')}`,
      check: `${asEnd()} ${refusedEnd()}`,
      expect: 'pass',
    },
    {
      name: 'a Start / day-off insert is never checked: even with the only Start Trashed, the SA\'s own Start and day-off pass',
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: `${asAuth(X.SA)} ${insSa(EX.SA, X.SA, 'start')} ${insSa(EX.SA, X.SA, 'day_off')} ${asPostgres}
        ${assert(`(SELECT count(*) FROM ${SO_TBL} WHERE sa_id = '${id(EX.SA)}' AND deleted_at IS NULL) = 2`, 'the Start and the day-off must both be written')}`,
      expect: 'pass',
    },
    {
      name: 'service_role is never checked: an End with no Start passes (4a apply\'s add_end, merge, imports)',
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: `${asService} ${endIns()} ${asPostgres} ${assert(`${orphanEnds} = 1`, 'the service-role End was refused')}`,
      expect: 'pass',
    },
    {
      name: 'a session with no JWT claim (cron, migration, psql) is never checked: an End with no Start passes',
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: `${asPostgres} ${endIns()} ${assert(`${orphanEnds} = 1`, 'the claimless End was refused')}`,
      expect: 'pass',
    },
    {
      name: 'the role is the JWT ROLE alone: a service_role session whose claims carry the SA\'s sub is never checked either',
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"sub":"${id(X.SA)}","role":"service_role"}', false);
        ${endIns()} ${asPostgres} ${assert(`${orphanEnds} = 1`, 'the service-role End was refused')}`,
      expect: 'pass',
    },
    {
      name: 're-check CONTROL: the open-Start re-check removed -> an End with a Trashed Start passes (the "soft-deleted" arm above bites on the re-check, not on the lock)',
      payload: noRecheck,
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: `${asEnd()} ${assert(`${endsOf()} = 0`, 'control: the End was inserted, so the re-check is what refuses')}`,
      expectError: 'control: the End was inserted',
    },
    {
      name: 're-check CONTROL: the "a later End closes the Start" half removed -> a double End passes (the "already closed" arm bites on that half)',
      payload: noClosedCheck,
      check: `${asEnd()} ${asEnd()} ${assert(`${endsOf()} = 1`, 'control: the second End was inserted')}`,
      expectError: 'control: the second End was inserted',
    },

    // ===== the trigger never queues where it must not ===========================================================
    {
      name: 'does not lock another SA\'s key: an End the caller files for ANOTHER SA\'s record finishes while that SA\'s advisory lock is held by s1',
      race: holdKeyRace(E.OTHER, endIns(X.SA, E.OTHER)),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: 'does not lock another SA\'s key CONTROL: without the owner-only early return s2 queues on the foreign lock -> the holder reports it',
      payload: noOwnerOnly,
      race: holdKeyRace(E.OTHER, endIns(X.SA, E.OTHER)),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },
    {
      name: 'does not lock for a Start / day-off: the SA\'s own Start and day-off finish while the SA\'s OWN advisory lock is held by s1',
      race: holdKeyRace(EX.SA, `${insSa(EX.SA, X.SA, 'start')} ${insSa(EX.SA, X.SA, 'day_off')}`),
      check: outcome('s2', 'NO ERROR'),
      expect: 'pass',
    },
    {
      name: 'does not lock for a Start / day-off CONTROL: without the End-only early return the SA\'s Start queues on its own lock -> the holder reports it',
      payload: noEndOnly,
      race: holdKeyRace(EX.SA, `${insSa(EX.SA, X.SA, 'start')}`),
      check: outcome('s2', 'NO ERROR'),
      expectError: NEVER_FINISHED,
    },

    // ===== deadlock probes ======================================================================================
    {
      name: 'deadlock probe vs 4a apply (apply holds): an End waits on the SA advisory lock only and completes after apply commits (the End\'s own Start is untouched)',
      inject: earlyTrash,
      race: { s1: raceS1(applyCall(C.c1), true), s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()}` },
      check: `${outcome('s1', 'applied')} ${assert(`${endsOf()} = 1 AND ${orphanEnds} = 0`, 'race: the End must exist after apply committed')}`,
      expect: 'pass',
    },
    {
      name: 'deadlock probe vs 4a apply (reverse order, the End insert holds): apply waits on the SA advisory lock only and completes after the End commits',
      inject: earlyTrash,
      race: { s1: s1Holds(`${asAuth(X.SA)} ${endIns()}`), s2: raceS2(applyCall(C.c1)) },
      check: `${outcome('s2', 'applied')} ${assert(`${endsOf()} = 1`, 'race: the End must exist')}`,
      expect: 'pass',
    },
    {
      name: 'deadlock probe vs 4a revert (revert holds): an End waits on the SA advisory lock only and completes after revert commits',
      inject: `${earlyTrash} ${run('a1', C.c1)} ${expectStatus('a1', 'applied')} ${stash('rfp', `public.arm_rfp('${id(C.c1)}')`)}`,
      race: { s1: raceS1(revertCall(C.c1, kv('rfp')), true), s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()}` },
      check: `${outcome('s1', 'reverted')} ${assert(`${endsOf()} = 1`, 'race: the End must exist after revert committed')}`,
      expect: 'pass',
    },
    {
      name: 'deadlock probe vs submit_sa_payroll_dmc (Submit holds): an End waits on the SA advisory lock only and completes after Submit commits',
      inject: dmc(DEND, EX.SA, P.M1a),
      race: { s1: raceS1(submitCall(DEND), true), s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()}` },
      check: `${outcome('s1', 'submitted')} ${assert(`${endsOf()} = 1`, 'race: the End must exist after Submit committed')}`,
      expect: 'pass',
    },
    {
      name: 'deadlock probe vs submit_sa_payroll_dmc (reverse order, the End insert holds): Submit waits on the SA advisory lock only and completes after the End commits',
      inject: dmc(DEND, EX.SA, P.M1a),
      race: { s1: s1Holds(`${asAuth(X.SA)} ${endIns()}`), s2: raceS2(submitCall(DEND)) },
      check: `${outcome('s2', 'submitted')} ${assert(`${endsOf()} = 1`, 'race: the End must exist')}`,
      expect: 'pass',
    },
    {
      name: 'deadlock probe vs the M-1 cap trigger (the correction request holds): an End waits on the SA advisory lock only and completes after the request commits',
      race: { s1: s1Holds(`${asAuth(X.SA)} ${reqIns}`), s2: `${s2Gate} ${asAuth(X.SA)} ${endIns()}` },
      check: `${assert(`${endsOf()} = 1`, 'race: the End must exist')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EX.SA)}') = 1`, 'race: the request must exist')}`,
      expect: 'pass',
    },
    {
      name: 'deadlock probe vs the M-1 cap trigger (reverse order, the End insert holds): the request waits on the SA advisory lock only and completes after the End commits',
      race: { s1: s1Holds(`${asAuth(X.SA)} ${endIns()}`), s2: `${s2Gate} ${asAuth(X.SA)} ${reqIns}` },
      check: `${assert(`${endsOf()} = 1`, 'race: the End must exist')}
        ${assert(`(SELECT count(*) FROM public.sa_soundoff_corrections WHERE sa_id = '${id(EX.SA)}') = 1`, 'race: the request must exist')}`,
      expect: 'pass',
    },

    // ===== two concurrent Ends of ONE submission (double tap / offline replay overlapping a live resend) ===========
    {
      name: 'same submission twice: s1 files the End (client_submission_id cs-1) and holds; s2 files the SAME End, blocks on the advisory lock, then is refused sa_end_start_changed (the trigger runs before the unique index); one row exists and a probe by client_submission_id finds the winner',
      race: { s1: s1Holds(`${asAuth(X.SA)} ${endCsid('cs-1')}`), s2: `${s2Gate} ${asAuth(X.SA)} ${endCsid('cs-1')}` },
      check: `${assert(`${endsOf()} = 1`, 'race: exactly one End may exist')}
        ${assert(`(SELECT count(*) FROM ${SO_TBL} WHERE client_submission_id = 'cs-1') = 1`, 'race: the winner must be findable by client_submission_id')}`,
      expectError: REFUSED,
    },

    // ===== born closed / catalog ================================================================================
    {
      name: 'grants: enforce_sa_soundoff_end_open_start — authenticated, anon and PUBLIC cannot EXECUTE it; SECURITY DEFINER with a pinned search_path; the trigger is enabled BEFORE INSERT FOR EACH ROW',
      check: `${assert(`NOT has_function_privilege('authenticated', 'public.${FN}()', 'EXECUTE')`, 'authenticated can EXECUTE the function')}
        ${assert(`NOT has_function_privilege('anon', 'public.${FN}()', 'EXECUTE')`, 'anon can EXECUTE the function')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.${FN}()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')`, 'PUBLIC can EXECUTE the function')}
        ${assert(`(SELECT prosecdef FROM pg_proc WHERE oid = 'public.${FN}()'::regprocedure)`, 'the function is not SECURITY DEFINER')}
        ${assert(`(SELECT proconfig FROM pg_proc WHERE oid = 'public.${FN}()'::regprocedure) @> ARRAY['search_path=public, pg_temp']`, 'search_path not pinned')}
        ${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${TRG}' AND tgrelid = '${SO_TBL}'::regclass AND tgenabled = 'O' AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4)`, 'trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW')}`,
      expect: 'pass',
    },
    {
      name: 'authenticated cannot call the trigger function directly (permission denied)',
      check: `${asAuth(X.SA)} SELECT public.${FN}();`,
      expectError: `permission denied for function ${FN}`,
    },
    {
      name: 'the migration adds no table privilege and no policy: sa_soundoffs grants for authenticated are unchanged (SELECT, INSERT from the fixture)',
      check: assert(`(SELECT array_agg(DISTINCT x.privilege_type::text ORDER BY x.privilege_type::text) FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                      WHERE c.oid = '${SO_TBL}'::regclass AND x.grantee = 'authenticated'::regrole::oid) = ARRAY['INSERT', 'SELECT']`, 'authenticated grants on sa_soundoffs changed'),
      expect: 'pass',
    },
    ...[
      ['the trigger is dropped', `DROP TRIGGER ${TRG} ON ${SO_TBL};`, 'end-open-start trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW'],
      ['the trigger is disabled', `ALTER TABLE ${SO_TBL} DISABLE TRIGGER ${TRG};`, 'end-open-start trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW'],
      ['another BEFORE INSERT row trigger sorts ahead of it', `CREATE TRIGGER "0_early" BEFORE INSERT ON ${SO_TBL} FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();`, 'a BEFORE INSERT row trigger sorts ahead of the SA lock trigger: 0_early'],
      ['the function body lost the per-SA advisory lock', noLockFn, 'end-open-start function does not take the per-SA advisory lock'],
      ['authenticated can EXECUTE the function', `GRANT EXECUTE ON FUNCTION public.${FN}() TO authenticated;`, 'end-open-start function is executable by a session role'],
      ['PUBLIC can EXECUTE the function', `GRANT EXECUTE ON FUNCTION public.${FN}() TO PUBLIC;`, 'end-open-start function is executable by PUBLIC'],
      ['the function is SECURITY INVOKER', `ALTER FUNCTION public.${FN}() SECURITY INVOKER;`, 'end-open-start function is not SECURITY DEFINER with a pinned search_path'],
      ['the search_path pin is dropped', `ALTER FUNCTION public.${FN}() RESET search_path;`, 'end-open-start function is not SECURITY DEFINER with a pinned search_path'],
    ].map(([what, perturb, want]) => ({
      name: `postcondition bites: ${what} -> re-running the migration's final DO block fails`,
      inject: perturb,
      check: post,
      expectError: want,
    })),

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload run twice leaves ONE trigger, and the refusal still works',
      payload: `${payload}\n${payload}`,
      inject: `UPDATE ${SO_TBL} SET deleted_at = now() WHERE id = '${id(SOE.START1)}';`,
      check: `${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = '${TRG}' AND tgrelid = '${SO_TBL}'::regclass) = 1`, 'one trigger expected after two runs')}
        ${asEnd()}`,
      expectError: REFUSED,
    },
  ],
}
