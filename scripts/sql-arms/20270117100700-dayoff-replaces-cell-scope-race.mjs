// scripts/sql-arms/20270117100700-dayoff-replaces-cell-scope-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// #2763 R3-F1 / R3-B3: the CROSS-SESSION proof for supabase/migrations/20270117100700_dayoff_replaces_cell_scope.sql. The one-session proofs (which scope a Day-Off cell gets, which cells keep their
// old site) are supabase/tests/guard_soundoff_locked_writes.test.sql and cannot show what only a second session can: a cell that gets old-site history WHILE the Day-Off is being filed. The owner rule
// (R1-B2): a cell with a confirmation audit row or a cover-up review keeps its post and store, because both side tables read through the cell's CURRENT scope.
// THE WORLD is a mini-schema (dtr_entries, dtr_confirmation_audit, sa_coverup_reviews, guard_soundoffs, a log of the history records, plus stubs of the helpers the function calls); the payload is the
// REAL apply_soundoff_to_dtr() of 20270331100000 (#676, the body live now) and the review trigger of 20270117100700, cut by markers; the guard-day lock functions and the insert lock trigger are the REAL
// ones of 20270116210000. Guard G holds a worked cell at post P1 / store S1; the Day-Off is filed for the guard's home store S2 with no post.
//   A1  a supervisor confirmation is in flight: s1 updates the cell and inserts its audit row, uncommitted; s2 files the Day-Off, waits, s1 commits -> the cell keeps P1 / S1.
//   A2  (R3-B3) the cell itself is still uncommitted: s1 INSERTs the cell and its audit row; s2's Day-Off finds no committed cell to lock, waits on the insert, s1 commits -> the cell keeps P1 / S1.
//   A3  a cover-up review is in flight: s1 inserts a review (the trigger takes FOR SHARE on the cell, uncommitted); s2 files the Day-Off -> the cell keeps P1 / S1.
//   CONTROL A1 + A2 (one upsert statement, no lock, the shape before R2-B1): the same interleavings MOVE the cell to S2 / no post, the audit row with it (the upsert judges its history on the snapshot
//     it started with, which predates the audit row). A1 and A2 are protected by the INSERT ... ON CONFLICT DO NOTHING waiting for the other transaction and the history check running in a LATER statement;
//     the FOR UPDATE is not what saves them (the insert's own wait is), so their control is the single upsert, not a lock removed.
//   CONTROL A3 (FOR UPDATE removed): a share lock does not make the unique check wait, so without the lock s2 reads the cell, then its UPDATE blocks on the review's share lock and judges history on a
//     snapshot older than the review -> the cell MOVES. This one IS the lock-removed control of the FOR UPDATE.
//   B1  (#676) a hand-edited cell with no hours is still uncommitted: s1 INSERTs it; s2 files an End, waits, s1 commits -> the End completes the cell AND one `overwritten` record is written.
//   B2  (#676) a committed cell with a Start and no hours is being hand-edited (uncommitted): s2 files a Start, waits, s1 commits -> one `overwritten` record.
//   CONTROL B1 + B2 (the guard-day lock and FOR UPDATE removed from the Start and End branches): the same interleavings complete the cell and write NO record.
//   C1-C2 (#676, one session) the check at the end of 20270331100000 (the REAL block and history table) over lines written before the migration: an old refusal about a hand-edited record stops it
//     (C1), ordinary history does not (C2), and neither changes a row.
//   D1  (#676, the REAL block of 20270331100100) a refusal in the old log format is still uncommitted: s1 writes its line; s2 runs the check, waits, s1 commits -> the check refuses and counts it.
//   CONTROL D1 (the wait removed): the same interleaving lets the check pass while the old line is still coming, so the wait is what catches it.
//   D2  (#676, one session) lines in the new format, and old ones that no refusal can repeat any more, do not stop it.
// Nothing is timed by sleeping: every wait is "until blocked" / "until finished", bounded; a race that did not happen fails the arm.
import { slice, id, asService, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270117100700_dayoff_replaces_cell_scope.sql'
const LIVE_MIG = 'supabase/migrations/20270331100000_typed_hours_kept.sql'
const LOCK_MIG = 'supabase/migrations/20270116210000_dar_payroll_claims.sql'
const LOCK_KEY_FN = slice(LOCK_MIG, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock_key(', '$fn$;')
const LOCK_FN = slice(LOCK_MIG, 'CREATE OR REPLACE FUNCTION public.dar_claim_lock(', '$fn$;')
const INSERT_LOCK_FN = slice(LOCK_MIG, 'CREATE OR REPLACE FUNCTION public.dar__hand_cell_lock()', '$fn$;')
const INSERT_LOCK_TRG = slice(LOCK_MIG, 'CREATE TRIGGER dtr_entries_hand_insert_lock_trg', 'EXECUTE FUNCTION public.dar__hand_cell_lock();')
const FN = slice(LIVE_MIG, 'CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(', '$function$;')
const REVIEW_FN = slice(MIG, 'CREATE OR REPLACE FUNCTION public.sa_coverup_reviews_guard_worked_cell()', '$function$;')
const REVIEW_TRG = slice(MIG, 'CREATE TRIGGER sa_coverup_reviews_guard_worked_cell', 'EXECUTE FUNCTION public.sa_coverup_reviews_guard_worked_cell();')
const PAYLOAD = `${FN}\n${REVIEW_FN}\n${REVIEW_TRG}`

// CONTROL A3: the existing-cell lock removed (a plain read)
const LOCK = /(WHERE guard_id = p_guard_id AND work_date = v_work_date)\s+FOR UPDATE;\n(\s+IF NOT FOUND)/
if (!LOCK.test(PAYLOAD)) throw new Error('control: the FOR UPDATE read of the existing cell is not in the payload')
const noLock = PAYLOAD.replace(LOCK, '$1;\n$2')

// CONTROL A1 + A2: the Day-Off branch's insert / lock / update statements replaced by ONE upsert (the history check on the statement's own snapshot)
const LOOP_FROM = '      LOOP\n        INSERT INTO public.dtr_entries'
const LOOP_TO = '      END LOOP;\n'
const a = PAYLOAD.indexOf(LOOP_FROM)
const b = PAYLOAD.indexOf(LOOP_TO, a)
if (a < 0 || b < 0) throw new Error('control: the Day-Off statement loop is not in the payload')
const HISTORY = `(EXISTS (SELECT 1 FROM public.dtr_confirmation_audit x WHERE x.dtr_entry_id = public.dtr_entries.id)
                    OR EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = public.dtr_entries.id))`
const singleUpsert = `      INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, hours_worked, source)
      VALUES (p_guard_id, p_store_id, p_detachment_id, v_work_date, 'day_off', 0, 'soundoff')
      ON CONFLICT (guard_id, work_date) DO UPDATE SET
        status = 'day_off',
        store_id = CASE WHEN ${HISTORY} THEN public.dtr_entries.store_id ELSE EXCLUDED.store_id END,
        detachment_id = CASE WHEN ${HISTORY} THEN public.dtr_entries.detachment_id ELSE EXCLUDED.detachment_id END,
        updated_at = now()
      WHERE public.dtr_entries.status NOT IN ('leave', 'absent') AND public.dtr_entries.manually_edited_at IS NULL;
`
const upsertOnly = PAYLOAD.slice(0, a) + singleUpsert + PAYLOAD.slice(b + LOOP_TO.length)

// CONTROL B1 + B2: the lock lines of the Start and End branches removed (the unlocked read before the upsert)
const PRIOR_LOCK = /[ \t]*PERFORM public\.dar_claim_lock\(p_guard_id, v_work_date\);\n([ \t]*SELECT \* INTO v_prior FROM public\.dtr_entries\n[ \t]*WHERE guard_id = p_guard_id AND work_date = v_work_date)\n[ \t]*FOR UPDATE;/g
if ((PAYLOAD.match(PRIOR_LOCK) ?? []).length !== 2) throw new Error('control: the locked read before the Start and End upserts is not in the payload')
const noPriorLock = PAYLOAD.replace(PRIOR_LOCK, '$1;')

const G = id(701), P1 = id(801), S1 = id(601), S2 = id(602)
const DAY = '2026-07-20'
const FILED_AT = `${DAY} 09:00+08`

const fixture = `
CREATE TABLE public.guard_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid, type text, deleted_at timestamptz, submitted_at timestamptz);
CREATE TABLE public.dtr_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, work_date date NOT NULL, store_id uuid, detachment_id uuid,
  status text, hours_worked numeric, hours_rendered numeric, source text, shift text, flag_type text, time_in timestamptz, time_out timestamptz,
  is_extension boolean DEFAULT false, is_undertime boolean DEFAULT false, time_from_schedule boolean DEFAULT false,
  confirmed_by uuid, confirmed_at timestamptz, updated_at timestamptz DEFAULT now(), manually_edited_at timestamptz,
  UNIQUE (guard_id, work_date));
CREATE TABLE public.dtr_confirmation_audit (id serial PRIMARY KEY, dtr_entry_id uuid NOT NULL REFERENCES public.dtr_entries (id) ON DELETE CASCADE, work_date date, action text);
CREATE TABLE public.sa_coverup_reviews (dtr_entry_id uuid PRIMARY KEY REFERENCES public.dtr_entries (id) ON DELETE CASCADE,
  pay_status text NOT NULL DEFAULT 'via_guard_payroll', notes text, reviewed_scope text);
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.history_records (id serial PRIMARY KEY, guard_id uuid, work_date date, resolution text);
${LOCK_KEY_FN}
${LOCK_FN}
-- stubs of the helpers the function calls (none of them is what is under test)
CREATE FUNCTION public.prescribed_hours_for_shift(uuid, date, text) RETURNS numeric LANGUAGE sql AS $$ SELECT NULL::numeric $$;
CREATE FUNCTION public.duty_end_for_shift(uuid, date, text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT NULL::timestamptz $$;
CREATE FUNCTION public.dtr_is_extension(numeric, numeric, timestamptz, timestamptz, timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.dar_owns_hours(p_det uuid, p_date date) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.soundoff_work_date(p_guard uuid, p_type text, p_at timestamptz) RETURNS date LANGUAGE sql AS $$ SELECT (p_at AT TIME ZONE 'Asia/Manila')::date $$;
CREATE FUNCTION public.dtr_log_soundoff_refusal(uuid, date, timestamptz, timestamptz, numeric, text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION public.dtr_record_source_conflict(p_prior public.dtr_entries, text, p_resolution text, timestamptz, timestamptz, numeric, text) RETURNS void LANGUAGE sql AS
  $$ INSERT INTO public.history_records (guard_id, work_date, resolution) VALUES ((p_prior).guard_id, (p_prior).work_date, p_resolution) $$;
CREATE FUNCTION public.recompute_dtr_flags(uuid, date) RETURNS void LANGUAGE sql AS $$ SELECT $$;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
`

// A1 / A3: the worked cell is already committed
const cell = `INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, source) VALUES ('${G}', '${S1}', '${P1}', '${DAY}', 'present', 'soundoff');`

// s2 starts once s1 has written and is waiting (its pg_sleep): s1's locks are then held
const GATE_SLEEPING = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never reached its wait';
END $g$;`
// s1 commits once s2 is seen BLOCKED by it
const WAIT_BLOCKED = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 was never blocked';
END $w$;`

const tryDo = (session, sql) => `DO $x$ BEGIN ${sql} INSERT INTO public.race_results VALUES ('${session}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${session}', 'refused:' || SQLSTATE || ':' || SQLERRM); END $x$;`
const confirm = `UPDATE public.dtr_entries SET confirmed_at = now() WHERE guard_id = '${G}' AND work_date = '${DAY}';
  INSERT INTO public.dtr_confirmation_audit (dtr_entry_id, work_date, action) SELECT id, work_date, 'confirmed' FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${DAY}';`
const insertCellAndAudit = `${cell}
  INSERT INTO public.dtr_confirmation_audit (dtr_entry_id, work_date, action) SELECT id, work_date, 'confirmed' FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${DAY}';`
const insertReview = `INSERT INTO public.sa_coverup_reviews (dtr_entry_id, notes) SELECT id, 'old-site note' FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${DAY}';`
const fileDayOff = `PERFORM public.apply_soundoff_to_dtr('${G}', '${S2}', NULL, NULL, 'day_off', '${FILED_AT}'::timestamptz, 0);`

const raceOf = (s1Sql, s2Sql = fileDayOff) => ({
  s1: `BEGIN; ${asService} ${tryDo('s1', s1Sql)} ${WAIT_BLOCKED} COMMIT;`,
  s2: `${GATE_SLEEPING} ${asService} ${tryDo('s2', s2Sql)}`,
})
const outcome = (session) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = 'ok'`, `race: ${session} must be ok`)
const cellIs = (det, store, msg) => assert(
  `(SELECT status = 'day_off' AND detachment_id IS NOT DISTINCT FROM ${det === null ? 'NULL::uuid' : `'${det}'::uuid`} AND store_id = '${store}' FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${DAY}')`, msg)
const check = (det, store, msg) => `${asPostgres} ${outcome('s1')} ${outcome('s2')} ${cellIs(det, store, msg)}`

const A1 = { setup: cell, race: raceOf(confirm) }
const A2 = { race: raceOf(insertCellAndAudit) }
const A3 = { setup: cell, race: raceOf(insertReview) }

// B1 / B2 (#676): a hand edit commits while a Start / End is being filed. The insert lock trigger is in these arms only: with it, A2's sound-off would wait on the guard-day lock instead of on the
// uncommitted row, which is not what A2 and its control prove.
const insertLock = `${INSERT_LOCK_FN}\n${INSERT_LOCK_TRG}`
const handInsert = `INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, source, manually_edited_at) VALUES ('${G}', '${S1}', '${P1}', '${DAY}', 'present', 'soundoff', now());`
const startedCell = `INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, source, time_in) VALUES ('${G}', '${S1}', '${P1}', '${DAY}', 'present', 'soundoff', '${DAY} 07:00+08');`
const handEdit = `UPDATE public.dtr_entries SET manually_edited_at = now() WHERE guard_id = '${G}' AND work_date = '${DAY}';`
const fileEnd = `PERFORM public.apply_soundoff_to_dtr('${G}', '${S1}', '${P1}', 'DS', 'end', '${DAY} 19:00+08'::timestamptz, 12);`
const fileStart = `PERFORM public.apply_soundoff_to_dtr('${G}', '${S1}', '${P1}', 'DS', 'start', '${DAY} 08:00+08'::timestamptz, NULL);`
const B1 = { setup: insertLock, race: raceOf(handInsert, fileEnd) }
const B2 = { setup: `${insertLock}\n${startedCell}`, race: raceOf(handEdit, fileStart) }
const ENDED = `time_out = '${DAY} 19:00+08' AND hours_rendered = 12`
const STARTED = `time_in = '${DAY} 08:00+08'`
// the report reached the hand-edited cell, and the history holds exactly `records` (each one `overwritten`)
const historyIs = (filled, records, msg) => `${asPostgres} ${outcome('s1')} ${outcome('s2')}
  ${assert(`(SELECT manually_edited_at IS NOT NULL AND ${filled} FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${DAY}')`, `${msg}: the report must have completed the hand-edited cell`)}
  ${assert(`(SELECT count(*) = ${records} AND count(*) FILTER (WHERE resolution = 'overwritten') = ${records} FROM public.history_records)`, `${msg}: expected ${records} overwritten record(s)`)}`

// C1 / C2 (#676, one session): the check at the end of 20270331100000, run over history lines written before the migration
const CONFLICTS_MIG = 'supabase/migrations/20260914170100_dtr_source_conflicts_and_schedule_flag.sql'
const GUARD = slice(LIVE_MIG, 'DO $guard$', 'END $guard$;')
const DAY2 = '2026-07-21'
const record = (day, editedAt) => `INSERT INTO public.dtr_entries (guard_id, store_id, detachment_id, work_date, status, source, hours_worked, hours_rendered, manually_edited_at)
  VALUES ('${G}', '${S1}', '${P1}', '${day}', 'present', 'soundoff', 10, 8, ${editedAt});`
const line = (day, toSource, resolution, wasEdited) => `INSERT INTO public.dtr_source_conflicts (guard_id, work_date, from_source, to_source, resolution, was_manually_edited)
  VALUES ('${G}', '${day}', 'soundoff', '${toSource}', '${resolution}', ${wasEdited});`
// the history table of the real migration, the rows, and a copy of both tables as they were before the check ran
const historyBefore = (...rows) => `
CREATE TABLE public.employees (id uuid PRIMARY KEY);
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
INSERT INTO public.employees VALUES ('${G}');
${slice(CONFLICTS_MIG, 'CREATE TABLE IF NOT EXISTS public.dtr_source_conflicts (', ');')}
${rows.join('\n')}
CREATE TABLE public.log_before AS TABLE public.dtr_source_conflicts;
CREATE TABLE public.dtr_before AS TABLE public.dtr_entries;`
const same = (table, copy) => assert(`NOT EXISTS (TABLE public.${table} EXCEPT TABLE public.${copy}) AND NOT EXISTS (TABLE public.${copy} EXCEPT TABLE public.${table})`, `${table} must be unchanged`)
const UNCHANGED = `${same('dtr_source_conflicts', 'log_before')} ${same('dtr_entries', 'dtr_before')}`

// D1 / D2 (#676): the check of 20270331100100, which first waits until every older transaction has ended
const CHECK_MIG = 'supabase/migrations/20270331100100_typed_hours_kept_check.sql'
const DRAIN = slice(CHECK_MIG, 'DO $drain$', 'END $drain$;')
const DRAIN_WAIT = /  WHILE pg_snapshot_xmin[\s\S]*?  END LOOP;\n/
if (!DRAIN_WAIT.test(DRAIN)) throw new Error('control: the wait is not in the check of 20270331100100')
const noWait = DRAIN.replace(DRAIN_WAIT, '')
// a refusal line about the record of `day` as it stands now: the hours and the version the old or the new logger stores
const OLD_FORMAT = ['hours_worked', 'updated_at']
const NEW_FORMAT = ['COALESCE(hours_rendered, hours_worked)', 'GREATEST(updated_at, manually_edited_at)']
const refusal = (day, [hours, version]) => `INSERT INTO public.dtr_source_conflicts (guard_id, work_date, from_source, to_source, resolution, was_manually_edited, prior_hours_worked, prior_updated_at, prior_status, new_hours_worked, new_status)
  SELECT guard_id, work_date, source, 'soundoff', 'kept_prior', manually_edited_at IS NOT NULL, ${hours}, ${version}, status, 0, 'day_off' FROM public.dtr_entries WHERE guard_id = '${G}' AND work_date = '${day}';`
// s1 commits once the check is seen waiting, or has already finished (the control)
const WAIT_CHECK = `DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event = 'PgSleep' AND a.query LIKE '%$drain$%')
       OR EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: the check neither waited nor finished';
END $w$;`
const drainRace = (block) => ({
  setup: historyBefore(record(DAY, 'now()')),
  race: { s1: `BEGIN; ${tryDo('s1', refusal(DAY, OLD_FORMAT))} ${WAIT_CHECK} COMMIT;`, s2: `${GATE_SLEEPING} ${tryDo('s2', `EXECUTE $sql$${block}$sql$;`)}` },
})

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: 'A1 RACE: a Day-Off is filed while a confirmation of the worked cell is in flight (uncommitted) -> the cell keeps post 1 / store 1 (the audit row must not move to the home store)',
      ...A1,
      check: check(P1, S1, 'A1: the cell with a committed confirmation audit row must keep P1 / S1'),
      expect: 'pass',
    },
    {
      name: 'A2 RACE (R3-B3): a Day-Off is filed while the cell itself and its audit row are still uncommitted -> the cell keeps post 1 / store 1',
      ...A2,
      check: check(P1, S1, 'A2: the cell created with a confirmation audit row must keep P1 / S1'),
      expect: 'pass',
    },
    {
      name: 'A3 RACE: a Day-Off is filed while a cover-up review of the cell is being saved (uncommitted) -> the cell keeps post 1 / store 1 (the review trigger\'s share lock and the Day-Off\'s FOR UPDATE meet)',
      ...A3,
      check: check(P1, S1, 'A3: the cell with a committed review must keep P1 / S1'),
      expect: 'pass',
    },
    {
      name: 'B1 RACE (#676): an End is filed while a hand-edited cell with no hours is still uncommitted -> the End completes it and one overwritten record is written',
      ...B1,
      check: historyIs(ENDED, 1, 'B1'),
      expect: 'pass',
    },
    {
      name: 'B2 RACE (#676): a Start is filed while a hand edit of a started cell is uncommitted -> one overwritten record is written',
      ...B2,
      check: historyIs(STARTED, 1, 'B2'),
      expect: 'pass',
    },
    {
      name: 'CONTROL A1 (one upsert statement, no lock): the same interleaving MOVES the cell to the home store, the audit row with it, so the race above really happened',
      payload: upsertOnly,
      ...A1,
      check: check(null, S2, 'control A1: a single upsert must have moved the cell to S2 / no post (the race did not happen)'),
      expect: 'pass',
    },
    {
      name: 'CONTROL A2 (one upsert statement, no lock): the same interleaving MOVES the not-yet-committed cell (R3-B3)',
      payload: upsertOnly,
      ...A2,
      check: check(null, S2, 'control A2: a single upsert must have moved the cell to S2 / no post (the race did not happen)'),
      expect: 'pass',
    },
    {
      name: 'CONTROL A3 (FOR UPDATE removed): the same interleaving MOVES the cell, the review with it, so the lock is what keeps it',
      payload: noLock,
      ...A3,
      check: check(null, S2, 'control A3: without the lock the cell must have moved to S2 / no post (the race did not happen)'),
      expect: 'pass',
    },
    {
      name: 'CONTROL B1 (lock lines removed): the same interleaving completes the hand-edited cell and writes NO record, so the race above really happened',
      payload: noPriorLock,
      ...B1,
      check: historyIs(ENDED, 0, 'control B1'),
      expect: 'pass',
    },
    {
      name: 'CONTROL B2 (lock lines removed): the same interleaving replaces the Start of the hand-edited cell and writes NO record',
      payload: noPriorLock,
      ...B2,
      check: historyIs(STARTED, 0, 'control B2'),
      expect: 'pass',
    },
    // FAILS IF the migration goes on over an old refusal about a hand-edited record (what was kept then cannot be told for sure now). Each line is caught by only one half of the condition:
    // the record was hand-edited after the refusal, or the line says hand-edited and its record is gone
    {
      name: 'C1 (#676): old refusals about hand-edited records stop the migration, and the history and the records stay as they were',
      setup: historyBefore(record(DAY, 'now()'), line(DAY, 'soundoff', 'kept_prior', false), line(DAY2, 'soundoff', 'kept_prior', true)),
      // the block raises: run it through EXECUTE and catch, so the same session can still check the tables (expectError would end it)
      payload: tryDo('mig', `EXECUTE $sql$${GUARD}$sql$;`),
      check: `${assert(`(SELECT outcome LIKE 'refused:P0001:%: 2 refused%' FROM public.race_results WHERE session = 'mig')`, 'C1: the check must refuse and count both lines')} ${UNCHANGED}`,
      expect: 'pass',
    },
    // FAILS IF ordinary history stops the migration
    {
      name: 'C2 (#676): an old refusal on a never-edited record, a refused DAR and an overwritten line do not stop the migration, which changes nothing',
      setup: historyBefore(record(DAY, 'NULL'), line(DAY, 'soundoff', 'kept_prior', false), record(DAY2, 'now()'), line(DAY2, 'dar', 'kept_prior', true), line(DAY2, 'soundoff', 'overwritten', true)),
      payload: GUARD,
      check: UNCHANGED,
      expect: 'pass',
    },
    // FAILS IF the second check looks before a refusal that was already running has ended: its old-format line would then go unseen and a repeat be logged twice
    {
      name: 'D1 RACE (#676): the check of 20270331100100 runs while an old-format refusal is uncommitted -> it waits for it and refuses',
      ...drainRace(DRAIN),
      check: `${asPostgres} ${outcome('s1')} ${assert(`(SELECT outcome LIKE 'refused:P0001:%: 1 refused%' FROM public.race_results WHERE session = 's2')`, 'D1: the check must have waited and counted the line')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL D1 (the wait removed): the same interleaving lets the check pass although the old-format line is there afterwards',
      ...drainRace(noWait),
      check: `${asPostgres} ${outcome('s1')} ${outcome('s2')} ${assert('(SELECT count(*) = 1 FROM public.dtr_source_conflicts)', 'control D1: the old-format line must be there')}`,
      expect: 'pass',
    },
    // FAILS IF refusals the new logger wrote between the two migrations stop the second one
    {
      name: 'D2 (#676): a new-format refusal, and an old-format one whose record was written since, do not stop the check, which changes nothing',
      setup: historyBefore(record(DAY, 'now()'), refusal(DAY, NEW_FORMAT), record(DAY2, 'now()'), refusal(DAY2, OLD_FORMAT),
        `UPDATE public.dtr_entries SET updated_at = now() + interval '1 minute' WHERE work_date = '${DAY2}';`),
      payload: DRAIN,
      check: UNCHANGED,
      expect: 'pass',
    },
  ],
}
