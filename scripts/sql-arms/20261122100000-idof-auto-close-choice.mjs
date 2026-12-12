// Auto-close PR 2b (20261122100000 B1 + 20261122100100 B2 + 20261122100300 B3): the TWO-SESSION arms through the real entry points
// (save_idof_entry / delete_idof_entry / auto_close_ended_detachment called from separate connections). The single-session behaviour is
// proven by supabase/tests/idof_auto_close_choice.test.sql and supabase/tests/detachment_auto_close.test.sql.
//
// The world is the 20261111230000 arm's fixture (PR 1's migration, prod's employees FK, the real gm_closed_store_conflict, wired movement
// writers) plus a fuller idof_entries (the columns B1 writes, prod's FK to detachments, RLS and the four policy names B1's postcondition
// asserts). The payload applies, IN ORDER: 20261111230000 (the body on production), 20261119110000 (the shared writer-guard gate twin the
// 2b body calls), B1, B2 (the 2b body, marker 3), B3 (the bypass guard trigger). 20261121100000 (historical served-on helpers) is NOT
// loaded: nothing in B1-B3 reads it. 20261122100200 (detachment_auto_close_runs) is a plain table, proven by pgTAP.
//
// The payroll-period arms of 20261110140000-detachment-auto-close.mjs (hold 8: period FOR SHARE vs reopen; the period-wait IDOF
// extension) belong to PR 1's body, which is on production; the 2b body has no period hold (T2), so they are NOT repeated here. The IDOF
// extension arm is reworked below to wait on the IDOF row instead.
//
// Lock order under test (plan T5): the closer takes [store-group advisory] -> employees FOR SHARE NOWAIT -> detachment row FOR UPDATE NOWAIT ->
// IDOF tuples FOR SHARE; the RPCs take the DETACHMENT ROW (FOR NO KEY UPDATE) first, then the IDOF tuples. The closer NEVER WAITS on the row
// (NOWAIT), so a closer that meets an in-flight save answers held:busy at once; a save that meets an in-flight close WAITS for the commit.
//   (1) smoke: the whole chain applies (every postcondition included), the marker answers 3, the guard trigger exists, an eligible store closes;
//   (2) two concurrent closers: one closes, the other serializes on the store-group advisory lock and answers held:not_candidate;
//   (3) lock order against a renumber-shaped writer and a manual set_detachment_status, with the BITE of the closer minus its advisory line;
//   (4) save-first (insert and update): the closer answers held:busy while the save is in flight, and after the commit holds
//       keep_open_requested over a No (stays open). There is NO lock-removal bite here, on purpose: an INSERT is also protected by its
//       foreign-key KEY SHARE on the store row and an UPDATE by its tuple lock plus the closer's FOR SHARE re-read, so removing the
//       RPC's explicit row lock does not change this outcome (the explicit lock is decisive in (5)-(8), each with its bite);
//   (5) close-first: the save WAITS for the close, then saves with no requirement and reports store_status = terminated;
//       BITE: without the RPC's row lock the save does not wait and reports a stale 'answer_required:operational';
//   (6) stale form: s1 shortens the other line, s2 submits the (former) last line without an answer -> answer_required after s1's commit;
//       BITE: without the row lock s2 evaluates the old ledger and saves the unanswered last line;
//   (7) concurrent save/delete: s1 deletes the other line, s2 saves the last line without an answer -> serialized, answer_required;
//       BITE: a delete without the row lock lets the save through. The reversed order is accepted by design (saved, then deleted);
//   (8) two saves of one store serialize (the second sees the first's committed last line); BITE: without the row lock it demands an answer;
//   (9) a Yes -> No committed after the closer's early keep-open check (a direct writer, e.g. an import or a pre-guard session) is seen at
//       the closer's final FOR SHARE re-read -> held:keep_open_requested; BITE: with the final keep-open check removed the store closes;
//  (10) an IDOF extension committed while the closer waits on the IDOF row -> held:not_candidate; BITE: without the final re-judgement it
//       closes over the extension; and the IDOF rows are read FOR SHARE as the last step (an extension arriving later is BLOCKED);
//  (11) deadlock bite: a save that takes the IDOF tuple BEFORE the detachment row deadlocks against the closer (40P01); the shipped order
//       does not (arm 4, same two actors, no 40P01).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'
import staffing from './20261111230000-detachment-auto-close-staffing-recheck.mjs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const ADMIN = 1
const ALPHA = 11, BRAVO = 12
const LINE_X = 41   // ALPHA's one existing line: temporary, ended 10 days ago (the store's last line)
const LINE_L2 = 42  // a second ALPHA line, inserted by the arms that need an "other" line
const T = `public.detachment_today_pht()`

const migration = (name) => readFileSync(`supabase/migrations/${name}.sql`, 'utf8')
const STAFFING = migration('20261111230000_detachment_auto_close_staffing_recheck')
const GUARD_READY = migration('20261119110000_detachment_auto_close_writer_guard_ready')
const B1 = migration('20261122100000_idof_auto_close_choice')
const B2 = migration('20261122100100_detachment_auto_close_followups')
const B3 = migration('20261122100300_idof_auto_close_guard')

const fixture = `${staffing.fixture}
-- idof_entries as B1 needs it: the columns the arms write, prod's FK to detachments (an INSERT takes FOR KEY SHARE on the store row), RLS and
-- the policy names B1's postcondition asserts. The two lines the base fixture inserted become temporary lines with known ids.
ALTER TABLE public.idof_entries
  ADD COLUMN post_type text, ADD COLUMN request_type text, ADD COLUMN shift text, ADD COLUMN remarks text,
  ADD COLUMN augmentation_report_id uuid, ADD COLUMN synthetic_end_date boolean NOT NULL DEFAULT false;
ALTER TABLE public.idof_entries ADD CONSTRAINT idof_entries_detachment_id_fkey FOREIGN KEY (detachment_id) REFERENCES public.detachments(id) ON DELETE CASCADE;
ALTER TABLE public.idof_entries ENABLE ROW LEVEL SECURITY;
CREATE POLICY idof_read_all ON public.idof_entries FOR SELECT TO authenticated USING (true);
CREATE POLICY idof_admin_insert ON public.idof_entries FOR INSERT TO authenticated WITH CHECK (public.is_admin());
CREATE POLICY idof_admin_update ON public.idof_entries FOR UPDATE TO authenticated USING (public.is_admin());
CREATE POLICY idof_admin_delete ON public.idof_entries FOR DELETE TO authenticated USING (public.is_admin());
UPDATE public.idof_entries SET id = '${id(LINE_X)}', post_type = 'temporary', request_type = 'new', shift = 'day' WHERE detachment_id = '${id(ALPHA)}';
UPDATE public.idof_entries SET post_type = 'temporary', request_type = 'new', shift = 'day' WHERE detachment_id = '${id(BRAVO)}';
`

const payload = [STAFFING, GUARD_READY, B1, B2, B3].join('\n')

const q = (s) => `'${s.replace(/'/g, "''")}'`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION ${q(msg)}; END IF; END $t$;`
const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const asAdmin = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(ADMIN)}","role":"authenticated"}', false);`
const st = (n) => `(SELECT status FROM public.detachments WHERE id = '${id(n)}')`
const closuresOf = (n) => `(SELECT count(*) FROM public.detachment_auto_closures WHERE detachment_id = '${id(n)}')`
const linesOf = (n) => `(SELECT count(*) FROM public.idof_entries WHERE detachment_id = '${id(n)}')`
const result = (who) => `(SELECT outcome FROM public.race_results WHERE session = '${who}')`
const is = (who, val, msg) => assert(`${result(who)} = ${q(val)}`, msg)
const T_END = `${T} - 10`

// ── Mutation controls from the migrations' own text, by split/join; every needle must match exactly once. ──
const mutateOnce = (text, needle, replacement, what) => {
  const parts = text.split(needle)
  if (parts.length !== 2) throw new Error(`bite setup: ${what} needle matched ${parts.length - 1} times (expected exactly 1)`)
  return parts.join(replacement)
}
const fnText = (src, head) => {
  const start = src.indexOf(head)
  if (start < 0) throw new Error(`${head} not found`)
  const end = src.indexOf('END $$;', start)
  if (end < 0) throw new Error(`end of ${head} not found`)
  return src.slice(start, end + 'END $$;'.length)
}
const AUTO_CLOSE_FN = fnText(B2, 'CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment(')
const SAVE_FN = fnText(B1, 'CREATE OR REPLACE FUNCTION public.save_idof_entry(')
const DELETE_FN = fnText(B1, 'CREATE OR REPLACE FUNCTION public.delete_idof_entry(')

const NO_ADVISORY_LOCK = mutateOnce(AUTO_CLOSE_FN, `    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));\n`, '    NULL;\n', 'advisory-lock line')
const NO_IDOF_FOR_SHARE = mutateOnce(AUTO_CLOSE_FN, `ORDER BY i.id FOR SHARE) r;`, `ORDER BY i.id) r;`, 'IDOF FOR SHARE')
// The final IDOF re-judgement removed (both of its holds neutralised): the early, unlocked read is all that is left.
const NO_IDOF_RECHECK = mutateOnce(
  mutateOnce(AUTO_CLOSE_FN, `IF v_rows2 = 0 OR v_open2 > 0 THEN`, `IF false THEN`, 'IDOF open recheck'),
  `IF v_last2 IS DISTINCT FROM v_last THEN`, `IF false THEN`, 'IDOF stale recheck')
// Only the keep-open check AFTER the final FOR SHARE read removed (the early one, before the lock wait, stays).
const NO_FINAL_KEEP_CHECK = mutateOnce(AUTO_CLOSE_FN, `i.end_date = v_last2 AND i.auto_close_when_ended IS FALSE`, `i.end_date = v_last2 AND false`, 'final keep-open check')
// The RPCs without their detachment-row lock (the plan's "common lock").
const SAVE_NO_ROW_LOCK = mutateOnce(SAVE_FN, `FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;`, `FROM public.detachments d WHERE d.id = p_detachment_id;`, 'save row lock')
const DELETE_NO_ROW_LOCK = mutateOnce(DELETE_FN, `PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;`, `PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id;`, 'delete row lock')
// The inverted order: for an update, the IDOF tuple FOR UPDATE BEFORE the detachment row. A deterministic hook between the two locks: it
// takes advisory lock 4244 (the gate the other session waits for) and waits until some other backend is blocked (pg_locks is readable by
// every role, pg_stat_activity is not for a role that is not the session user), i.e. until the closer holds the row and waits for the tuple.
const SAVE_TUPLE_FIRST = mutateOnce(SAVE_FN, `  -- 1. the detachment row first (the closer's order). The same row also tells us the store's status.\n`, `  IF p_op = 'update' THEN
    PERFORM 1 FROM public.idof_entries i WHERE i.id = p_id AND i.detachment_id = p_detachment_id FOR UPDATE;
    PERFORM pg_advisory_xact_lock(4244);
    DECLARE v_i int; BEGIN
      FOR v_i IN 1..100 LOOP
        IF EXISTS (SELECT 1 FROM pg_locks l WHERE NOT l.granted AND l.pid <> pg_backend_pid()) THEN EXIT; END IF;
        PERFORM pg_sleep(0.1);
      END LOOP;
    END;
  END IF;
  -- 1. the detachment row first (the closer's order). The same row also tells us the store's status.\n`, 'tuple-first prelude')

// ── race plumbing (modelled on 20261111230000-detachment-auto-close-staffing-recheck.mjs) ──
const upsertResult = (who, expr) => `INSERT INTO public.race_results VALUES ('${who}', ${expr}) ON CONFLICT (session) DO UPDATE SET outcome = EXCLUDED.outcome`
// s1 holds its transaction until s2 is seen BLOCKED on it.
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
// Like WAIT_FOR_S2 but RECORDS whether s2 was ever seen blocked (for the bites, where "not blocked" is the expected outcome).
const OBSERVE_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; seen boolean := false; BEGIN
  FOR i IN 1..30 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN seen := true; EXIT; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  ${upsertResult('s1_obs', `CASE WHEN seen THEN 'blocked' ELSE 'not_blocked' END`)};
END $w$;`
// s1 holds its transaction until s2 has FINISHED (its result row is committed): s2 must not wait on s1. Strict: raises after 10 s.
const HOLD_UNTIL_S2_DONE = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'no-wait violated: s2 did not finish while s1 held its locks';
END $w$;`
// The bite twin: RECORDS whether s2 finished within 3 s ('finished', or 'waiting' = s2 was still blocked on s1).
const OBSERVE_S2_DONE = `
RESET ROLE;
DO $w$ DECLARE i int; seen boolean := false; BEGIN
  FOR i IN 1..30 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN seen := true; EXIT; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  ${upsertResult('s1_obs', `CASE WHEN seen THEN 'finished' ELSE 'waiting' END`)};
END $w$;`
// s2 first waits (as superuser) until s1 actually HOLDS an advisory lock, so a slow s1 connect can't let s2 win.
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const gateOn = (key) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND objid = ${key}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took advisory lock ${key}';
END $g$;`

const autoClose = (who, n, last = T_END) => `DO $x$ DECLARE v record; BEGIN
  SELECT * INTO v FROM public.auto_close_ended_detachment('${id(n)}', ${last});
  ${upsertResult(who, `v.outcome || ':' || coalesce(v.hold_key, '')`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $x$;`
// save_idof_entry through the real entry point; records 'outcome:store_status' (or the SQLSTATE).
const jrow = (obj) => `jsonb_build_object(${Object.entries(obj).map(([k, v]) => `${q(k)}, ${v}`).join(', ')})`
const TEMP = (endExpr) => ({ post_type: q('temporary'), request_type: q('new'), shift: q('day'), start_date: `(${T} - 30)::text`, end_date: `(${endExpr})::text` })
const saveCall = (who, { op, line = null, row, answer = null }) => `DO $x$ DECLARE v record; BEGIN
  SELECT * INTO v FROM public.save_idof_entry(${q(op)}, '${id(ALPHA)}', ${line ? `'${id(line)}'::uuid` : 'NULL::uuid'}, ${jrow(row)}, ${answer ? q(answer) + '::text' : 'NULL::text'}, '${id(ADMIN)}', NULL::boolean);
  ${upsertResult(who, `v.outcome || ':' || coalesce(v.store_status, '')`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $x$;`
const deleteCall = (who, line) => `DO $x$ DECLARE v record; BEGIN
  SELECT * INTO v FROM public.delete_idof_entry('${id(ALPHA)}', '${id(line)}');
  ${upsertResult(who, 'v.outcome')};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $x$;`
const rerunHold = (last) => `(SELECT hold_key FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${last}))`

// Data tweaks run through `inject` (after the payload: the answer columns do not exist before it).
const DATA_L2 = `INSERT INTO public.idof_entries (id, detachment_id, start_date, end_date, post_type, request_type, shift)
  VALUES ('${id(LINE_L2)}', '${id(ALPHA)}', ${T} - 100, ${T} + 30, 'temporary', 'new', 'day');`
const DATA_X_YES = `UPDATE public.idof_entries SET auto_close_when_ended = true, auto_close_answered_at = now() WHERE id = '${id(LINE_X)}';`

// (2) two concurrent auto-closes of one store: the second waits for the store-group advisory lock, then sees the store closed.
const TWO_CLOSERS = {
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\n${WAIT_FOR_S2}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (3a) renumber-shaped writer (advisory lock, THEN the row) vs auto-close on the same store.
const RENUMBER_RACE = {
  s1: `BEGIN;
DO $r$ BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  ${upsertResult('s1', `'locked'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
${WAIT_FOR_S2}
DO $r$ BEGIN
  UPDATE public.detachments SET name = 'renumbered' WHERE id = '${id(ALPHA)}';
  ${upsertResult('s1', `'ok'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (3b) a manual set_detachment_status (advisory lock, then row) vs auto-close on the same store.
const MANUAL_VS_AUTO = {
  s1: `BEGIN;
${asAdmin}
DO $x$ BEGIN
  PERFORM * FROM public.set_detachment_status(ARRAY['${id(ALPHA)}'::uuid], 'terminated', ${T_END});
  ${upsertResult('s1', `'ok'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $x$;
${WAIT_FOR_S2}
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}

// (4) save-first: s1 saves (RPC: row lock first) and holds its transaction until the closer (s2) has finished: the closer must not wait.
const SAVE_FIRST = (save) => ({
  s1: `BEGIN;\n${asService}\n${save}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4242);\n${HOLD_UNTIL_S2_DONE}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
})
// an answered No on the existing last line (update) / a NEW last line ending 5 days ago with a No (insert)
const SAVE_X_NO = saveCall('s1', { op: 'update', line: LINE_X, row: { remarks: q('edited') }, answer: 'no' })
const SAVE_NEW_NO = saveCall('s1', { op: 'insert', row: TEMP(`${T} - 5`), answer: 'no' })

// (5) close-first: s1 closes ALPHA and holds the transaction until the save (s2) is seen blocked; s2 inserts a temporary line ending in
// 10 days. `wait` is WAIT_FOR_S2 (shipped) or OBSERVE_S2_DONE (bite: the save does not wait).
const CLOSE_FIRST = (wait) => ({
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4243);\n${wait}\nCOMMIT;`,
  s2: `${gateOn(4243)}\n${asService}\n${saveCall('s2', { op: 'insert', row: TEMP(`${T} + 10`) })}`,
})
// (6) stale form: the form (rendered while LINE_L2 ended later) showed no question; s1 shortens LINE_L2 to 20 days ago; s2 then submits LINE_X
// (an unrelated edit) without an answer.
const STALE_FORM = (wait) => ({
  s1: `BEGIN;\n${asService}\n${saveCall('s1', { op: 'update', line: LINE_L2, row: { end_date: `(${T} - 20)::text` } })}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4242);\n${wait}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${saveCall('s2', { op: 'update', line: LINE_X, row: { remarks: q('edit') } })}`,
})
// (7a) concurrent delete (s1) / save (s2): s1 deletes LINE_L2, s2 saves LINE_X without an answer.
const DELETE_THEN_SAVE = (wait) => ({
  s1: `BEGIN;\n${asService}\n${deleteCall('s1', LINE_L2)}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4242);\n${wait}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${saveCall('s2', { op: 'update', line: LINE_X, row: { remarks: q('edit') } })}`,
})
// (7b) the reversed order: s1 saves LINE_X (LINE_L2 still ends later: no question), s2's delete of LINE_L2 waits for it.
const SAVE_THEN_DELETE = {
  s1: `BEGIN;\n${asService}\n${saveCall('s1', { op: 'update', line: LINE_X, row: { remarks: q('edit') } })}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4242);\n${WAIT_FOR_S2}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${deleteCall('s2', LINE_L2)}`,
}
// (8) two saves of one store: s1 saves a NEW last line (ends in 5 days) answered Yes; s2 saves a line ending in 3 days with no answer.
const TWO_SAVES = (wait) => ({
  s1: `BEGIN;\n${asService}\n${saveCall('s1', { op: 'insert', row: TEMP(`${T} + 5`), answer: 'yes' })}\nRESET ROLE;\nSELECT pg_advisory_xact_lock(4242);\n${wait}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${saveCall('s2', { op: 'insert', row: TEMP(`${T} + 3`) })}`,
})
// (9) a Yes -> No by a DIRECT writer (no RPC, so no row lock; superuser = exempt from the guard trigger) committed while the closer waits at its
// final FOR SHARE read on that very tuple.
const YES_TO_NO = {
  s1: `BEGIN;
UPDATE public.idof_entries SET auto_close_when_ended = false, auto_close_answered_at = now() WHERE id = '${id(LINE_X)}';
SELECT pg_advisory_xact_lock(4242);
${WAIT_FOR_S2}
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (10a) IDOF extension during the closer's wait on the IDOF row: s1 holds the tuple FOR UPDATE; the closer reads the expired line, reaches its
// final FOR SHARE and blocks; s1 extends the end date and commits.
const IDOF_EXTENSION_RACE = {
  s1: `BEGIN;
SELECT 1 FROM public.idof_entries WHERE id = '${id(LINE_X)}' FOR UPDATE;
SELECT pg_advisory_xact_lock(4242);
${WAIT_FOR_S2}
UPDATE public.idof_entries SET end_date = ${T} + 30 WHERE id = '${id(LINE_X)}';
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (10b) the closer (holding the IDOF rows FOR SHARE after its last wait) vs an IDOF extension arriving later.
const IDOF_LATE_EXTENSION_RACE = {
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\n${OBSERVE_S2}\nCOMMIT;`,
  s2: `${S2_GATE}
DO $x$ BEGIN
  UPDATE public.idof_entries SET end_date = ${T} + 30 WHERE id = '${id(LINE_X)}';
  ${upsertResult('s2', `'extended'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s2', 'SQLSTATE')}; END $x$;`,
}
// (11) the inverted-order save (tuple, then row) vs the closer. The mutated save signals with advisory lock 4244 and waits until the closer is
// blocked on the tuple while holding the row; then it asks for the row: a cycle.
const TUPLE_FIRST_RACE = {
  s1: `${asService}\n${saveCall('s1', { op: 'update', line: LINE_X, row: { remarks: q('edit') }, answer: 'no' })}`,
  s2: `${gateOn(4244)}\n${asService}\n${autoClose('s2', ALPHA)}`,
}

export default {
  fixture,
  payload,
  arms: [
    { name: 'smoke: the chain applies on the 20261111230000 body (every postcondition), the marker answers 3, the guard trigger exists, and an eligible store closes as service_role',
      check: asService +
        assert(`public.detachment_auto_close_body_version() = 3`, 'smoke: the body marker must answer 3') +
        assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.idof_entries'::regclass AND tgname = 'idof_entries_auto_close_guard' AND NOT tgisinternal)`, 'smoke: the B3 trigger is missing') +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${T_END}) WHERE outcome = 'closed' AND hold_key IS NULL AND batch_id IS NOT NULL) = 1`, 'smoke: not closed') +
        assert(`${st(ALPHA)} = 'terminated' AND ${closuresOf(ALPHA)} = 1`, 'smoke: store not terminated / closures row missing') +
        assert(`${st(BRAVO)} = 'operational'`, 'smoke: the other store was touched'),
      expect: 'pass' },
    { name: '(2) two concurrent auto-closes of one store -> exactly one closed, the other held not_candidate, one closures row',
      race: TWO_CLOSERS,
      check: is('s1', 'closed:', 'two closers: the first must close') + is('s2', 'held:not_candidate', 'two closers: the loser must be held not_candidate (a SQLSTATE here is an error)') +
        assert(`${closuresOf(ALPHA)} = 1 AND ${st(ALPHA)} = 'terminated'`, 'two closers: exactly one closures row'),
      expect: 'pass' },
    { name: '(3) lock order: a renumber-shaped writer (advisory lock, then row) vs the 2b closer — no deadlock, both land',
      race: RENUMBER_RACE,
      check: assert(`${result('s1')} = 'ok' AND ${result('s2')} = 'closed:'`, 'lock order: both sessions must finish (a deadlock victim records 40P01)') +
        assert(`${st(ALPHA)} = 'terminated' AND (SELECT name FROM public.detachments WHERE id = '${id(ALPHA)}') = 'renumbered' AND ${closuresOf(ALPHA)} = 1`, 'lock order: both writes must land'),
      expect: 'pass' },
    { name: "bite (3): the same race with the 2b closer's advisory lock removed deadlocks (40P01)",
      inject: NO_ADVISORY_LOCK,
      race: RENUMBER_RACE,
      check: assert(`(SELECT count(*) FROM public.race_results WHERE outcome = '40P01') >= 1`, 'bite: no deadlock recorded — the lock-order race proves nothing'),
      expect: 'pass' },
    { name: '(3b) a manual set_detachment_status vs the 2b closer on the same store — serialized, the manual change wins, the job answers held:not_candidate',
      race: MANUAL_VS_AUTO,
      check: assert(`${result('s1')} = 'ok' AND ${result('s2')} = 'held:not_candidate'`, 'manual vs auto: the manual change wins, the job is held not_candidate') +
        assert(`${closuresOf(ALPHA)} = 0 AND ${st(ALPHA)} = 'terminated'`, 'manual vs auto: the job wrote no closures row'),
      expect: 'pass' },

    { name: '(4) save-first (update): an answered No on the last line, in flight -> the closer answers held:busy at once; after the commit it holds keep_open_requested and the store stays open',
      race: SAVE_FIRST(SAVE_X_NO),
      check: is('s1', 'saved:operational', 'save-first: the save must land') + is('s2', 'held:busy', 'save-first: the closer must answer held:busy while the save is in flight') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'save-first: the store must stay operational') +
        assert(`(SELECT auto_close_when_ended FROM public.idof_entries WHERE id = '${id(LINE_X)}') IS FALSE AND (SELECT auto_close_answered_by FROM public.idof_entries WHERE id = '${id(LINE_X)}') = '${id(ADMIN)}'`, 'save-first: the No answer and its author must be stored') +
        asService +
        assert(`${rerunHold(T_END)} = 'keep_open_requested'`, 'save-first: after the commit a re-run must hold keep_open_requested'),
      expect: 'pass' },
    { name: '(4b) save-first (insert): a NEW last line with a No, in flight -> held:busy at once; after the commit the closer (expecting the new last day) holds keep_open_requested',
      race: SAVE_FIRST(SAVE_NEW_NO),
      check: is('s1', 'saved:operational', 'save-first insert: the save must land') + is('s2', 'held:busy', 'save-first insert: the closer must answer held:busy') +
        assert(`${st(ALPHA)} = 'operational' AND ${linesOf(ALPHA)} = 2`, 'save-first insert: the store stays operational with the new line') +
        asService +
        assert(`${rerunHold(`${T} - 5`)} = 'keep_open_requested'`, 'save-first insert: a re-run on the new last day must hold keep_open_requested'),
      expect: 'pass' },

    { name: '(5) close-first: the save WAITS for the close, then saves with no requirement and reports store_status = terminated',
      race: CLOSE_FIRST(WAIT_FOR_S2),
      check: is('s1', 'closed:', 'close-first: the closer must close') + is('s2', 'saved:terminated', 'close-first: the save must land on the closed store with no answer required') +
        assert(`${st(ALPHA)} = 'terminated' AND ${linesOf(ALPHA)} = 2`, 'close-first: closed store, new line saved'),
      expect: 'pass' },
    { name: "bite (5): without the RPC's row lock the save does not wait and reports a stale 'answer_required:operational'",
      inject: SAVE_NO_ROW_LOCK,
      race: CLOSE_FIRST(OBSERVE_S2_DONE),
      check: assert(`${result('s1_obs')} = 'finished'`, 'bite: the save waited even without its row lock — the close-first arm proves nothing') +
        is('s2', 'answer_required:operational', 'bite: the lock-less save must judge the stale (operational) store'),
      expect: 'pass' },

    { name: '(6) stale form: the other line is shortened between render and submit -> the unanswered last line is refused after the commit (answer_required)',
      inject: DATA_L2,
      race: STALE_FORM(WAIT_FOR_S2),
      check: is('s1', 'saved:operational', 'stale form: the shortening must save') + is('s2', 'answer_required:operational', 'stale form: the submit must now require an answer') +
        assert(`(SELECT remarks FROM public.idof_entries WHERE id = '${id(LINE_X)}') IS NULL`, 'stale form: nothing may be written for the refused submit'),
      expect: 'pass' },
    { name: 'bite (6): without the RPC row lock the same submit evaluates the old ledger and saves the unanswered last line',
      inject: DATA_L2 + SAVE_NO_ROW_LOCK,
      race: STALE_FORM(OBSERVE_S2_DONE),
      check: is('s2', 'saved:operational', 'bite: the lock-less submit must slip through — the stale-form arm proves nothing') +
        assert(`${result('s1_obs')} = 'finished'`, 'bite: the submit waited even without the row lock'),
      expect: 'pass' },

    { name: '(7a) concurrent delete/save: s1 deletes the other line, s2 saves the last line without an answer -> serialized, answer_required after the commit',
      inject: DATA_L2,
      race: DELETE_THEN_SAVE(WAIT_FOR_S2),
      check: is('s1', 'deleted', 'delete/save: the delete must land') + is('s2', 'answer_required:operational', 'delete/save: the save must be refused once the other line is gone') +
        assert(`${linesOf(ALPHA)} = 1`, 'delete/save: only the last line is left'),
      expect: 'pass' },
    { name: 'bite (7a): a delete without the row lock lets the unanswered save through (the last line is then unanswered)',
      inject: DATA_L2 + DELETE_NO_ROW_LOCK,
      race: DELETE_THEN_SAVE(OBSERVE_S2_DONE),
      check: is('s2', 'saved:operational', 'bite: the save must slip through the lock-less delete — arm (7a) proves nothing') +
        assert(`${result('s1_obs')} = 'finished' AND ${linesOf(ALPHA)} = 1`, 'bite: the lock-less delete must not have held the save'),
      expect: 'pass' },
    { name: '(7b) the reversed order: the save lands first (the other line still ends later), then the delete runs — accepted by design, nothing is retroactively required',
      inject: DATA_L2,
      race: SAVE_THEN_DELETE,
      check: is('s1', 'saved:operational', 'save/delete: the save must land') + is('s2', 'deleted', 'save/delete: the delete must land after the save commits') +
        assert(`${linesOf(ALPHA)} = 1 AND (SELECT remarks FROM public.idof_entries WHERE id = '${id(LINE_X)}') = 'edit'`, 'save/delete: the edit stays, the other line is gone'),
      expect: 'pass' },

    { name: '(8) two saves of one store serialize: the second sees the first as the last line and needs no answer',
      race: TWO_SAVES(WAIT_FOR_S2),
      check: is('s1', 'saved:operational', 'two saves: the first must land') + is('s2', 'saved:operational', 'two saves: the second must land with no answer required') +
        assert(`${linesOf(ALPHA)} = 3`, 'two saves: both lines saved'),
      expect: 'pass' },
    { name: 'bite (8): without the RPC row lock the second save judges the old ledger and demands an answer',
      inject: SAVE_NO_ROW_LOCK,
      race: TWO_SAVES(OBSERVE_S2_DONE),
      check: is('s2', 'answer_required:operational', 'bite: the lock-less second save must misjudge — arm (8) proves nothing') +
        assert(`${result('s1_obs')} = 'finished'`, 'bite: the second save waited even without the row lock'),
      expect: 'pass' },

    { name: "(9) a Yes -> No committed while the closer waits at its final lock is seen -> held:keep_open_requested, the store stays open",
      inject: DATA_X_YES,
      race: YES_TO_NO,
      check: is('s2', 'held:keep_open_requested', 'Yes -> No: the closer must see the No (closed = it closed over the answer)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'Yes -> No: the store must stay operational'),
      expect: 'pass' },
    { name: 'bite (9): with the closer\'s final keep-open check removed the same interleaving closes the store over the No',
      inject: DATA_X_YES + NO_FINAL_KEEP_CHECK,
      race: YES_TO_NO,
      check: is('s2', 'closed:', 'bite: the closer must close over the No — arm (9) proves nothing') + assert(`${st(ALPHA)} = 'terminated'`, 'bite: store not terminated'),
      expect: 'pass' },

    { name: '(10) IDOF extension: an extension committed while the closer waits on the IDOF row is seen -> held:not_candidate, the store stays operational',
      race: IDOF_EXTENSION_RACE,
      check: is('s2', 'held:not_candidate', 'IDOF extension: the closer must answer held:not_candidate (closed = it closed over the extension)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'IDOF extension: the store must stay operational with no closures row') +
        assert(`(SELECT end_date FROM public.idof_entries WHERE id = '${id(LINE_X)}') = ${T} + 30`, 'IDOF extension: the extension must have landed'),
      expect: 'pass' },
    { name: 'bite (10): with the final IDOF re-judgement removed the same interleaving closes the store over the extension',
      inject: NO_IDOF_RECHECK,
      race: IDOF_EXTENSION_RACE,
      check: is('s2', 'closed:', 'bite: the closer did not close over the extension — the extension arm proves nothing') + assert(`${st(ALPHA)} = 'terminated'`, 'bite: store not terminated'),
      expect: 'pass' },
    { name: '(10b) the IDOF rows are read FOR SHARE as the last step: a later extension is BLOCKED until the closer commits (then lands on the closed store)',
      race: IDOF_LATE_EXTENSION_RACE,
      check: is('s1', 'closed:', 'late extension: the closer must close') + is('s1_obs', 'blocked', 'late extension: the extension was never seen blocked on the closer') +
        is('s2', 'extended', 'late extension: the extension must land after the commit'),
      expect: 'pass' },
    { name: 'bite (10b): without the IDOF FOR SHARE the late extension is not blocked',
      inject: NO_IDOF_FOR_SHARE,
      race: IDOF_LATE_EXTENSION_RACE,
      check: is('s1_obs', 'not_blocked', 'bite: the extension was blocked even without FOR SHARE — the blocked arm proves nothing'),
      expect: 'pass' },

    { name: '(11) deadlock bite: a save that takes the IDOF tuple BEFORE the detachment row deadlocks against the closer (40P01); the shipped order did not (arm 4)',
      inject: SAVE_TUPLE_FIRST,
      race: TUPLE_FIRST_RACE,
      check: assert(`(SELECT count(*) FROM public.race_results WHERE outcome = '40P01') >= 1`, 'bite: no deadlock recorded — the lock-order claim of arm (4) proves nothing'),
      expect: 'pass' },
  ],
}
