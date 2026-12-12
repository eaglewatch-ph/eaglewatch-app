// scripts/sql-arms/20270124120000-request-delete-live-guard-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// 20270124120000 (#3254, round 1): the CROSS-SESSION proof for R1-B2 (and the lock of R1-B1's link guard). The functional proof (allow / deny, the link clear, the system path) is
// supabase/tests/licence_guard_request_override.test.sql T30 and rls_guard_requests_filer_guard.test.sql; this spec holds what one session cannot show: a delete / link clear that runs while another
// editor's UPDATE of the linked movement's review_status is still uncommitted.
//
// WORLD: a minimal stand-in (guard_movement_reports, guard_requests with the real FK ON DELETE SET NULL; auth.uid() from the claims GUC; is_active_user / is_admin_tier / licence_can_override true) carrying
// THIS migration's two trigger functions, cut out by markers (a missing marker throws). The sessions run SET ROLE authenticated with claims; RLS is not modelled (row locks do not depend on it).
// HARNESS: the dblink holder / arm pattern of 20261216100000-coguard-vote-ordering-race.mjs. Nothing is timed by sleeping: every wait is "until blocked" or "until finished", bounded.
//
//   a   holder = the editor's review_status UPDATE cancelled -> acknowledged, uncommitted; arm = an editor's DELETE of the approved request: BLOCKS on the movement, and after the holder commits it is
//       refused (42501): the request is still there. CONTROL (the pre-fix plain read, FOR SHARE removed): the delete commits at once on the stale 'cancelled' and the movement ends live with no request.
//   b   the same holder; arm = an editor's CLEAR of the link of the approved request: blocks, then refused (42501), the link is unchanged. CONTROL (plain read): the clear commits on the stale state.
//   c   (allow) nothing pending, the movement is cancelled: the delete goes through.
//   d   (R2-B1) holder = the editor's request DELETE (passes: the movement is cancelled), uncommitted, holding its FOR SHARE on the movement; arm = an editor's revive of the movement (cancelled -> acknowledged): queued
//       behind the delete, and after the commit it is refused (42501): no approved request holds the movement. CONTROL (no revive trigger): the revive lands after the delete and the swap is live with no request.
//   e   (R2-B1, serial) the delete commits, then the revive: refused. CONTROL (no revive trigger): it lands.
//   f   (allow) the request still approves and links the movement: the revive goes through.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270124120000_request_delete_live_guard.sql', 'utf8')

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

const fn = (name) => cut(MIG, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(\\)[\\s\\S]*?\\n\\$fn\\$;`), name)
const DEL_FN = fn('guard_requests_named_delete_guard')
const LINK_FN = fn('guard_requests_live_link_guard')
const TRIGGERS = `CREATE TRIGGER guard_requests_named_delete_guard BEFORE DELETE ON public.guard_requests FOR EACH ROW EXECUTE FUNCTION public.guard_requests_named_delete_guard();
CREATE TRIGGER guard_requests_live_link_guard BEFORE UPDATE OF materialized_movement_id ON public.guard_requests FOR EACH ROW EXECUTE FUNCTION public.guard_requests_live_link_guard();`
const REVIVE_FN = fn('guard_movement_reports_revive_guard')
const REVIVE_TRIGGER = `CREATE TRIGGER guard_movement_reports_revive_guard BEFORE UPDATE OF review_status, applied_to_status ON public.guard_movement_reports FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_revive_guard();`
const payloadOf = (del, link, withRevive = true, revive = REVIVE_FN) => `${del}\n\n${link}\n\n${revive}\n\n${TRIGGERS}${withRevive ? `\n${REVIVE_TRIGGER}` : ''}`
const PAYLOAD = payloadOf(DEL_FN, LINK_FN)
const NO_REVIVE = payloadOf(DEL_FN, LINK_FN, false)
// control for g: the revive guard as it was before R3-B2 (no isolation refusal)
const NO_ISO = payloadOf(DEL_FN, LINK_FN, true, mutate(REVIVE_FN, /\n    IF current_setting\('transaction_isolation'\) <> 'read committed' THEN\n      RAISE EXCEPTION USING [^\n]*\n    END IF;/, '', 'revive guard without the isolation refusal'))

// control = the pre-fix read: the same predicate with no row lock (each control strips the one FOR SHARE of the function under test)
const NO_LOCK = /\n      FROM public\.guard_movement_reports m WHERE m\.id = OLD\.materialized_movement_id FOR SHARE;/
const PLAIN = '\n      FROM public.guard_movement_reports m WHERE m.id = OLD.materialized_movement_id;'
const NO_LOCK_DEL = payloadOf(mutate(DEL_FN, NO_LOCK, PLAIN, 'delete guard without FOR SHARE'), LINK_FN)
const NO_LOCK_LINK = payloadOf(DEL_FN, mutate(LINK_FN, NO_LOCK, PLAIN, 'link guard without FOR SHARE'))

const M = 'c1c1c1c1-0000-4000-8000-000000000001'
const R = 'f1f1f1f1-0000-4000-8000-000000000001'
const U = 'a1a1a1a1-0000-4000-8000-000000000001'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=rl_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.licence_can_override() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE TABLE public.guard_movement_reports (id uuid PRIMARY KEY, applied_to_status boolean NOT NULL DEFAULT true, review_status text NOT NULL DEFAULT 'acknowledged', applied_seq bigint);
CREATE TABLE public.guard_request_materialized_movements (movement_id uuid PRIMARY KEY REFERENCES public.guard_movement_reports(id) ON DELETE CASCADE, request_id uuid NOT NULL, applied_seq bigint);
GRANT SELECT (movement_id, applied_seq) ON public.guard_request_materialized_movements TO authenticated;
CREATE TABLE public.guard_requests (
  id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'approved',
  materialized_movement_id uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL);
GRANT SELECT, UPDATE ON public.guard_movement_reports TO authenticated;
GRANT SELECT, UPDATE, DELETE ON public.guard_requests TO authenticated;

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
CREATE FUNCTION fx.req_rows() RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_requests WHERE id = '${R}' $f$;
CREATE FUNCTION fx.link() RETURNS uuid LANGUAGE sql AS $f$ SELECT materialized_movement_id FROM public.guard_requests WHERE id = '${R}' $f$;
CREATE FUNCTION fx.mv_status() RETURNS text LANGUAGE sql AS $f$ SELECT review_status FROM public.guard_movement_reports WHERE id = '${M}' $f$;
`

// the world every arm starts from: an approved request linked to a movement an editor cancelled earlier (applied, review_status 'cancelled')
const world = `
INSERT INTO public.guard_movement_reports (id, applied_to_status, review_status, applied_seq) VALUES ('${M}', true, 'cancelled', 1);
INSERT INTO public.guard_requests (id, status, materialized_movement_id) VALUES ('${R}', 'approved', '${M}');
INSERT INTO public.guard_request_materialized_movements (movement_id, request_id, applied_seq) VALUES ('${M}', '${R}', 1);`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`
const got = (...steps) => steps.map((s) => `coalesce(${out(s)}, 'null') || ' ' || coalesce(${detail(s)}, 'null')`).join(` || ' | ' || `)

const asEditor = (label) => `SELECT fx.exec('${label}', 'SET ROLE authenticated'); SELECT fx.exec('${label}', $q$SET request.jwt.claims = '{"sub":"${U}","role":"authenticated"}'$q$);`
const REVIVE = `UPDATE public.guard_movement_reports SET review_status = 'acknowledged' WHERE id = '${M}'`
const DELETE_R = `DELETE FROM public.guard_requests WHERE id = '${R}'`
const CLEAR_LINK = `UPDATE public.guard_requests SET materialized_movement_id = NULL WHERE id = '${R}'`

// holder = the revive, uncommitted; arm = the write under test (blocks on the movement; judged after the holder commits)
const scheduleBlocked = (step, sql) => `
SELECT fx.conn('holder'); SELECT fx.conn('arm');
${asEditor('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$${REVIVE}$q$);
SELECT fx.send('arm', '${step}', $q$${sql}$q$);
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', '${step}');`
// control: the pre-fix read does not wait: the write commits while the holder is still open
const scheduleStale = (step, sql) => `
SELECT fx.conn('holder'); SELECT fx.conn('arm');
${asEditor('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$${REVIVE}$q$);
SELECT fx.send('arm', '${step}', $q$${sql}$q$);
SELECT fx.finish('arm', '${step}');
SELECT fx.exec('holder', 'COMMIT');`

// d: holder = the editor's request delete (uncommitted); arm = the editor's revive of the movement, queued behind it
const scheduleD = `
SELECT fx.conn('holder'); SELECT fx.conn('arm');
${asEditor('holder')}
${asEditor('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$${DELETE_R}$q$);
SELECT fx.send('arm', 'd_revive', $q$${REVIVE}$q$);
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'd_revive');`
// g (R3-B2): the editor's REPEATABLE READ transaction takes its snapshot (the request is approved in it), another session deletes the request and commits, then the editor revives the movement
const scheduleG = `
SELECT fx.conn('holder'); SELECT fx.conn('arm');
${asEditor('holder')}
${asEditor('arm')}
SELECT fx.exec('arm', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT fx.send('arm', 'g_snap', $q$SELECT count(*) FROM public.guard_requests$q$);
SELECT fx.finish('arm', 'g_snap');
SELECT fx.exec('holder', $q$${DELETE_R}$q$);
SELECT fx.send('arm', 'g_revive', $q$${REVIVE}$q$);
SELECT fx.finish('arm', 'g_revive');
SELECT fx.exec('arm', 'COMMIT');`
// e: the delete commits first, then the revive
const scheduleE = `
SELECT fx.conn('arm');
${asEditor('arm')}
SELECT fx.send('arm', 'e_del', $q$${DELETE_R}$q$);
SELECT fx.finish('arm', 'e_del');
SELECT fx.send('arm', 'e_revive', $q$${REVIVE}$q$);
SELECT fx.finish('arm', 'e_revive');`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'SMOKE: the payload loads: the three trigger functions and triggers exist',
      setup: world,
      check: assert(`(SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('guard_requests_named_delete_guard', 'guard_requests_live_link_guard', 'guard_movement_reports_revive_guard')) = 3`, 'smoke: the three triggers must exist'),
      expect: 'pass' },

    // ---- a: the delete -------------------------------------------------------------------------------------------------------------
    { name: 'a. HOLDER = cancelled -> acknowledged (uncommitted): the editor\'s delete blocks, then is refused 42501; the request stays',
      setup: world,
      check: `${scheduleBlocked('a_del', DELETE_R)}
${assert(`${out('a_del')} = '42501' AND fx.req_rows() = 1 AND fx.link() = '${M}' AND fx.mv_status() = 'acknowledged'`, 'race a: the delete must wait for the movement update and then be refused on the committed state')}`,
      expect: 'pass' },
    { name: 'a. CONTROL (the pre-fix plain read): the delete commits on the stale cancelled state and the movement ends live with no request',
      payload: NO_LOCK_DEL, setup: world,
      check: `${scheduleStale('a_del', DELETE_R)}
${verdict(`${out('a_del')} = 'ok' AND fx.req_rows() = 0 AND fx.mv_status() = 'acknowledged'`, 'race a: the request was deleted while its movement ended up live', got('a_del'))}`,
      expectError: 'race a: the request was deleted while its movement ended up live' },

    // ---- b: the link clear ---------------------------------------------------------------------------------------------------------
    { name: 'b. HOLDER = cancelled -> acknowledged (uncommitted): the editor\'s link clear blocks, then is refused 42501; the link stays',
      setup: world,
      check: `${scheduleBlocked('b_clear', CLEAR_LINK)}
${assert(`${out('b_clear')} = '42501' AND fx.link() = '${M}' AND fx.mv_status() = 'acknowledged'`, 'race b: the link clear must wait for the movement update and then be refused on the committed state')}`,
      expect: 'pass' },
    { name: 'b. CONTROL (the plain read): the link clear commits on the stale cancelled state and the live movement loses its request link',
      payload: NO_LOCK_LINK, setup: world,
      check: `${scheduleStale('b_clear', CLEAR_LINK)}
${verdict(`${out('b_clear')} = 'ok' AND fx.link() IS NULL AND fx.mv_status() = 'acknowledged'`, 'race b: the link was cleared while its movement ended up live', got('b_clear'))}`,
      expectError: 'race b: the link was cleared while its movement ended up live' },

    // ---- c: allow (nothing pending, the movement stays cancelled) --------------------------------------------------------------------
    { name: 'c. ALLOW: a cancelled movement with no pending change: the editor\'s delete goes through',
      setup: world,
      check: `
SELECT fx.conn('arm');
${asEditor('arm')}
SELECT fx.send('arm', 'c_del', $q$${DELETE_R}$q$);
SELECT fx.finish('arm', 'c_del');
${assert(`${out('c_del')} = 'ok' AND fx.req_rows() = 0 AND fx.mv_status() = 'cancelled'`, 'race c: a delete whose movement is visibly dead must go through')}`,
      expect: 'pass' },

    // ---- d: R2-B1, the revive queued behind the delete ------------------------------------------------------------------------------
    { name: 'd. HOLDER = the request delete (uncommitted): the movement revive queues behind it, then is refused 42501; the movement stays cancelled',
      setup: world,
      check: `${scheduleD}
${assert(`${out('d_revive')} = '42501' AND fx.req_rows() = 0 AND fx.mv_status() = 'cancelled'`, 'race d: the revive must wait for the delete and then be refused')}`,
      expect: 'pass' },
    { name: 'd. CONTROL (no revive trigger): the revive lands after the delete: a live swap with no request',
      payload: NO_REVIVE, setup: world,
      check: `${scheduleD}
${verdict(`${out('d_revive')} = 'ok' AND fx.req_rows() = 0 AND fx.mv_status() = 'acknowledged'`, 'race d: the movement was revived after its request was deleted', got('d_revive'))}`,
      expectError: 'race d: the movement was revived after its request was deleted' },

    // ---- e: serial order delete, then revive ------------------------------------------------------------------------------------------
    { name: 'e. SERIAL: the delete commits, then the revive is refused 42501',
      setup: world,
      check: `${scheduleE}
${assert(`${out('e_del')} = 'ok' AND ${out('e_revive')} = '42501' AND fx.mv_status() = 'cancelled'`, 'race e: a revive after the delete must be refused')}`,
      expect: 'pass' },
    { name: 'e. CONTROL (no revive trigger): the revive after the delete lands',
      payload: NO_REVIVE, setup: world,
      check: `${scheduleE}
${verdict(`${out('e_del')} = 'ok' AND ${out('e_revive')} = 'ok' AND fx.mv_status() = 'acknowledged'`, 'race e: the movement was revived after its request was deleted', got('e_del', 'e_revive'))}`,
      expectError: 'race e: the movement was revived after its request was deleted' },

    // ---- g: R3-B2, the revive in a REPEATABLE READ transaction whose snapshot still shows the approved request ---------------------------
    { name: 'g. REPEATABLE READ: the request is deleted and committed after the snapshot: the revive is refused P0001 (movement_revive_isolation); the movement stays cancelled',
      setup: world,
      check: `${scheduleG}
${assert(`${out('g_revive')} = 'P0001' AND ${detail('g_revive')} LIKE 'movement_revive_isolation:%' AND fx.req_rows() = 0 AND fx.mv_status() = 'cancelled'`, 'race g: a revive in a REPEATABLE READ transaction must be refused')}`,
      expect: 'pass' },
    { name: 'g. CONTROL (no isolation refusal, the pre-R3-B2 guard): the stale snapshot still sees the approved request and the revive lands: a live swap with no request',
      payload: NO_ISO, setup: world,
      check: `${scheduleG}
${verdict(`${out('g_revive')} = 'ok' AND fx.req_rows() = 0 AND fx.mv_status() = 'acknowledged'`, 'race g: the movement was revived from a stale snapshot after its request was deleted', got('g_revive'))}`,
      expectError: 'race g: the movement was revived from a stale snapshot after its request was deleted' },

    // ---- f: allow, the request still holds the movement ----------------------------------------------------------------------------------
    { name: 'f. ALLOW: the approved request still links the movement: the revive goes through',
      setup: world,
      check: `
SELECT fx.conn('arm');
${asEditor('arm')}
SELECT fx.send('arm', 'f_revive', $q$${REVIVE}$q$);
SELECT fx.finish('arm', 'f_revive');
${assert(`${out('f_revive')} = 'ok' AND fx.req_rows() = 1 AND fx.mv_status() = 'acknowledged'`, 'race f: a revive of a movement its approved request still links must go through')}`,
      expect: 'pass' },
  ],
}
