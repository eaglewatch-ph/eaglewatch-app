// scripts/sql-arms/20261112100000-reclassify-employee-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// reclassify_employee, LIVE definition 20270124130000 (login profiles locked after the advisory lock, before the employee row; same 9-arg signature
// as 20261112100000): the CROSS-SESSION proofs. The functional proof (every transition, title rules, slots, history, login roles, rollbacks, grants) is supabase/tests/reclassify_employee_atomic.test.sql; this spec holds what one session cannot show:
// the ORDER of locks and the outcome of overlapping transactions on one employee, with store groups ENABLED (a client with
// gapless_store_groups), because only then does the store-group advisory lock exist.
//
// HARNESS (the dblink holder / arm pattern of 20261108120000-gm-file-movement-race.mjs). The check session opens dblink sessions
// ('holder', 'arm', 'probe', 'bar'), drives them in a fixed order and judges COMMITTED state. Nothing is timed by sleeping: every wait
// is "until blocked" or "until finished", bounded, and a race that did not happen fails the arm ("race did not happen").
// The world is a minimal fixture with the REAL triggers that matter: the SA-uniqueness trigger (20260504120000),
// store_groups_lock_first and its three bindings (20261005120000: detachments are not modelled, employees.employee_type and
// detachment_supervisors are), the real history table (20260604140000), and the offboarding trigger body as 20270309110000 leaves it (it saves what
// it deletes, so it also reads detachments and the allowance rows and takes a key-share lock on the detachment). The function under
// test is the REAL migration text: the ORIGINAL migration (20261112100000: operational_roles_for_employee_type and the direction CHECK widening it
// creates besides the function) followed by the LIVE definition (20270124130000), which replaces the function. Every control mutates the LIVE text
// only. A sql-arms spec may only readFileSync (scripts/lib/sql-arms-completeness.mjs fails closed on readdirSync), so the live file is named here:
// when a later migration redefines the 9-arg reclassify_employee, re-point MIG_LIVE_FILE (the smoke arm fails if the loaded body lacks the #3153 profile lock).
//
//   1  LOCK ORDER. holder: holds the store-group advisory lock (a store-group operation), uncommitted; arm: the RPC, seen waiting on
//      the ADVISORY lock; a third session proves the arm holds NO employee row lock (FOR UPDATE NOWAIT succeeds); commit -> the RPC
//      completes. CONTROL: the RPC that locks the employee row first holds it while it waits (NOWAIT fails 55P03).
//   1p LOCK ORDER (login profile). holder: holds the selected login's profile row; arm: the RPC with that login selected, seen waiting on it; the
//      NOWAIT probe proves the arm holds NO employee row; commit -> the RPC completes and rewrites the login. CONTROL: the profiles locked after the
//      employee row hold it while they wait (55P03).
//   2  DOUBLE CALL. holder: the RPC (guard -> sa), uncommitted; arm: the identical call, seen blocked; commit -> the arm gets
//      reclassify_stale, one history row, one slot.   2b same with store groups OFF (the arm waits on the employee row instead).
//      CONTROL: without the expected-type check the second caller is not told stale (the one-row assertion is the only thing left).
//   2c CROSS-EMPLOYEE (R1-B1). Two DIFFERENT employees promoted to SA at the SAME empty detachment, store groups OFF (no advisory lock, two
//      different employee rows): the second call must wait on the detachment row and then get reclassify_sa_conflict; exactly one SA slot.
//      CONTROL: with the detachment only FOR SHARE (the old text) both commit and the detachment ends with two SAs.
//   3a ORDINARY UPDATE FIRST (store groups on). holder: an employee_type UPDATE as the edit form sends it, uncommitted; arm: the RPC
//      waits on the advisory lock; commit -> stale, no deadlock.   3b RPC FIRST: holder: the RPC; arm: the ordinary update waits and
//      then succeeds, no deadlock.
//      CONTROL (3c): the RPC with the advisory lock taken LATE (what an unguarded slot write does through its statement trigger) and an
//      ordinary update interleave into a lock cycle: one of them dies with 40P01.
//   4  OFFBOARDING (F8). The offboarding status UPDATE takes the employee row, then its trigger deletes the slots (advisory lock);
//      the RPC takes the advisory lock, then the row. Parked with a test-local trigger between the row lock and the slot delete, the
//      two form a cycle: EXACTLY one dies with 40P01 (the app maps it to retry text), the survivor commits, and the end state is consistent
//      (a separated employee holds no slot; the history row exists iff the type changed).
//      CONTROL: with store groups off the same schedule has no cycle and nothing dies.
import fs from 'node:fs'

const MIG_ORIG = fs.readFileSync('supabase/migrations/20261112100000_reclassify_employee_atomic.sql', 'utf8')
const MIG_LIVE_FILE = 'supabase/migrations/20270124130000_reclassify_employee_profiles_lock_first.sql'
const MIG_LIVE = fs.readFileSync(MIG_LIVE_FILE, 'utf8')
if (!MIG_LIVE.includes('CREATE OR REPLACE FUNCTION public.reclassify_employee(\n  p_employee_id              uuid,') || !MIG_LIVE.includes('p_context_detachment_id    uuid   DEFAULT NULL\n)')) {
  throw new Error(`${MIG_LIVE_FILE}: is not the 9-argument reclassify_employee definition`)
}
// the payload for the real arms and, with a mutated live text, for each control
const payloadOf = (live) => `${MIG_ORIG}\n${live}`
const MIG = payloadOf(MIG_LIVE)
const HIST_MIG = fs.readFileSync('supabase/migrations/20260604140000_employee_classification_changes.sql', 'utf8')
const SA_MIG = 'supabase/migrations/20260504120000_demand_section.sql'
const SG_MIG = 'supabase/migrations/20261005120000_store_group_names_schema.sql'
const OFFBOARD_MIG = fs.readFileSync('supabase/migrations/20260722160000_clear_supervisor_assignment_on_permanent_out.sql', 'utf8')
const EXIT_MIG = fs.readFileSync('supabase/migrations/20270309110000_supervisor_exit_snapshots.sql', 'utf8')

const sliceFile = (file, from, to) => {
  const ls = fs.readFileSync(file, 'utf8').split('\n')
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, b + 1).join('\n')
}
const saUniqueness = sliceFile(SA_MIG, 'CREATE OR REPLACE FUNCTION public.detachment_supervisors_sa_uniqueness()', 'EXECUTE FUNCTION public.detachment_supervisors_sa_uniqueness();')
const lockFirst = sliceFile(SG_MIG, 'CREATE OR REPLACE FUNCTION public.store_groups_lock_first()', 'RETURN NULL;') + '\nEND $$;'

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const LOCK_BLOCK = /  IF EXISTS \(SELECT 1 FROM public\.clients WHERE gapless_store_groups\) THEN\n    PERFORM pg_advisory_xact_lock\(hashtext\('store_group_renumber'\)\);\n  END IF;\n/
const lockText = MIG_LIVE.match(LOCK_BLOCK)?.[0]
if (!lockText) throw new Error('the advisory lock block of the migration was not found')
const BARRIER_KEY = 7112100001
// control 1: the employee row first, the advisory lock after it (the order the repo contract forbids)
const MIG_ROW_FIRST = payloadOf(mutate(mutate(MIG_LIVE, LOCK_BLOCK, '', 'the early lock block'),
  /  -- 2\. Expected-type compare-and-set/, `${lockText}\n  -- 2. Expected-type compare-and-set`, 'the compare-and-set anchor'))
// control 1p: the selected login profiles locked AFTER the employee row (the order the accessibility filing's profiles-first lock cycles against)
const PROFILE_LOCK = /  PERFORM 1\n     FROM public\.profiles p\n    WHERE p\.id = ANY \(SELECT DISTINCT a FROM unnest\(coalesce\(p_update_login_account_ids, '\{\}'::uuid\[\]\)\) AS a WHERE a IS NOT NULL\)\n    ORDER BY p\.id\n      FOR UPDATE;\n/
const profileLockText = MIG_LIVE.match(PROFILE_LOCK)?.[0]
if (!profileLockText) throw new Error('the login profile lock block of the live migration was not found')
const MIG_PROFILES_AFTER_ROW = payloadOf(mutate(mutate(MIG_LIVE, PROFILE_LOCK, '', 'the early profile lock'),
  /  -- 2\. Expected-type compare-and-set/, `${profileLockText}\n  -- 2. Expected-type compare-and-set`, 'the profile lock anchor'))
// control 2: no stale check (the one-row UPDATE assertion is the only guard left)
const MIG_NO_STALE = payloadOf(mutate(MIG_LIVE, /IF v_emp\.employee_type IS DISTINCT FROM p_expected_type THEN/, 'IF false THEN', 'the stale check'))
// control 4: the detachment locked FOR SHARE (self-compatible), as before R1-B1
const MIG_DET_SHARE = payloadOf(mutate(MIG_LIVE, /FROM public\.detachments d WHERE d\.id = p_detachment_id FOR NO KEY UPDATE;/, 'FROM public.detachments d WHERE d.id = p_detachment_id FOR SHARE;', 'the detachment row lock'))
// control 3: no early advisory lock, and a barrier right after the row lock so the schedule can park the RPC there; the slot DML then
// takes the lock late through store_groups_lock_sup, exactly like a writer that never took it first
const MIG_LATE_LOCK = payloadOf(mutate(mutate(MIG_LIVE, LOCK_BLOCK, '', 'the early lock block'),
  /  -- 2\. Expected-type compare-and-set/, `  PERFORM pg_advisory_xact_lock(${BARRIER_KEY});\n  -- 2. Expected-type compare-and-set`, 'the barrier anchor'))

const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const D1 = 'd9d9d9d9-0000-4000-8000-000000000001'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=rce_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE public.clients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, gapless_store_groups boolean NOT NULL DEFAULT false);
CREATE TABLE public.detachments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, client_id uuid REFERENCES public.clients(id),
  status text NOT NULL DEFAULT 'operational');
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_type text NOT NULL, status text NOT NULL DEFAULT 'on_duty',
  guard_code text, position text, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.supervisor_profiles (employee_id uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE);
CREATE TABLE public.detachment_supervisors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL REFERENCES public.employees(id)   ON DELETE CASCADE,
  position text, promotion_order_label text, shift text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, employee_id));
-- the real history table (the migration widens its CHECK)
${HIST_MIG}
-- the real SA-uniqueness trigger
${saUniqueness}
-- the real store-group lock and its bindings on the two tables the RPC writes (20261005120000)
${lockFirst}
CREATE TRIGGER store_groups_lock_emp BEFORE UPDATE OF employee_type ON public.employees FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();
CREATE TRIGGER store_groups_lock_sup BEFORE INSERT OR UPDATE OR DELETE ON public.detachment_supervisors FOR EACH STATEMENT EXECUTE FUNCTION public.store_groups_lock_first();
-- the offboarding trigger: a permanent-out status deletes the person's slots and saves them (20270309110000 replaces the function)
${OFFBOARD_MIG}
-- what 20270309110000 reads, and the two helpers its read policy names (the policy is not under test here)
CREATE TABLE public.detachment_supervisor_allowance (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL,
  employee_id uuid NOT NULL, client_subsidized text, agency_subsidized text, effective_from date NOT NULL, effective_to date, updated_at timestamptz NOT NULL DEFAULT now());
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT false';
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT false';
${EXIT_MIG}
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

INSERT INTO public.clients (id, name, gapless_store_groups) VALUES ('${CLIENT}', 'rce client', true);
INSERT INTO public.detachments (id, name, client_id) VALUES ('${D1}', 'rce det', '${CLIENT}');

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c9c9c9c9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- an employee of p_type (guard_code RCE<n>); p_slot gives it a leftover slot at D1
CREATE FUNCTION fx.mk(n int, p_type text, p_slot text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.employees (id, employee_type, guard_code, position) VALUES (fx.e(n), p_type, 'RCE' || n, CASE p_type WHEN 'sa' THEN 'Security Assistant' ELSE 'Security Guard' END);
  IF p_slot IS NOT NULL THEN INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES ('${D1}', fx.e(n), p_slot); END IF;
END $f$;

-- the statements the sessions send
CREATE FUNCTION fx.rpc_sql(n int, p_from text, p_to text, p_det uuid DEFAULT NULL, p_title text DEFAULT NULL, p_logins uuid[] DEFAULT '{}') RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.reclassify_employee(%L, %L, %L, ''race'', NULL, %L::uuid[], %L, %L)::text', fx.e(n), p_from, p_to, p_logins, p_det, p_title) $f$;
-- an employee of p_type whose login (profile id fx.e(1000 + n)) is linked through user_id
CREATE FUNCTION fx.mk_login(n int, p_type text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.mk(n, p_type);
  INSERT INTO public.profiles (id) VALUES (fx.e(1000 + n));
  UPDATE public.employees SET user_id = fx.e(1000 + n) WHERE id = fx.e(n);
END $f$;
CREATE FUNCTION fx.upd_type_sql(n int, p_type text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.employees SET employee_type = %L WHERE id = %L', p_type, fx.e(n)) $f$;

-- ---- the dblink sessions ----
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until p_waiter's backend is blocked behind p_holder's (bounded).
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'rce_' || p_waiter AND h.application_name = 'rce_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Wait until p_label's statement is blocked on anything OR has finished (bounded): the real RPC may run to the end before its peer starts.
CREATE FUNCTION fx.wait_parked_or_done(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF dblink_is_busy(p_label) = 0 THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'rce_' || p_label AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % neither blocked nor finished', p_label;
END $f$;
-- Is p_label waiting on an advisory lock?
CREATE FUNCTION fx.waits_on_advisory(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'rce_' || p_label AND l.locktype = 'advisory' AND NOT l.granted) $f$;
-- Try a statement on a dblink session and say how it ended: 'ok' or the SQLSTATE (a NOWAIT probe that finds the row locked says 55P03).
CREATE FUNCTION fx.try_lock(p_label text, p_sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN PERFORM * FROM dblink(p_label, p_sql) AS t(r text); RETURN 'ok';
EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE; END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- readers
CREATE FUNCTION fx.etype(n int)  RETURNS text LANGUAGE sql AS $f$ SELECT employee_type FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.estatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.nslots(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.detachment_supervisors WHERE employee_id = fx.e(n) $f$;
CREATE FUNCTION fx.nhist(n int)  RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.employee_classification_changes WHERE employee_id = fx.e(n) $f$;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')

// 1: a store-group operation holds the advisory lock; the RPC must wait on THAT, holding no employee row
const schedule1 = (n) => `
${open('holder', 'arm', 'probe')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', 'SELECT pg_advisory_xact_lock(hashtext(''store_group_renumber''))::text');
SELECT fx.send('arm', 'a1', fx.rpc_sql(${n}, 'guard', 'sa', '${D1}'::uuid));
SELECT fx.wait_blocked('arm', 'holder');
${assert(`fx.waits_on_advisory('arm')`, 'race did not happen: the RPC is not waiting on the advisory lock')}
CREATE TEMP TABLE probe_res AS SELECT fx.try_lock('probe', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE NOWAIT', fx.e(${n}))) AS r;
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a1');`

// 1p: another transaction holds the SELECTED LOGIN PROFILE (the guard's accessibility filing locks profiles first); the RPC with that login selected
// must wait on the profile holding NO employee row (profiles before the employee row, #3153)
const schedule1p = (n) => `
${open('holder', 'arm', 'probe')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.profiles WHERE id = %L FOR UPDATE', fx.e(1000 + ${n})));
SELECT fx.send('arm', 'a1p', fx.rpc_sql(${n}, 'guard', 'sa', '${D1}'::uuid, NULL, ARRAY[fx.e(1000 + ${n})]));
SELECT fx.wait_blocked('arm', 'holder');
CREATE TEMP TABLE probe_res AS SELECT fx.try_lock('probe', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE NOWAIT', fx.e(${n}))) AS r;
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a1p');`

// 2: a holder RPC (uncommitted) and the identical call behind it
const schedule2 = (n) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.rpc_sql(${n}, 'guard', 'sa', '${D1}'::uuid));
SELECT fx.send('arm', 'a2', fx.rpc_sql(${n}, 'guard', 'sa', '${D1}'::uuid));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a2');`

// 2c: two different employees, one detachment: the holder's RPC is uncommitted; the arm's RPC must queue behind it (or, on the old text,
// run straight through - the wait is "blocked or finished", never a sleep)
const schedule2c = (a, b) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.rpc_sql(${a}, 'guard', 'sa', '${D1}'::uuid));
SELECT fx.send('arm', 'a2c', fx.rpc_sql(${b}, 'guard', 'sa', '${D1}'::uuid));
SELECT fx.wait_parked_or_done('arm');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a2c');`
const twoSas = `(SELECT count(*) FROM public.detachment_supervisors ds JOIN public.employees e ON e.id = ds.employee_id
                  WHERE ds.detachment_id = '${D1}' AND e.employee_type = 'sa')`

// 3a: the edit form's employee_type UPDATE holds (uncommitted); the RPC waits and finds the type moved
const schedule3a = (n) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', fx.upd_type_sql(${n}, 'sa'));
SELECT fx.send('arm', 'a3', fx.rpc_sql(${n}, 'guard', 'supervisor', NULL, 'Supervisor'));
SELECT fx.wait_blocked('arm', 'holder');
${assert(`fx.waits_on_advisory('arm')`, 'race did not happen: the RPC is not waiting on the advisory lock the UPDATE took')}
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a3');`

// 3b: the RPC holds (uncommitted); the ordinary UPDATE waits and then commits
const schedule3b = (n) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.rpc_sql(${n}, 'guard', 'supervisor', NULL, 'Supervisor'));
SELECT fx.send('arm', 'b3', fx.upd_type_sql(${n}, 'sa'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'b3');`

// 3c: a barrier parks the RPC right after its employee row lock; the ordinary UPDATE (advisory lock first, then the row) queues behind
// it; releasing the barrier lets the RPC reach its slot DELETE, whose statement trigger wants the advisory lock the UPDATE holds
const schedule3c = (n) => `
${open('bar', 'holder', 'arm')}
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('holder', 'c_rpc', fx.rpc_sql(${n}, 'sa', 'guard'));
SELECT fx.wait_blocked('holder', 'bar');
SELECT fx.send('arm', 'c_upd', fx.upd_type_sql(${n}, 'supervisor'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('holder', 'c_rpc', 'arm', 'c_upd');`

// 4: the offboarding UPDATE is parked (test-local trigger) after its row lock; the RPC queues on that row holding the advisory lock;
// releasing the barrier lets the offboarding trigger reach its slot DELETE
const schedule4 = (n) => `
${open('bar', 'off', 'rpc')}
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('off', 'off', format('UPDATE public.employees SET status = ''resigned'' WHERE id = %L', fx.e(${n})));
SELECT fx.wait_blocked('off', 'bar');
SELECT fx.send('rpc', 'rpc', fx.rpc_sql(${n}, 'sa', 'guard'));
SELECT fx.wait_blocked('rpc', 'off');
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('off', 'off', 'rpc', 'rpc');`

// wait (bounded) until one of two statements ends, then let the survivor end too and record both
const settle = `
CREATE FUNCTION fx.settle(p_a text, p_a_step text, p_b text, p_b_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_a) = 0 OR dblink_is_busy(p_b) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  PERFORM fx.finish(p_a, p_a_step);
  PERFORM fx.finish(p_b, p_b_step);
END $f$;`

// the offboarding barrier: fires on the status UPDATE before trg_clear_supervisor_assignment_on_permanent_out (AFTER triggers run in name order)
const barrierTrigger = `
CREATE FUNCTION public.rce_t_barrier() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NULL; END $f$;
CREATE TRIGGER aaa_rce_t_barrier AFTER UPDATE OF status ON public.employees FOR EACH ROW
  WHEN (new.status = 'resigned') EXECUTE FUNCTION public.rce_t_barrier();`

const noDeadlock = (a, b) => `(${out(a)} IS DISTINCT FROM '40P01' AND ${out(b)} IS DISTINCT FROM '40P01')`
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

export default {
  fixture: `${fixture}\n${settle}`,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the payload loads, the function exists with its grants, the direction CHECK allows lateral',
      check: `
${assert(`to_regprocedure('public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)') IS NOT NULL`, 'smoke: the function must exist')}
${assert(`(SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)')) LIKE '%#3153%'`, 'smoke: the loaded body must be the live (profiles-first) definition')}
${assert(`(SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.clear_supervisor_assignment_on_permanent_out()')) LIKE '%supervisor_exit_snapshots%'`, 'smoke: the offboarding trigger must be the one that saves the exit')}
${assert(`NOT has_function_privilege('authenticated', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)', 'EXECUTE') AND has_function_privilege('service_role', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid)', 'EXECUTE')`, 'smoke: service_role only')}
INSERT INTO public.employees (id, employee_type) VALUES (fx.e(900), 'sa');
INSERT INTO public.employee_classification_changes (employee_id, from_type, to_type, direction) VALUES (fx.e(900), 'sa', 'supervisor', 'lateral');`,
      expect: 'pass' },

    { name: '1. LOCK ORDER: the RPC waits on the store-group advisory lock and holds NO employee row while it waits; it then completes',
      check: `
SELECT fx.mk(1, 'guard', 'Supervisor');
${schedule1(1)}
${assert(`(SELECT r FROM probe_res) = 'ok'`, 'lock order: the RPC held the employee row while waiting for the advisory lock')}
${assert(`${out('a1')} = 'ok' AND fx.etype(1) = 'sa' AND fx.nhist(1) = 1 AND fx.nslots(1) = 1`, 'lock order: the RPC must complete after the holder commits')}`,
      expect: 'pass' },
    { name: '1. LOCK ORDER CONTROL: the RPC that locks the employee row first holds it while it waits for the advisory lock (NOWAIT probe fails 55P03)',
      payload: MIG_ROW_FIRST,
      check: `
SELECT fx.mk(2, 'guard', 'Supervisor');
${schedule1(2)}
${verdict(`(SELECT r FROM probe_res) = '55P03'`, 'lock order: the RPC held the employee row while waiting for the advisory lock', `(SELECT r FROM probe_res)`)}`,
      expectError: 'lock order: the RPC held the employee row while waiting for the advisory lock' },

    { name: '1p. LOCK ORDER (login profile): the RPC with a login selected waits on the profile row held elsewhere and holds NO employee row while it waits; it then completes',
      check: `
SELECT fx.mk_login(21, 'guard');
${schedule1p(21)}
${assert(`(SELECT r FROM probe_res) = 'ok'`, 'profile lock order: the RPC held the employee row while waiting for the login profile')}
${assert(`${out('a1p')} = 'ok' AND fx.etype(21) = 'sa' AND fx.nhist(21) = 1 AND (SELECT roles FROM public.profiles WHERE id = fx.e(1021)) <> '{}'`, 'profile lock order: the RPC must complete and rewrite the login after the holder commits')}`,
      expect: 'pass' },
    { name: '1p. LOCK ORDER (login profile) CONTROL: the RPC that locks the employee row before the profiles holds it while it waits for the profile (NOWAIT probe fails 55P03)',
      payload: MIG_PROFILES_AFTER_ROW,
      check: `
SELECT fx.mk_login(22, 'guard');
${schedule1p(22)}
${verdict(`(SELECT r FROM probe_res) = '55P03'`, 'profile lock order: the RPC held the employee row while waiting for the login profile', `(SELECT r FROM probe_res)`)}`,
      expectError: 'profile lock order: the RPC held the employee row while waiting for the login profile' },

    { name: '2. DOUBLE CALL (store groups on): the second identical call waits, then gets reclassify_stale; one history row, one slot',
      check: `
SELECT fx.mk(3, 'guard');
${schedule2(3)}
${assert(`${out('a2')} = 'P0001' AND ${detail('a2')} LIKE 'reclassify_stale%'`, 'double call: the second caller must be told reclassify_stale')}
${assert(`fx.etype(3) = 'sa' AND fx.nhist(3) = 1 AND fx.nslots(3) = 1`, 'double call: exactly one history row and one slot')}`,
      expect: 'pass' },
    { name: '2b. DOUBLE CALL (store groups off): the second call waits on the employee row instead and still gets reclassify_stale',
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `
SELECT fx.mk(4, 'guard');
${schedule2(4)}
${assert(`${out('a2')} = 'P0001' AND ${detail('a2')} LIKE 'reclassify_stale%'`, 'double call: the second caller must be told reclassify_stale')}
${assert(`fx.etype(4) = 'sa' AND fx.nhist(4) = 1 AND fx.nslots(4) = 1`, 'double call: exactly one history row and one slot')}`,
      expect: 'pass' },
    { name: '2. DOUBLE CALL CONTROL: without the expected-type check the second caller is not told stale',
      payload: MIG_NO_STALE,
      check: `
SELECT fx.mk(5, 'guard');
${schedule2(5)}
${verdict(`${detail('a2')} NOT LIKE 'reclassify_stale%'`, 'double call: the second caller was not told stale', `${out('a2')} || ' ' || coalesce(${detail('a2')}, '')`)}`,
      expectError: 'double call: the second caller was not told stale' },

    { name: '2c. CROSS-EMPLOYEE (store groups off): two guards promoted to SA at one detachment: the second waits on the detachment row, is told reclassify_sa_conflict; one SA',
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `
SELECT fx.mk(11, 'guard');
SELECT fx.mk(12, 'guard');
${schedule2c(11, 12)}
${assert(`${out('a2c')} = 'P0001' AND ${detail('a2c')} LIKE 'reclassify_sa_conflict%'`, 'cross-employee: the second caller must be told reclassify_sa_conflict')}
${assert(`${twoSas} = 1 AND fx.etype(11) = 'sa' AND fx.etype(12) = 'guard' AND fx.nhist(12) = 0`, 'cross-employee: exactly one SA on the detachment, the loser rolled back whole')}`,
      expect: 'pass' },
    { name: '2c. CROSS-EMPLOYEE CONTROL: with the detachment only FOR SHARE (the old text) both commit and the detachment ends with two SAs',
      payload: MIG_DET_SHARE,
      setup: `UPDATE public.clients SET gapless_store_groups = false;`,
      check: `
SELECT fx.mk(13, 'guard');
SELECT fx.mk(14, 'guard');
${schedule2c(13, 14)}
${verdict(`${twoSas} = 2`, 'cross-employee: two SAs committed on one detachment', `${twoSas}::text || ' ' || ${out('a2c')}`)}`,
      expectError: 'cross-employee: two SAs committed on one detachment' },

    { name: '3a. RPC vs an ordinary employee_type UPDATE that holds first (store groups on): the RPC waits on the advisory lock, then gets stale; no deadlock',
      check: `
SELECT fx.mk(6, 'guard', 'Supervisor');
${schedule3a(6)}
${assert(`${out('a3')} = 'P0001' AND ${detail('a3')} LIKE 'reclassify_stale%'`, 'vs update: the RPC must see the moved type and be told stale')}
${assert(`fx.etype(6) = 'sa' AND fx.nhist(6) = 0 AND fx.nslots(6) = 1`, 'vs update: the update stands, nothing else was written (the leftover slot is untouched)')}`,
      expect: 'pass' },
    { name: '3b. RPC first, then an ordinary employee_type UPDATE (store groups on): the update waits and commits; no deadlock',
      check: `
SELECT fx.mk(7, 'guard', 'Supervisor');
${schedule3b(7)}
${assert(`${out('b3')} = 'ok'`, 'vs update: the waiting update must complete')}
${assert(`fx.etype(7) = 'sa' AND fx.nhist(7) = 1`, 'vs update: the RPC history row and the update both stand')}`,
      expect: 'pass' },
    { name: '3c. CONTROL: an RPC that takes the store-group lock late (after its employee row) and an ordinary update close a lock cycle: 40P01',
      payload: MIG_LATE_LOCK,
      check: `
SELECT fx.mk(8, 'sa', 'Security Assistant');
${schedule3c(8)}
${verdict(`NOT ${noDeadlock('c_rpc', 'c_upd')}`, 'vs update: no deadlock expected', `${out('c_rpc')} || ' ' || ${out('c_upd')}`)}`,
      expectError: 'vs update: no deadlock expected' },

    { name: '4. OFFBOARDING (F8): offboarding (row, then advisory lock) vs the RPC (advisory lock, then row): exactly one dies with 40P01, the survivor commits, the end state is consistent',
      setup: barrierTrigger,
      check: `
SELECT fx.mk(9, 'sa', 'Security Assistant');
${schedule4(9)}
${assert(`(${out('off')} = '40P01')::int + (${out('rpc')} = '40P01')::int = 1`, 'offboarding: exactly one session must die with 40P01')}
${assert(`(${out('off')} = 'ok') OR (${out('rpc')} = 'ok')`, 'offboarding: the other session must commit')}
${assert(`CASE WHEN ${out('off')} = 'ok' THEN fx.estatus(9) = 'resigned' AND fx.nslots(9) = 0 AND fx.etype(9) = 'sa' AND fx.nhist(9) = 0
              ELSE fx.estatus(9) = 'on_duty' AND fx.nslots(9) = 0 AND fx.etype(9) = 'guard' AND fx.nhist(9) = 1 END`,
        'offboarding: the survivor alone must have committed: separated => no slot and no history; reclassified => guard, no slot, one demote row')}
${assert(`(SELECT count(*) FROM public.supervisor_exit_snapshots WHERE employee_id = fx.e(9)) = (${out('off')} = 'ok')::int`, 'offboarding: the exit is saved exactly when the offboarding committed')}`,
      expect: 'pass' },
    { name: '4. OFFBOARDING CONTROL: with store groups off there is no advisory lock and the same schedule has no cycle (nothing dies)',
      setup: `UPDATE public.clients SET gapless_store_groups = false;\n${barrierTrigger}`,
      check: `
SELECT fx.mk(10, 'sa', 'Security Assistant');
${schedule4(10)}
${verdict(`(${out('off')} = '40P01')::int + (${out('rpc')} = '40P01')::int = 1`, 'offboarding: exactly one session must die with 40P01', `${out('off')} || ' ' || ${out('rpc')}`)}`,
      expectError: 'control did not bite' },
  ],
}
