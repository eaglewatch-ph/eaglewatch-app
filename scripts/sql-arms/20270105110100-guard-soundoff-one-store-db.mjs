// scripts/sql-arms/20270105110100-guard-soundoff-one-store-db.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// EW #2573 (plan Rev 3, tests 16-19 + F6 isolation + F4 merge race): the CROSS-SESSION proofs for
// supabase/migrations/20270105110100_guard_soundoff_one_store_db.sql. The functional proofs (every refusal and allowance, one session) are
// supabase/tests/guard_soundoff_locked_writes.test.sql; this spec holds what one session cannot show: lock waits, interleavings, isolation levels.
// THE WORLD is a mini-schema carrying the REAL soundoff_work_date, the REAL one-day-off unique index and a MODEL of the DTR upsert trigger
// (a row trigger that upserts the guard's cell, firing before the statement triggers like the real chain). The payload = the migration's pairs
// function, lock trigger, statement trigger function, three triggers and the restated merge_detachment (cut by markers; the pre-check DO block and
// the postcondition block are left out: they read the live catalog). Locked writers other than the new triggers (the Restore / edit RPCs) are
// EMULATED by a session that takes the guard lock the way they do and then writes; their own proofs are in 20261223100000-guard-soundoff-locked-writes.mjs.
//   16  two SERVICE-ROLE inserts, one guard, one day, two stores: s2 WAITS on the advisory lock (row trigger, before the write), then EWS01. CONTROL (both locks removed): both commit.
//   17  service-role insert || a Restore-like writer holding the guard lock and the one-day-off index entry: no deadlock; the insert waits, then 23505.
//   18  edit-like writer (moves a Start to store B) || session insert at store A: the insert waits, then EWS01; the DTR cell matches the committed rows.
//   19  a shift-only UPDATE of a legacy-clash row takes NO advisory lock and commits (a counted UPDATE of the same row does: positive control).
//   iso REPEATABLE READ: a counted INSERT -> one_store_isolation; a soft delete and a timestamp-plus-delete are allowed; READ COMMITTED passes.
//   F4  merge_detachment(src, dst) waits on the lock of a guard being edited, a first filing at src by ANOTHER guard commits meanwhile: the merge refuses
//       ("New filings arrived ...") and moves nothing, no deadlock; without the arrival it completes and relabels the rows.
// Nothing is timed by sleeping: every wait is "until blocked" / "until finished", bounded; a race that did not happen fails the arm.
import { slice, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const inFn = (source, name, from, to, label) => {
  const i = source.toLowerCase().indexOf(`create or replace function public.${name}(`)
  if (i < 0) throw new Error(`control ${label}: function ${name} not found`)
  const close = source.indexOf('\n$' + '$;', i)
  if (close < 0) throw new Error(`control ${label}: closing of ${name} not found`)
  const body = source.slice(i, close)
  if (body.search(from) < 0) throw new Error(`control ${label}: text not found in ${name}`)
  return source.slice(0, i) + body.replace(from, () => to) + source.slice(close)
}

const MIG = 'supabase/migrations/20270105110100_guard_soundoff_one_store_db.sql'
const MIG_WD = 'supabase/migrations/20260702190000_guard_soundoffs_soft_delete.sql'
const PAYLOAD = slice(MIG, '-- 1. The pairs of a row set', '-- 5. Postconditions')
const WORK_DATE = slice(MIG_WD, 'CREATE OR REPLACE FUNCTION public.soundoff_work_date(', '$function$;')
const LOCK = /^[ \t]*perform pg_advisory_xact_lock\(hashtextextended\('guard_soundoff_guard:'[^;]*;/m
const REMOVED = '-- lock removed for the control arm'
const noLocks = inFn(inFn(PAYLOAD, 'guard_soundoffs_lock_guard', LOCK, REMOVED, 'noLockRow'), 'guard_soundoffs_one_store_check', LOCK, REMOVED, 'noLockStmt')

const A = id(501), B = id(502), C = id(503), SRC = id(511), DST = id(512)
const G = (n) => id(700 + n)
const SO = (n) => id(900 + n)
const U = id(1)
const ONE_STORE_TABLES = ['augmentation_reports', 'duty_extensions', 'employees', 'guard_movement_reports', 'guard_slot_history', 'idof_entries', 'sa_inspections_det',
  'sa_other_activities', 'stores', 'temp_out_guards', 'undertime_reports', 'unmanned_post_reviews']
const row = (n, g, d, type, ts, extra = '') => `('${SO(n)}', '${G(g)}', '${U}', ${d ? `'${d}'` : 'NULL'}, 'DS', '${type}', '${ts}'${extra})`

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $f$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role' $f$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
CREATE TABLE public.guard_soundoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, submitted_by uuid NOT NULL, detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL, shift text,
  type text NOT NULL CHECK (type IN ('start', 'end', 'day_off')), submitted_at timestamptz NOT NULL DEFAULT now(), hours_rendered numeric(5,2),
  deleted_at timestamptz, deleted_by uuid, filed_on_behalf boolean NOT NULL DEFAULT false);
CREATE UNIQUE INDEX guard_soundoffs_one_day_off_per_pht_day ON public.guard_soundoffs (guard_id, (timezone('Asia/Manila', submitted_at)::date)) WHERE type = 'day_off' AND deleted_at IS NULL;
CREATE TABLE public.dtr_entries (guard_id uuid NOT NULL, work_date date NOT NULL, detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL, PRIMARY KEY (guard_id, work_date));
CREATE TABLE public.branch_guard_slots (detachment_id uuid, slot_number int);
CREATE TABLE public.detachment_supervisors (detachment_id uuid, employee_id uuid);
${ONE_STORE_TABLES.map((t) => `CREATE TABLE public.${t} (detachment_id uuid);`).join('\n')}
CREATE TABLE public.race_results (session text, outcome text);
${WORK_DATE}
-- MODEL of the DTR upsert: one cell per guard and work date, carrying the store of the row that wrote it last (an AFTER ROW trigger, ahead of the statement triggers)
CREATE FUNCTION public.arm_dtr() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
BEGIN
  INSERT INTO public.dtr_entries VALUES (new.guard_id, public.soundoff_work_date(new.guard_id, new.type, new.submitted_at), new.detachment_id)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET detachment_id = excluded.detachment_id;
  RETURN NULL;
END $f$;
CREATE TRIGGER trg_upsert_dtr AFTER INSERT OR UPDATE ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.arm_dtr();
INSERT INTO public.detachments VALUES ('${A}'), ('${B}'), ('${C}'), ('${SRC}'), ('${DST}');
-- seeded BEFORE the payload, so no trigger judges them: the legacy shapes
INSERT INTO public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) VALUES
  ${row(1, 4, A, 'start', '2026-11-02 08:00+08')}, ${row(2, 4, B, 'start', '2026-11-02 09:00+08')},
  ${row(3, 3, A, 'start', '2026-11-02 08:00+08')},
  ${row(5, 5, A, 'start', '2026-11-02 08:00+08')}, ${row(6, 5, A, 'start', '2026-11-03 08:00+08')}, ${row(7, 5, A, 'start', '2026-11-04 08:00+08')},
  ${row(8, 6, SRC, 'start', '2026-11-02 08:00+08')};
INSERT INTO public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at)
  VALUES ${row(4, 2, A, 'day_off', '2026-11-02 09:00+08', ", '2026-11-02 12:00+08'")};
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT SELECT, INSERT ON public.guard_soundoffs, public.dtr_entries TO authenticated;
GRANT INSERT ON public.race_results TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
`

const WAIT_ADVISORY = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on an advisory lock';
END $w$;`
// CONTROL: s1 sleeps until s2 FINISHED; an advisory wait here means the control still holds a lock (fails the arm)
const WAIT_CONTROL = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory') THEN RAISE EXCEPTION 'control still has an advisory lock: s2 waits on it'; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never finished';
END $w$;`
const GATE_LOCKED = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
// control: s2 starts once s1 has written and sleeps (no advisory lock exists to wait for)
const GATE_SLEEPING = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never reached its wait';
END $g$;`

// s1 commits once s2 is seen BLOCKED by it on ANY lock (a row lock here, not the advisory lock)
const WAIT_BLOCKED = `RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 was never blocked';
END $w$;`
const ROW_LOCK = /^[ \t]*PERFORM 1 FROM detachments WHERE id = src FOR UPDATE;/m
if (!ROW_LOCK.test(PAYLOAD)) throw new Error('control: the src row lock is not in the payload')
const noRowLock = PAYLOAD.replace(ROW_LOCK, '-- row lock removed for the control arm')
const guardLock = (g) => `SELECT pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:${G(g)}', 0));`
const tryDo = (session, sql) => `DO $x$ BEGIN ${sql}; INSERT INTO public.race_results VALUES ('${session}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${session}', 'refused:' || SQLSTATE || ':' || SQLERRM); END $x$;`
const ins = (n, g, d, type, ts) => `INSERT INTO public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) VALUES ${row(n, g, d, type, ts)}`
const outcome = (session, like) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') LIKE '${like}'`, `race: ${session} must be ${like.replace(/['%]/g, '')}`)
const liveCount = (g) => `(SELECT count(*) FROM public.guard_soundoffs WHERE guard_id = '${G(g)}' AND deleted_at IS NULL)`

// the isolation cases: ONE statement inside REPEATABLE READ (snapshot taken first), outcome recorded, then commit
const rr = (session, sql) => `${asService} BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM public.guard_soundoffs; ${tryDo(session, sql)} COMMIT;`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    {
      name: '16 RACE: two service-role inserts (same guard, same day, two stores) -> s2 waits on the ADVISORY lock (row trigger, before its write), then EWS01; one row lives',
      race: { s1: `BEGIN; ${asService} ${tryDo('s1', ins(11, 1, A, 'start', '2026-11-02 08:00+08'))} ${WAIT_ADVISORY} COMMIT;`,
        s2: `${GATE_LOCKED} ${asService} ${tryDo('s2', ins(12, 1, B, 'end', '2026-11-04 17:00+08'))}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'refused:EWS01:one_store_clash')}
        ${assert(`${liveCount(1)} = 1 AND (SELECT detachment_id FROM public.dtr_entries WHERE guard_id = '${G(1)}' AND work_date = '2026-11-02') = '${A}'`, 'race 16: one Start, one DTR cell at store A')}`,
      expect: 'pass',
    },
    {
      name: '16 RACE CONTROL (both lock lines removed): neither waits, both commit: the guard is at two stores on one day',
      payload: noLocks,
      race: { s1: `BEGIN; ${asService} ${tryDo('s1', ins(11, 1, A, 'start', '2026-11-02 08:00+08'))} ${WAIT_CONTROL} COMMIT;`,
        s2: `${GATE_SLEEPING} ${asService} ${tryDo('s2', ins(12, 1, B, 'end', '2026-11-04 17:00+08'))}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'ok')}
        ${assert(`${liveCount(1)} = 2 AND (SELECT public.soundoff_work_date(guard_id, 'end', submitted_at) FROM public.guard_soundoffs WHERE id = '${SO(12)}') = '2026-11-02'`, 'control 16: both rows must have committed and the End anchors to Monday at store B (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: '17 RACE: service-role day-off insert || a Restore-like writer holding the guard lock and the day-off index entry -> the insert waits, no deadlock, then 23505',
      race: { s1: `BEGIN; ${asService} ${guardLock(2)} UPDATE public.guard_soundoffs SET deleted_at = NULL, deleted_by = NULL WHERE id = '${SO(4)}'; ${tryDo('s1', 'PERFORM 1')} ${WAIT_ADVISORY} COMMIT;`,
        s2: `${GATE_LOCKED} ${asService} ${tryDo('s2', ins(13, 2, A, 'day_off', '2026-11-02 10:00+08'))}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'refused:23505:%')}
        ${assert(`${liveCount(2)} = 1`, 'race 17: only the restored day-off lives')}`,
      expect: 'pass',
    },
    {
      name: '18 RACE: locked edit moving a Start to store B || session insert at store A -> the insert waits, then EWS01; the DTR cell is the committed edit',
      race: { s1: `BEGIN; ${asService} ${guardLock(3)} UPDATE public.guard_soundoffs SET detachment_id = '${B}' WHERE id = '${SO(3)}'; ${tryDo('s1', 'PERFORM 1')} ${WAIT_ADVISORY} COMMIT;`,
        s2: `${GATE_LOCKED} ${asAuth(1)} ${tryDo('s2', ins(14, 3, A, 'start', '2026-11-02 12:00+08'))}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'refused:EWS01:one_store_clash')}
        ${assert(`${liveCount(3)} = 1 AND (SELECT detachment_id FROM public.dtr_entries WHERE guard_id = '${G(3)}' AND work_date = '2026-11-02') = '${B}'`, 'race 18: the DTR cell must match the committed edit')}`,
      expect: 'pass',
    },
    {
      name: '19 a shift-only UPDATE of a legacy-clash row takes NO advisory lock and commits; a counted UPDATE of the same row does (positive control)',
      check: `${asService}
        BEGIN; UPDATE public.guard_soundoffs SET shift = 'NS' WHERE id = '${SO(1)}';
        ${assert(`(SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) = 0`, '19: a shift-only update must take no advisory lock')} COMMIT;
        BEGIN; UPDATE public.guard_soundoffs SET type = 'day_off' WHERE id = '${SO(1)}';
        ${assert(`(SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) = 1`, '19: a counted update must take the guard lock')} COMMIT;
        ${assert(`(SELECT shift FROM public.guard_soundoffs WHERE id = '${SO(1)}') = 'NS' AND (SELECT type FROM public.guard_soundoffs WHERE id = '${SO(1)}') = 'day_off'`, '19: both updates committed on the legacy pair')}`,
      expect: 'pass',
    },
    {
      name: 'iso: REPEATABLE READ refuses a counted INSERT (one_store_isolation), allows a soft delete and a timestamp-plus-delete; READ COMMITTED passes',
      check: `${rr('rr_ins', ins(21, 5, A, 'start', '2026-11-05 08:00+08'))}
        ${rr('rr_del', `UPDATE public.guard_soundoffs SET deleted_at = now() WHERE id = '${SO(5)}'`)}
        ${rr('rr_tsdel', `UPDATE public.guard_soundoffs SET deleted_at = now(), submitted_at = submitted_at + interval '1 hour' WHERE id = '${SO(6)}'`)}
        ${asService} ${tryDo('rc_ins', ins(22, 5, A, 'start', '2026-11-05 09:00+08'))}
        ${asPostgres}
        ${outcome('rr_ins', 'refused:P0001:one_store_isolation')} ${outcome('rr_del', 'ok')} ${outcome('rr_tsdel', 'ok')} ${outcome('rc_ins', 'ok')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.guard_soundoffs WHERE id = '${SO(21)}') AND (SELECT deleted_at IS NOT NULL FROM public.guard_soundoffs WHERE id = '${SO(5)}')`, 'iso: the refused insert wrote nothing, the delete landed')}`,
      expect: 'pass',
    },
    {
      name: 'F4 RACE: merge_detachment waits on the lock of an edited guard while ANOTHER guard files first at src -> the merge refuses, moves nothing, no deadlock',
      race: { s1: `BEGIN; ${asService} ${guardLock(6)} UPDATE public.guard_soundoffs SET shift = 'NS' WHERE id = '${SO(8)}'; ${ins(31, 7, SRC, 'start', '2026-11-03 08:00+08')}; ${tryDo('s1', 'PERFORM 1')} ${WAIT_ADVISORY} COMMIT;`,
        s2: `${GATE_LOCKED} ${asService} ${tryDo('s2', `PERFORM public.merge_detachment('${SRC}', '${DST}')`)}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'refused:P0001:New filings arrived at this store during the merge%')}
        ${assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${SRC}') AND (SELECT count(*) FROM public.guard_soundoffs WHERE detachment_id = '${SRC}') = 2`, 'F4: nothing may have moved and src must still exist')}`,
      expect: 'pass',
    },
    {
      name: 'F4b RACE: a first filing at src (foreign-key check done, not committed) || merge_detachment -> the merge waits on the src row, then refuses; the filing keeps its store',
      race: { s1: `BEGIN; ${asService} ${ins(32, 7, SRC, 'start', '2026-11-03 08:00+08')}; ${tryDo('s1', 'PERFORM 1')} ${WAIT_BLOCKED} COMMIT;`,
        s2: `${GATE_SLEEPING} ${asService} ${tryDo('s2', `PERFORM public.merge_detachment('${SRC}', '${DST}')`)}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'refused:P0001:New filings arrived at this store during the merge%')}
        ${assert(`EXISTS (SELECT 1 FROM public.detachments WHERE id = '${SRC}') AND (SELECT detachment_id FROM public.guard_soundoffs WHERE id = '${SO(32)}') = '${SRC}'`, 'F4b: src must exist and the filing must keep its store')}`,
      expect: 'pass',
    },
    {
      name: 'F4b RACE CONTROL (src row lock removed): the merge succeeds and ON DELETE SET NULL strips the store of the filing that landed meanwhile',
      payload: noRowLock,
      race: { s1: `BEGIN; ${asService} ${ins(32, 7, SRC, 'start', '2026-11-03 08:00+08')}; ${tryDo('s1', 'PERFORM 1')} ${WAIT_BLOCKED} COMMIT;`,
        s2: `${GATE_SLEEPING} ${asService} ${tryDo('s2', `PERFORM public.merge_detachment('${SRC}', '${DST}')`)}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'ok')}
        ${assert(`(SELECT detachment_id IS NULL FROM public.guard_soundoffs WHERE id = '${SO(32)}')`, 'control F4b: the filing must have lost its store (the race did not happen)')}`,
      expect: 'pass',
    },
    {
      name: 'F4 RACE (no arrival): the same merge, only a locked edit of the guard -> it waits, then completes and relabels the rows and the DTR cell',
      race: { s1: `BEGIN; ${asService} ${guardLock(6)} UPDATE public.guard_soundoffs SET shift = 'NS' WHERE id = '${SO(8)}'; ${tryDo('s1', 'PERFORM 1')} ${WAIT_ADVISORY} COMMIT;`,
        s2: `${GATE_LOCKED} ${asService} ${tryDo('s2', `PERFORM public.merge_detachment('${SRC}', '${DST}')`)}` },
      check: `${asPostgres} ${outcome('s1', 'ok')} ${outcome('s2', 'ok')}
        ${assert(`NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = '${SRC}') AND (SELECT detachment_id FROM public.guard_soundoffs WHERE id = '${SO(8)}') = '${DST}'
          AND (SELECT detachment_id FROM public.dtr_entries WHERE guard_id = '${G(6)}') = '${DST}'`, 'F4: the merge must have completed')}`,
      expect: 'pass',
    },
  ],
}
