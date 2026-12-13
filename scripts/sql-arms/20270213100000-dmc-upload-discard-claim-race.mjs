// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the DMC upload discard claim (issue #53, PR #74 review round 1, item R1-S1; migration 20270213100000_dmc_upload_discard_claim.sql).
// The functional proof (grants, tombstones, the refusals, the raw-UPDATE guard) is supabase/tests/dmc_upload_discard_claim*.test.sql, run in ONE session each; this spec holds what one
// session cannot show: the claim and a save of the SAME path overlapping, in both orders. Deleting the advisory lock from either side (or changing its key on one side) leaves every
// sequential assertion green and reopens the race that deletes the PDF a committed sheet points at.
//
// WORLD. Minimal profiles / clients / detachments / payroll_periods / dmc_documents / storage.objects, stand-ins for auth.uid() and the role helpers, a results table. The migration under
// test is the REAL file; the race saves with dmc_insert_generated_sheet. dmc_regenerate and dmc_refresh_beyond_supplement each carry their OWN copy of the lock + isolation +
// tombstone branch (nothing is shared), so the ORDER arm below checks all three bodies statically: the advisory lock must come before the isolation check and the tombstone check.
//
// RACE A (writer first). s1 saves a sheet at PATH and holds its transaction open; s2 (service_role) claims PATH once it is seen waiting on s1. The claim must answer FALSE (it sees the
// committed row after the lock), leave no tombstone, and the sheet row stays.
//   CONTROL: the lock removed from the claim. s2 does not wait, reads no row (s1's is uncommitted), records a tombstone and answers TRUE: the cleanup would delete a live PDF.
// RACE B (claim first). s1 claims PATH (TRUE) and holds; s2 (a save of the same path) is seen waiting on s1, then must be refused 22023 once the tombstone commits: no sheet is saved.
//   CONTROL: the lock removed from the three writers. s2 does not wait, does not see the uncommitted tombstone and saves: a live sheet points at a claimed (deleted) file.
// RACE C (claim first, raw path UPDATE; issue #83, PR #74 item R3-S1). A sheet already holds PDF. s1 claims PDF2 (TRUE) and holds; s2 (service_role) re-points the sheet at PDF2
//   with a plain UPDATE, which only the dmc_documents_guard_pdf_path trigger guards. s2 is seen waiting on s1, then is refused 22023 once the tombstone commits: the sheet keeps PDF.
//   The pgTAP case for this branch sees a tombstone committed in its own transaction, so it stays green without the trigger's lock; only this overlap shows the lock matters.
//   CONTROL: the lock removed from the trigger. s2 does not wait, misses the uncommitted tombstone and moves the sheet onto a path the cleanup then deletes.
// ORDER (static, R2-S1). In the migrated database, each writer's body (pg_get_functiondef) has its lock before its isolation check and its tombstone check: a lock moved below the
//   tombstone read keeps the lock string (the WRITER_LOCK count above) and every sequential test green, yet lets a writer read before the claim commits and then save.
//   CONTROL: per writer, the migration with that writer's lock moved below its tombstone check; the arm must fail.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270213100000_dmc_upload_discard_claim.sql', 'utf8')
const CLAIM_LOCK = "  PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || p_path, 0));\n"
const WRITER_LOCK = "    PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || p_pdf_path, 0));\n"
if (MIG.split(CLAIM_LOCK).length !== 2) throw new Error('control: the claim lock was not found exactly once, the control would be vacuous')
if (MIG.split(WRITER_LOCK).length !== 4) throw new Error('control: the three writer locks were not found, the control would be vacuous')
const MIG_NO_CLAIM_LOCK = MIG.replace(CLAIM_LOCK, () => '')
const MIG_NO_WRITER_LOCK = MIG.split(WRITER_LOCK).join('')
const TRIGGER_LOCK = "    PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || NEW.pdf_path, 0));\n"
if (MIG.split(TRIGGER_LOCK).length !== 2) throw new Error('control: the trigger lock was not found exactly once, the control would be vacuous')
const MIG_NO_TRIGGER_LOCK = MIG.replace(TRIGGER_LOCK, () => '')
if (MIG_NO_CLAIM_LOCK === MIG || MIG_NO_WRITER_LOCK === MIG || MIG_NO_TRIGGER_LOCK === MIG) throw new Error('control: a lock was not removed, the control would be vacuous')

// the tombstone block of a writer, and a writer's body start: the ORDER controls move the lock below the former, inside the latter
const TOMB_BLOCK = "    IF EXISTS (SELECT 1 FROM public.dmc_discarded_uploads u WHERE u.path = p_pdf_path) THEN\n      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';\n    END IF;\n"
const WRITERS = ['dmc_insert_generated_sheet', 'dmc_regenerate', 'dmc_refresh_beyond_supplement']
const lockBelowTombstone = (fn) => {
  const start = MIG.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`)
  const lock = MIG.indexOf(WRITER_LOCK, start)
  const tomb = MIG.indexOf(TOMB_BLOCK, start)
  if (start < 0 || lock < 0 || tomb < lock) throw new Error(`control: ${fn} has no lock followed by a tombstone check, the control would be vacuous`)
  const end = tomb + TOMB_BLOCK.length
  return MIG.slice(0, lock) + MIG.slice(lock + WRITER_LOCK.length, end) + WRITER_LOCK + MIG.slice(end)
}

const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const DET = 'd8d8d8d8-0000-4000-8000-000000000001'
const BATCH = 'b8b8b8b8-0000-4000-8000-000000000001'
const PERIOD = 'P1'
const PDF = `${DET}/${PERIOD}/payroll/unsigned-1.pdf`
const PDF2 = `${DET}/${PERIOD}/payroll/unsigned-2.pdf`

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('race.sub', true), '')::uuid $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT r && ARRAY['admin','super_admin','department_manager']::text[] $f$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL, admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, client_id uuid, batch_id uuid);
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL, period_code text NOT NULL, start_date date NOT NULL, end_date date NOT NULL,
  status text NOT NULL DEFAULT 'closed');
CREATE TABLE public.dmc_documents (id uuid NOT NULL DEFAULT gen_random_uuid(), detachment_id uuid, client_id uuid NOT NULL, period_code text NOT NULL, period_type text,
  period_start date, period_end date, pdf_path text, created_by uuid, prepared_by_name text, reviewed_by_name text, group_label text, render_props jsonb, batch_id uuid,
  voided_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE storage.objects (bucket_id text, name text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.race_results (session text, outcome text);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
-- as on Supabase: the runner's service_role is a plain NOLOGIN role, and race C's trigger runs as service_role (INVOKER) against the RLS-on, policy-less tombstone table
ALTER ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO service_role;
INSERT INTO public.profiles (id, status, roles) VALUES ('${ADMIN}', 'active', ARRAY['super_admin']);
INSERT INTO public.detachments (id, client_id, batch_id) VALUES ('${DET}', '${CLIENT}', '${BATCH}');
INSERT INTO public.payroll_periods (batch_id, period_code, start_date, end_date) VALUES ('${BATCH}', '${PERIOD}', '2026-09-01', '2026-09-15');
INSERT INTO storage.objects (bucket_id, name) VALUES ('dmc-documents', '${PDF}');
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
// s1 holds until it OBSERVES s2 blocked on it; nothing is timed by sleeping
const WAIT_S2_BLOCKED = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// the control has no lock to wait on: s1 commits only after s2's own transaction has committed (its result row is visible)
const WAIT_S2_DONE = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never finished';
END $w$;`
// s2 starts only once another backend has written the table (s1, after it took the advisory lock)
const gate = (table) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.${table}'::regclass AND l.granted
               AND l.mode = 'RowExclusiveLock' AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote ${table}';
END $g$;`

const SAVE = `SELECT set_config('race.sub', '${ADMIN}', false);
INSERT INTO public.race_results (session, outcome)
SELECT 'SESSION', 'saved' FROM public.dmc_insert_generated_sheet('${DET}', '${CLIENT}', '${PERIOD}', 'payroll', '2026-09-01', '2026-09-15', '${BATCH}', '${PDF}', 'P', NULL, '7', '{}'::jsonb);`
const claimOf = (path) => `SET ROLE service_role; INSERT INTO public.race_results (session, outcome) SELECT 'SESSION', public.dmc_claim_upload_discard('${path}')::text; RESET ROLE;`
const CLAIM = claimOf(PDF)

// race A: s1 saves and holds; s2 claims
const raceA = { s1: `BEGIN; ${SAVE.replace('SESSION', 's1')} ${WAIT_S2_BLOCKED} COMMIT;`, s2: `${gate('dmc_documents')}\n${CLAIM.replace('SESSION', 's2')}` }
const raceANoLock = { s1: `BEGIN; ${SAVE.replace('SESSION', 's1')} ${WAIT_S2_DONE} COMMIT;`, s2: raceA.s2 }
const checkA = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'saved'`, 'race A: s1 must save its sheet')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'false'`, 'race A: a claim queued behind a committing save of the path must answer false (the upload stays)')}
${assert(`(SELECT count(*) FROM public.dmc_discarded_uploads) = 0`, 'race A: no tombstone may be recorded for a path a committed sheet references')}
${assert(`(SELECT count(*) FROM public.dmc_documents WHERE pdf_path = '${PDF}') = 1`, 'race A: the sheet row must stay')}`

// race B: s1 claims and holds; s2 saves the same path, records a refusal (22023) instead of dying so the arm can assert it
const s2Save = `${gate('dmc_discarded_uploads')}
SELECT set_config('race.sub', '${ADMIN}', false);
DO $x$ BEGIN
  INSERT INTO public.race_results (session, outcome)
  SELECT 's2', 'saved' FROM public.dmc_insert_generated_sheet('${DET}', '${CLIENT}', '${PERIOD}', 'payroll', '2026-09-01', '2026-09-15', '${BATCH}', '${PDF}', 'P', NULL, '7', '{}'::jsonb);
EXCEPTION WHEN sqlstate '22023' THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'refused');
END $x$;`
const raceB = { s1: `BEGIN; ${CLAIM.replace('SESSION', 's1')} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Save }
const raceBNoLock = { s1: `BEGIN; ${CLAIM.replace('SESSION', 's1')} ${WAIT_S2_DONE} COMMIT;`, s2: s2Save }
const checkB = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'true'`, 'race B: s1 must claim the path')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race B: a save queued behind a committing claim of its path must be refused')}
${assert(`(SELECT count(*) FROM public.dmc_documents) = 0`, 'race B: no sheet may be saved at a path the app claimed for discard')}
${assert(`(SELECT count(*) FROM public.dmc_discarded_uploads) = 1`, 'race B: the tombstone must be recorded')}`

// race C: a sheet already at PDF (written after the migration, so its trigger is in place); s1 claims PDF2 and holds; s2 re-points the sheet at PDF2 with a raw UPDATE as
// service_role and records a refusal (22023) instead of dying
const sheetAtPdf = `INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_type, pdf_path, batch_id) VALUES ('${DET}', '${CLIENT}', '${PERIOD}', 'payroll', '${PDF}', '${BATCH}');`
const s2Repoint = `${gate('dmc_discarded_uploads')}
SET ROLE service_role;
DO $x$ BEGIN
  UPDATE public.dmc_documents SET pdf_path = '${PDF2}' WHERE pdf_path = '${PDF}';
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'moved');
EXCEPTION WHEN sqlstate '22023' THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'refused');
END $x$;
RESET ROLE;`
const raceC = { s1: `BEGIN; ${claimOf(PDF2).replace('SESSION', 's1')} ${WAIT_S2_BLOCKED} COMMIT;`, s2: s2Repoint }
const raceCNoLock = { s1: `BEGIN; ${claimOf(PDF2).replace('SESSION', 's1')} ${WAIT_S2_DONE} COMMIT;`, s2: s2Repoint }
const checkC = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'true'`, 'race C: s1 must claim the new path')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'refused'`, 'race C: a path update queued behind a committing claim of its new path must be refused')}
${assert(`(SELECT count(*) FROM public.dmc_documents WHERE pdf_path = '${PDF}') = 1`, 'race C: the sheet must keep its original path')}
${assert(`(SELECT count(*) FROM public.dmc_documents WHERE pdf_path = '${PDF2}') = 0`, 'race C: no sheet may point at the claimed path')}
${assert(`(SELECT count(*) FROM public.dmc_discarded_uploads WHERE path = '${PDF2}') = 1`, 'race C: the tombstone must be recorded')}`

// ORDER: positions of the first lock call, isolation check and tombstone read in each writer's definition (the definition carries the migrated body, comments included, none of which
// spells these tokens); every one must exist and the lock must be first
const orderCheck = `DO $o$ DECLARE r record; l int; i int; t int; BEGIN
  FOR r IN SELECT p.proname, pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname IN (${WRITERS.map((w) => `'${w}'`).join(', ')}) LOOP
    l := position('pg_advisory_xact_lock(hashtextextended(' in r.def);
    i := position('current_setting(''transaction_isolation'')' in r.def);
    t := position('FROM public.dmc_discarded_uploads' in r.def);
    IF l = 0 OR i = 0 OR t = 0 THEN RAISE EXCEPTION 'order: % lacks its lock, isolation check or tombstone check', r.proname; END IF;
    IF NOT (l < i AND l < t) THEN RAISE EXCEPTION 'order: the advisory lock of % must come before its isolation check and its tombstone check', r.proname; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc p WHERE p.proname IN (${WRITERS.map((w) => `'${w}'`).join(', ')})) <> 3 THEN RAISE EXCEPTION 'order: expected the three writers'; END IF;
END $o$;`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migration loads in the minimal world; a save, then a claim of its path, answers false',
      check: `SELECT set_config('race.sub', '${ADMIN}', false);
SELECT * FROM public.dmc_insert_generated_sheet('${DET}', '${CLIENT}', '${PERIOD}', 'payroll', '2026-09-01', '2026-09-15', '${BATCH}', '${PDF}', 'P', NULL, '7', '{}'::jsonb);
SET ROLE service_role;
${assert(`public.dmc_claim_upload_discard('${PDF}') = false`, 'smoke: a claim of a saved path answers false')}
RESET ROLE;`,
      expect: 'pass' },
    { name: 'RACE A: a claim queued behind a save of the same path is seen waiting, then answers false; no tombstone, the sheet stays',
      race: raceA, check: checkA, expect: 'pass' },
    { name: 'RACE A CONTROL: without the lock in the claim it does not wait, answers true and records a tombstone beside a live sheet (proves the arm bites)',
      payload: MIG_NO_CLAIM_LOCK, race: raceANoLock, check: checkA,
      expectError: 'a claim queued behind a committing save of the path must answer false' },
    { name: 'RACE B: a save queued behind a claim of the same path is seen waiting, then refused 22023 once the tombstone commits; no sheet is saved',
      race: raceB, check: checkB, expect: 'pass' },
    { name: 'RACE B CONTROL: without the lock in the writers the save does not wait, misses the uncommitted tombstone and saves (proves the arm bites)',
      payload: MIG_NO_WRITER_LOCK, race: raceBNoLock, check: checkB,
      expectError: 'a save queued behind a committing claim of its path must be refused' },
    { name: 'RACE C: a service-role UPDATE re-pointing a sheet at a path being claimed is seen waiting, then refused 22023 once the tombstone commits; the sheet keeps its path',
      inject: sheetAtPdf, race: raceC, check: checkC, expect: 'pass' },
    { name: 'RACE C CONTROL: without the lock in the pdf_path trigger the UPDATE does not wait, misses the uncommitted tombstone and moves the sheet (proves the arm bites)',
      payload: MIG_NO_TRIGGER_LOCK, inject: sheetAtPdf, race: raceCNoLock, check: checkC,
      expectError: 'a path update queued behind a committing claim of its new path must be refused' },
    { name: 'ORDER: in all three writers the advisory lock comes before the isolation check and the tombstone check', check: orderCheck, expect: 'pass' },
    ...WRITERS.map((fn) => ({
      name: `ORDER CONTROL: with the lock of ${fn} moved below its tombstone check the arm fails (proves the arm bites)`,
      payload: lockBelowTombstone(fn), check: orderCheck, expectError: `the advisory lock of ${fn} must come before`,
    })),
  ],
}
