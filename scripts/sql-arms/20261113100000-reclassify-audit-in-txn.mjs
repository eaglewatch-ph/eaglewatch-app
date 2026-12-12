// scripts/sql-arms/20261113100000-reclassify-audit-in-txn.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// reclassify_employee 10-arg wrapper (20261113100000): the CROSS-SESSION proof that the audit rows are part of the change's
// transaction. The functional proof (every audit row, exact metadata, order, validation, rollback of a refused call, grants) is
// supabase/tests/reclassify_employee_audit_in_txn.test.sql; the lock-order proofs of the core are
// scripts/sql-arms/20261112100000-reclassify-employee-race.mjs (left untouched: its frozen-proof and cache rules).
//
// What one session cannot show, and this spec does: two overlapping callers on ONE employee, the old 9-arg shape (no audit) and the
// new 10-arg shape (audit in the transaction), decide by the core's row lock who commits; the loser is told reclassify_stale and
// leaves NO audit row; only a 10-arg WINNER leaves audit rows; and a 10-arg holder that rolls back leaves none either.
//
// HARNESS: the dblink holder / arm pattern of 20261112100000-reclassify-employee-race.mjs. The check session opens dblink sessions
// ('holder', 'arm'), drives them in a fixed order and judges COMMITTED state. Nothing is timed by sleeping: every wait is "until
// blocked" or "until finished", bounded, and a race that did not happen fails the arm ("race did not happen").
//
// FIXTURE. A minimal world: the tables the core touches, the REAL history table (20260604140000), and audit_log with the REAL
// actor_role CHECK set (20261012140000). auth.users is a one-column stub (the real table has dozens of columns): it only exists so
// the foreign keys that point at it (audit_log.actor_id, as on prod) have a target. The functions under test are the REAL migrations.
//
// CONTROL. A wrapper that SWALLOWS the core's refusal and still writes an audit row (what an audit written outside the core's
// transaction semantics would amount to for a loser): the loser then leaves an audit row for a change that never happened, which the
// "loser writes none" assertion must catch.
import fs from 'node:fs'

const CORE_MIG = fs.readFileSync('supabase/migrations/20261112100000_reclassify_employee_atomic.sql', 'utf8')
const WRAP_MIG = fs.readFileSync('supabase/migrations/20261113100000_reclassify_employee_audit_in_txn.sql', 'utf8')
const HIST_MIG = fs.readFileSync('supabase/migrations/20260604140000_employee_classification_changes.sql', 'utf8')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const CORE_CALL = /  v_ret := public\.reclassify_employee\(p_employee_id, p_expected_type, p_to_type, p_reason, p_changed_by,\n\s+p_update_login_account_ids, p_detachment_id, p_slot_position, p_context_detachment_id\);/
const WRAP_SWALLOWS = mutate(WRAP_MIG, CORE_CALL,
  `  BEGIN
    v_ret := public.reclassify_employee(p_employee_id, p_expected_type, p_to_type, p_reason, p_changed_by,
                                        p_update_login_account_ids, p_detachment_id, p_slot_position, p_context_detachment_id);
  EXCEPTION WHEN OTHERS THEN
    v_ret := jsonb_build_object('from_type', p_expected_type, 'to_type', p_to_type, 'direction', 'promote', 'position', 'x',
                                'slots_removed', '[]'::jsonb, 'slot_added', NULL, 'roles', '[]'::jsonb, 'skipped_accounts', '[]'::jsonb);
  END;`, 'the core call')

const ACTOR = 'c8c8c8c8-0000-4000-8000-0000000000c1'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=rai_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
-- STUB: the real auth.users has dozens of columns; the arms only need a primary key for the foreign keys that point at it.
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
-- the real history table (the core migration widens its CHECK)
${HIST_MIG}
-- audit_log as on prod: 20260507174342 (columns) with the actor_role CHECK as widened by 20261012140000
CREATE TABLE public.audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  actor_id      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_email   text,
  actor_role    text NOT NULL DEFAULT 'system'
                CONSTRAINT audit_log_actor_role_check
                CHECK (actor_role IN ('super_admin','department_manager','admin','supervisor','sa','guard','system','anonymous')),
  action        text NOT NULL,
  resource_type text,
  resource_id   text,
  ip            text,
  user_agent    text,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb
);
-- Mimic Supabase: functions created in public are born executable by every API role; the migrations' REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

INSERT INTO auth.users (id) VALUES ('${ACTOR}');
INSERT INTO public.clients (id, name) VALUES ('c8c8c8c8-0000-4000-8000-0000000000f1', 'rai client');

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text);

CREATE FUNCTION fx.e(n int)   RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c8c8c8c8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.acc(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c8c8c8c8-0000-4000-8000-a' || lpad(n::text, 11, '0'))::uuid $f$;
-- a guard (guard_code RAI<n>) with one login account (profile roles {guard}); promoting it to supervisor changes the account's roles
CREATE FUNCTION fx.mk(n int) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.profiles (id, roles) VALUES (fx.acc(n), ARRAY['guard']);
  INSERT INTO public.employees (id, employee_type, guard_code, position, user_id) VALUES (fx.e(n), 'guard', 'RAI' || n, 'Security Guard', fx.acc(n));
END $f$;

-- the statements the sessions send: the OLD 9-key shape and the NEW 10-key shape
CREATE FUNCTION fx.rpc9_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.reclassify_employee(%L, ''guard'', ''supervisor'', ''race'', %L, %L, NULL, ''Supervisor'', NULL)::text',
                fx.e(n), '${ACTOR}', ARRAY[fx.acc(n)]) $f$;
CREATE FUNCTION fx.rpc10_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.reclassify_employee(%L, ''guard'', ''supervisor'', ''race'', %L, %L, NULL, ''Supervisor'', NULL, %L::jsonb)::text',
                fx.e(n), '${ACTOR}', ARRAY[fx.acc(n)],
                '{"actor_email":"Race@Rai.Invalid","actor_role":"super_admin","ip":"203.0.113.9","user_agent":"rai","login_update_requested":true,"app_skipped_accounts":[]}') $f$;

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
                WHERE w.application_name = 'rai_' || p_waiter AND h.application_name = 'rai_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d);
END $f$;

-- readers (committed state, from the check session)
CREATE FUNCTION fx.etype(n int) RETURNS text LANGUAGE sql AS $f$ SELECT employee_type FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.nhist(n int) RETURNS int  LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.employee_classification_changes WHERE employee_id = fx.e(n) $f$;
CREATE FUNCTION fx.roles(n int) RETURNS text LANGUAGE sql AS $f$ SELECT roles::text FROM public.profiles WHERE id = fx.acc(n) $f$;
-- audit rows that name the employee (the reclassify row by resource, the per-account rows by metadata.employee_id)
CREATE FUNCTION fx.naudit(n int) RETURNS int LANGUAGE sql AS $f$
  SELECT count(*)::int FROM public.audit_log WHERE resource_id = fx.e(n)::text OR metadata ->> 'employee_id' = fx.e(n)::text $f$;
CREATE FUNCTION fx.audit_actions(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(action, ',' ORDER BY created_at, id), '') FROM public.audit_log WHERE resource_id = fx.e(n)::text OR metadata ->> 'employee_id' = fx.e(n)::text $f$;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
// the winner committed once: type changed, one history row, the account's roles follow
const OUT_ROLES = `'{guard,supervisor}'`

// holder: sql_h uncommitted; arm: sql_a seen blocked behind it; then the holder commits (or rolls back) and the arm finishes
const schedule = (n, holderSql, armSql, end) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', ${holderSql}(${n}));
SELECT fx.send('arm', 'arm${n}', ${armSql}(${n}));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', '${end}');
SELECT fx.finish('arm', 'arm${n}');`

const loserIsStale = (n) => assert(`${out(`arm${n}`)} = 'P0001' AND ${detail(`arm${n}`)} LIKE 'reclassify_stale%'`, `loser: the second caller must be told reclassify_stale`)

// the two audit rows a 10-arg winner leaves for one employee with one account: employee.reclassify, then the grant
const WINNER_ROWS = `'employee.reclassify,user.role.grant'`

export default {
  fixture,
  payload: `${CORE_MIG}\n${WRAP_MIG}`,
  arms: [
    { name: 'SMOKE: both overloads load; the 10-arg is service_role-only; a plain 10-arg call writes the audit rows with the change',
      check: `
${assert(`(SELECT count(*) FROM pg_proc WHERE proname = 'reclassify_employee' AND pronamespace = 'public'::regnamespace) = 2`, 'smoke: exactly two overloads')}
${assert(`to_regprocedure('public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)') IS NOT NULL`, 'smoke: the 10-arg must exist')}
${assert(`NOT has_function_privilege('authenticated', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.reclassify_employee(uuid,text,text,text,uuid,uuid[],uuid,text,uuid,jsonb)', 'EXECUTE')`, 'smoke: the 10-arg is service_role only')}
SELECT fx.mk(1);
SELECT public.reclassify_employee(fx.e(1), 'guard', 'supervisor', 'smoke', '${ACTOR}', ARRAY[fx.acc(1)], NULL, 'Supervisor', NULL,
  '{"actor_role":"super_admin","login_update_requested":true}'::jsonb) IS NOT NULL AS ran;
${assert(`fx.etype(1) = 'supervisor' AND fx.audit_actions(1) = ${WINNER_ROWS}`, 'smoke: the change and its audit rows must be there')}`,
      expect: 'pass' },

    { name: '1. 9-ARG WINNER, 10-ARG LOSER: the loser waits on the employee row, is told reclassify_stale and writes NO audit row; the old shape wrote none either',
      check: `
SELECT fx.mk(11);
${schedule(11, 'fx.rpc9_sql', 'fx.rpc10_sql', 'COMMIT')}
${loserIsStale(11)}
${assert(`fx.etype(11) = 'supervisor' AND fx.nhist(11) = 1 AND fx.roles(11) = ${OUT_ROLES}`, '9 beats 10: exactly one change committed')}
${assert(`fx.naudit(11) = 0`, '9 beats 10: neither the 9-arg winner nor the 10-arg loser may leave an audit row')}`,
      expect: 'pass' },

    { name: '2. 10-ARG WINNER, 9-ARG LOSER: only the winner writes audit rows (reclassify, then grant), the loser none',
      check: `
SELECT fx.mk(12);
${schedule(12, 'fx.rpc10_sql', 'fx.rpc9_sql', 'COMMIT')}
${loserIsStale(12)}
${assert(`fx.etype(12) = 'supervisor' AND fx.nhist(12) = 1 AND fx.roles(12) = ${OUT_ROLES}`, '10 beats 9: exactly one change committed')}
${assert(`fx.audit_actions(12) = ${WINNER_ROWS}`, '10 beats 9: exactly the winner two audit rows')}`,
      expect: 'pass' },

    { name: '3. 10-ARG WINNER, 10-ARG LOSER: one set of audit rows (the winner), none from the loser',
      check: `
SELECT fx.mk(13);
${schedule(13, 'fx.rpc10_sql', 'fx.rpc10_sql', 'COMMIT')}
${loserIsStale(13)}
${assert(`fx.etype(13) = 'supervisor' AND fx.nhist(13) = 1`, '10 beats 10: exactly one change committed')}
${assert(`fx.audit_actions(13) = ${WINNER_ROWS}`, '10 beats 10: exactly one set of audit rows')}`,
      expect: 'pass' },

    { name: '4. 10-ARG HOLDER ROLLS BACK: its audit rows vanish with the change; the waiting 10-arg call then commits ITS change with ITS rows',
      check: `
SELECT fx.mk(14);
${schedule(14, 'fx.rpc10_sql', 'fx.rpc10_sql', 'ROLLBACK')}
${assert(`${out('arm14')} = 'ok'`, 'rollback: the waiting call must complete after the holder rolls back')}
${assert(`fx.etype(14) = 'supervisor' AND fx.nhist(14) = 1 AND fx.roles(14) = ${OUT_ROLES}`, 'rollback: exactly one change committed')}
${assert(`fx.audit_actions(14) = ${WINNER_ROWS}`, 'rollback: exactly one set of audit rows, the second caller')}`,
      expect: 'pass' },

    { name: '4b. 10-ARG HOLDER ROLLS BACK, nothing follows: no change and no audit row survives',
      check: `
SELECT fx.mk(15);
${open('holder')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.rpc10_sql(15));
SELECT fx.exec('holder', 'ROLLBACK');
${assert(`fx.etype(15) = 'guard' AND fx.nhist(15) = 0 AND fx.roles(15) = '{guard}' AND fx.naudit(15) = 0`, 'rollback only: the change and its audit rows are all gone')}`,
      expect: 'pass' },

    { name: '5. CONTROL: a wrapper that swallows the core refusal still writes audit rows for the LOSER: the "loser writes none" assertion must catch it',
      payload: `${CORE_MIG}\n${WRAP_SWALLOWS}`,
      check: `
SELECT fx.mk(16);
${schedule(16, 'fx.rpc9_sql', 'fx.rpc10_sql', 'COMMIT')}
DO $t$ BEGIN
  IF (fx.naudit(16) > 0) IS TRUE THEN RAISE EXCEPTION 'loser: wrote audit rows for a change that never happened';
  ELSE RAISE EXCEPTION 'control did not bite: %', fx.audit_actions(16); END IF;
END $t$;`,
      expectError: 'loser: wrote audit rows for a change that never happened' },
  ],
}
