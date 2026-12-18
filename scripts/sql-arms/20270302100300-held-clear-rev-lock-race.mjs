// scripts/sql-arms/20270302100300-held-clear-rev-lock-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 20270302100300 (#244 R2-B1 / R3-S1, #256, #252): the CROSS-SESSION proof that gm_clear_untrusted_movement (the final bigint form, audited in its own transaction) compares the movement's version (rev) UNDER A ROW LOCK.
// The functional proof (allow / deny, NULL version, a stale version, the audit row) is supabase/tests/gm_edit_family.test.sql B23-B25, F7-F8 and G1-G12; those finish the movement write before the clear starts, so they
// would still pass if the FOR UPDATE were dropped. This spec holds what one session cannot show: a clear that starts while another session's edit of the movement (the real rev trigger moves rev) is still uncommitted.
//
// WORLD: a minimal stand-in (guard_movement_reports with rev, gm_untrusted_movements, audit_log, profiles, auth.users, a no-op _gm_require, auth.uid() from the claims GUC) carrying THIS migration's function and its rev
// trigger, cut out by markers (a missing marker throws). The arm runs SET ROLE authenticated with claims; the function is SECURITY DEFINER (owner), so RLS is not modelled.
// HARNESS: the dblink holder / arm pattern of 20270124120000-request-delete-live-guard-race.mjs. Nothing is timed by sleeping: every wait is "until blocked" or "until finished", bounded.
//
//   a   holder = an edit of the held movement (the rev trigger moves rev), uncommitted; arm = the clear with the version the super admin reviewed (before the edit): BLOCKS on the movement, and after
//       the holder commits it answers {"status":"changed"} and the hold is still open and NO audit row was written. CONTROL (the FOR UPDATE removed): the clear returns 'cleared' at
//       once on the pre-edit version and the hold is released while the edit lands.
//   b   (allow) nothing pending: the clear with the current version clears the hold and writes exactly one guard_movement.held_clear audit row.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270302100300_guard_movement_rev.sql', 'utf8')

function cut(sql, re, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`marker "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return hits[0]
}
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}

const CLEAR_FN = cut(MIG, /CREATE OR REPLACE FUNCTION public\.gm_clear_untrusted_movement\(p_id uuid, p_note text, p_expected_rev bigint, p_audit jsonb\)[\s\S]*?\n\$fn\$;/, 'gm_clear_untrusted_movement')
const GRANT = 'GRANT EXECUTE ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb) TO authenticated;'
cut(MIG, new RegExp(GRANT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the grant')
const BUMP_FN = cut(MIG, /CREATE OR REPLACE FUNCTION public\.guard_movement_reports_bump_rev\(\)[\s\S]*?\n\$fn\$;/, 'guard_movement_reports_bump_rev')
const REV_TRIGGER = cut(MIG, /CREATE OR REPLACE TRIGGER trg_zz_guard_movement_reports_rev\n[^;]*;/, 'the rev trigger')
const PAYLOAD = `${BUMP_FN}\n${REV_TRIGGER}\n${CLEAR_FN}\n${GRANT}`
// control = the same function with the row lock removed: a plain read of the version
const NO_LOCK = `${BUMP_FN}\n${REV_TRIGGER}\n${mutate(CLEAR_FN, /WHERE r\.id = p_id FOR UPDATE;/, 'WHERE r.id = p_id;', 'clear without FOR UPDATE')}\n${GRANT}`

const M = 'c2c2c2c2-0000-4000-8000-000000000001'
const U = 'a2a2a2a2-0000-4000-8000-000000000001'
const V0 = 1 // the version (rev) the super admin reviewed
const V1 = 2 // the version after the edit
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=rl_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $f$;
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE FUNCTION public._gm_require(p_role text, p_a uuid DEFAULT NULL, p_b uuid DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$ SELECT $f$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, email text);
CREATE TABLE public.audit_log (id bigserial PRIMARY KEY, created_at timestamptz NOT NULL, actor_id uuid, actor_email text, actor_role text, action text NOT NULL, resource_type text, resource_id text, ip text, user_agent text, metadata jsonb);
CREATE TABLE public.guard_movement_reports (id uuid PRIMARY KEY, rev bigint NOT NULL DEFAULT 1, notes text);
CREATE TABLE public.gm_untrusted_movements (movement_id uuid PRIMARY KEY REFERENCES public.guard_movement_reports(id), reason text NOT NULL, cleared_at timestamptz, cleared_by uuid, clear_note text);

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'rl_' || p_waiter AND h.application_name = 'rl_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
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
-- readers (the committed state)
CREATE FUNCTION fx.hold_open() RETURNS boolean LANGUAGE sql AS $f$ SELECT cleared_at IS NULL FROM public.gm_untrusted_movements WHERE movement_id = '${M}' $f$;
CREATE FUNCTION fx.edit_stamp() RETURNS bigint LANGUAGE sql AS $f$ SELECT rev FROM public.guard_movement_reports WHERE id = '${M}' $f$;
CREATE FUNCTION fx.audit_rows() RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.audit_log WHERE action = 'guard_movement.held_clear' AND resource_id = '${M}' $f$;
`

// the world every arm starts from: a held movement at the version the super admin reviewed
const world = `
INSERT INTO public.profiles (id, email) VALUES ('${U}', 'Super.Admin@example.test');
INSERT INTO public.guard_movement_reports (id) VALUES ('${M}');
INSERT INTO public.gm_untrusted_movements (movement_id, reason) VALUES ('${M}', 'pgtap');`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`
const got = (...steps) => steps.map((s) => `coalesce(${out(s)}, 'null') || ' ' || coalesce(${detail(s)}, 'null')`).join(` || ' | ' || `)

const asSuperAdmin = (label) => `SELECT fx.exec('${label}', 'SET ROLE authenticated'); SELECT fx.exec('${label}', $q$SET request.jwt.claims = '{"sub":"${U}","role":"authenticated"}'$q$);`
const EDIT = `UPDATE public.guard_movement_reports SET notes = 'edited' WHERE id = '${M}'`   // the rev trigger moves rev
const clearAt = (v) => `SELECT public.gm_clear_untrusted_movement('${M}', 'reviewed on paper', ${v}, '{"ip":"198.51.100.7","user_agent":"arm-agent"}'::jsonb)::text`

// holder = the edit, uncommitted; arm = the clear with the pre-edit version (blocks on the movement; judged after the holder commits)
const scheduleBlocked = `
SELECT fx.conn('holder'); SELECT fx.conn('arm');
${asSuperAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$${EDIT}$q$);
SELECT fx.send('arm', 'a_clear', $q$${clearAt(V0)}$q$);
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a_clear');`
// control: without the lock the clear does not wait: it answers while the holder is still open
const scheduleStale = `
SELECT fx.conn('holder'); SELECT fx.conn('arm');
${asSuperAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$${EDIT}$q$);
SELECT fx.send('arm', 'a_clear', $q$${clearAt(V0)}$q$);
SELECT fx.finish('arm', 'a_clear');
SELECT fx.exec('holder', 'COMMIT');`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'SMOKE: the payload loads: the final version-checked clear exists',
      setup: world,
      check: assert(`to_regprocedure('public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb)') IS NOT NULL`, 'smoke: the function must exist'),
      expect: 'pass' },

    { name: 'a. HOLDER = an edit of the held movement (uncommitted): the clear with the reviewed version blocks, then answers changed; the hold stays open',
      setup: world,
      check: `${scheduleBlocked}
${assert(`${out('a_clear')} = 'ok' AND ${detail('a_clear')} = '{"status": "changed"}' AND fx.hold_open() AND fx.edit_stamp() = ${V1} AND fx.audit_rows() = 0`, 'race a: the clear must wait for the edit and then answer changed, leaving the hold open with no audit row')}`,
      expect: 'pass' },
    { name: 'a. CONTROL (the FOR UPDATE removed): the clear answers cleared on the pre-edit version and the hold is released while the edit lands',
      payload: NO_LOCK, setup: world,
      check: `${scheduleStale}
${verdict(`${out('a_clear')} = 'ok' AND ${detail('a_clear')} = '{"status": "cleared"}' AND NOT fx.hold_open() AND fx.edit_stamp() = ${V1}`, 'race a: the hold was released on a version that had been edited', got('a_clear'))}`,
      expectError: 'race a: the hold was released on a version that had been edited' },

    { name: 'b. ALLOW: nothing pending: the clear with the current version clears the hold',
      setup: world,
      check: `
SELECT fx.conn('arm');
${asSuperAdmin('arm')}
SELECT fx.send('arm', 'b_clear', $q$${clearAt(V0)}$q$);
SELECT fx.finish('arm', 'b_clear');
${assert(`${out('b_clear')} = 'ok' AND ${detail('b_clear')} = '{"status": "cleared"}' AND NOT fx.hold_open() AND fx.audit_rows() = 1`, 'race b: a clear at the current version must clear the hold and write its one audit row')}`,
      expect: 'pass' },
  ],
}
