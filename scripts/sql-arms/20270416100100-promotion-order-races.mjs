// scripts/sql-arms/20270416100100-promotion-order-races.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Making promotion orders (20270416100100) and claiming their files (20270416100200): what one session cannot show, two overlapping saves. The one-session proofs (rules, results, rights) are
// supabase/tests/promotion_order_functions.test.sql and promotion_order_access.test.sql.
//
// WORLD: the order tables as 20270416100000 creates them (its sections 1-5), the real admin-tier and Materials helpers, and only the columns of profiles,
// detachments, employees and the section restrictions that the functions read. The payload is the two functions migrations. RLS is not modelled (the sessions
// are the table owner): row and advisory locks do not depend on it.
//
// HARNESS (as 20270328110100-supervisor-save-races.mjs): two or more dblink sessions; one saves inside an open transaction, the other is sent and must be
// seen blocked before the first commits. Each arm has a CONTROL that runs the same check against a body with the lock it proves taken out.
//
//   A   two saves for different sites in one year get different numbers.
//   B   two saves for one site: the second waits, is judged against the first one's order and is refused.
//   C   the same request twice at once: one set of orders; a look-up during the first try waits for it, and says busy rather than none when it cannot.
//   D   one file in the inbox, two orders: the second attach waits and is answered taken.
import fs from 'node:fs'
import { assert, slice } from './lib/kit.mjs'

const mig = (name) => `supabase/migrations/${name}`
const TABLES = mig('20270416100000_promotion_order_tables.sql')
const FNS = [mig('20270416100100_promotion_order_functions.sql'), mig('20270416100200_promotion_order_papers.sql')]
  .map((f) => fs.readFileSync(f, 'utf8')).join('\n')

// a control mutation must hit exactly once, or the control could be the real migration
function once(from, to, source = FNS) {
  if (source.split(from).length !== 2) throw new Error(`control: expected exactly one "${from}"`)
  return source.replace(from, () => to)
}
// the number is read without holding the counter row, then written
const NO_COUNTER_LOCK = once(
  `      INSERT INTO public.promotion_order_counters AS c (year, last_no) VALUES (v_year, v_count)
      ON CONFLICT (year) DO UPDATE SET last_no = c.last_no + v_count
      RETURNING c.last_no - v_count INTO v_last;
`,
  `      v_last := coalesce((SELECT last_no FROM public.promotion_order_counters WHERE year = v_year), 0);
      INSERT INTO public.promotion_order_counters (year, last_no) VALUES (v_year, v_last + v_count)
      ON CONFLICT (year) DO UPDATE SET last_no = excluded.last_no;
`)
const NO_SITE_LOCK = once(`    PERFORM pg_advisory_xact_lock(hashtextextended('promotion_order_site:' || v_site::text, 0));\n`, '    NULL;\n')
const NO_REQUEST_LOCK = once(`  PERFORM pg_advisory_xact_lock(hashtextextended('promotion_order_request:' || p_request_key::text, 0));\n`, '  NULL;\n')
// both guards of a claim taken out: the file row is not locked, and the claim no longer asks for an inbox file
const NO_FILE_CLAIM = once(
  `  PERFORM 1 FROM public.promotion_order_files f WHERE f.id = ANY (p_files) ORDER BY f.id FOR UPDATE;\n`, '  NULL;\n',
  once(`WHERE f.id = p_file AND f.state = 'inbox';`, 'WHERE f.id = p_file;'))

const uid = (n) => `79500000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ACTOR = uid(1)
const SITE_1 = uid(201)
const SITE_2 = uid(202)
const ORDER_1 = uid(301)
const ORDER_2 = uid(302)
const FILE = uid(401)

const fixture = `
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active',
  admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text, section_key text, restricted_action text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, status text NOT NULL DEFAULT 'operational');
CREATE TABLE public.employees (id uuid PRIMARY KEY, is_placeholder boolean NOT NULL DEFAULT false);
`

const template = `
CREATE EXTENSION dblink;
${slice(mig('20261012200000_admin_tier_helpers.sql'), 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[])', '$fn$;')}
${slice(mig('20270124140100_biometric_audit_in_txn.sql'), 'create or replace function public.can_edit_admin_section_for(', '$fn$;')}
${slice(TABLES, '-- ---- 1. orders', '-- ---- 6.')}
INSERT INTO public.profiles (id, roles) VALUES ('${ACTOR}', '{admin,super_admin}');
INSERT INTO public.detachments (id, name) VALUES ('${SITE_1}', 'race site one'), ('${SITE_2}', 'race site two');

CREATE SCHEMA fx;
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text);

-- one order for one site by a user who saw no order there. The dates are fixed past ones, so both saves of an arm always number in the same year.
CREATE FUNCTION fx.create_sql(p_key int, p_site uuid, p_date date DEFAULT '2025-06-02') RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.create_promotion_orders(%L, %L, %L::jsonb)::text', '${ACTOR}',
    ('79500000-0000-4000-8000-' || lpad(p_key::text, 12, '0'))::uuid,
    jsonb_build_array(jsonb_build_object(
      'order_date', p_date::text, 'header', '{"title": "Race"}'::jsonb, 'layout_version', 1,
      'sites', jsonb_build_array(jsonb_build_object('detachment_id', p_site, 'detachment_name', 'race site', 'seen_order_id', NULL,
        'lines', '[{"print_no": 1, "name_printed": "Race Line One", "amount_source": "none"}]'::jsonb)),
      'signatures', '[{"role_label": "Approved by", "name_printed": "Race Officer One"}]'::jsonb))) $f$;
CREATE FUNCTION fx.find_sql(p_key int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.find_promotion_orders(%L, %L)::text', '${ACTOR}', ('79500000-0000-4000-8000-' || lpad(p_key::text, 12, '0'))::uuid) $f$;

CREATE FUNCTION fx.attach_sql(p_order uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.attach_promotion_file(%L, %L, %L::uuid[], NULL)::text', '${ACTOR}', '${FILE}', ARRAY[p_order]) $f$;

-- readers
CREATE FUNCTION fx.reply(p_step text) RETURNS jsonb LANGUAGE sql AS $f$ SELECT detail::jsonb FROM fx.out WHERE step = p_step AND outcome = 'ok' $f$;
CREATE FUNCTION fx.said() RETURNS text LANGUAGE sql AS $f$ SELECT string_agg(step || '=' || outcome || ' ' || coalesce(detail, ''), ' | ' ORDER BY step) FROM fx.out $f$;
CREATE FUNCTION fx.numbers() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN RETURN (SELECT string_agg(right(order_number, 4), ',' ORDER BY order_number) FROM public.promotion_orders); END $f$;

-- the sessions
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM dblink_connect(p_label, format('dbname=arm user=postgres password=throwaway application_name=po_%s', p_label));
  PERFORM dblink_exec(p_label, 'SET statement_timeout = ''40s''');
END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.send(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_label; END IF; END $f$;
-- a statement run to its end inside the session's open transaction; its result is kept under the session's name
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN INSERT INTO fx.out SELECT p_label, 'ok', r FROM dblink(p_label, p_sql) AS t(r text); END $f$;
-- wait (bounded) until p_waiter's backend is blocked behind p_holder's; a statement that ends first did not race
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  FOR i IN 1..80 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'po_' || p_waiter AND h.application_name = 'po_' || p_holder) THEN RETURN; END IF;
    EXIT WHEN dblink_is_busy(p_waiter) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- wait (bounded) for p_label's sent statement and keep how it ended: 'ok' + the result, or the SQLSTATE + message
CREATE FUNCTION fx.finish(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE o text; d text;
BEGIN
  FOR i IN 1..900 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_label; END IF;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_label, o, d);
END $f$;
`

const conn = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const begin = (l) => `SELECT fx.exec('${l}', 'BEGIN');`
const commit = (l) => `SELECT fx.exec('${l}', 'COMMIT');`
const must = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}: %', fx.said(); END IF; END $t$;`

// one saves and holds its transaction open, two is sent behind it
const overlap = (second) => `
${conn('one', 'two')}
${begin('one')}
SELECT fx.call('one', fx.create_sql(11, '${SITE_1}'));
SELECT fx.send('two', ${second});
SELECT fx.wait_blocked('two', 'one');
${commit('one')}
SELECT fx.finish('two');`

const checkNumbers = `${overlap(`fx.create_sql(12, '${SITE_2}')`)}
${must(`fx.reply('one') ->> 'result' = 'saved' AND fx.reply('two') ->> 'result' = 'saved'`, 'two saves must get different numbers')}
${assert(`fx.numbers() = '0001,0002'`, 'two saves must get consecutive numbers')}`

// the second save saw no order and is dated a day before the first: the order it did not see answers first, as "changed"
const checkOneSite = `${overlap(`fx.create_sql(12, '${SITE_1}', '2025-06-01')`)}
${must(`fx.reply('one') ->> 'result' = 'saved' AND fx.reply('two') ->> 'result' = 'changed'`, 'one site: the second save must be judged against the first')}
${assert(`(SELECT count(*) = 1 FROM public.promotion_orders)`, 'one site: only the first order may exist')}`

// the late look-up gives up after the 5 s lock time-out while the first try is still open; then the same save and a look-up wait it out
const checkSameRequest = `
${conn('one', 'late', 'two', 'look')}
${begin('one')}
SELECT fx.call('one', fx.create_sql(11, '${SITE_1}'));
SELECT fx.send('late', fx.find_sql(11));
SELECT fx.finish('late');
${must(`fx.reply('late') ->> 'result' = 'busy'`, 'a look-up during a first try that does not end must answer busy')}
SELECT fx.send('two', fx.create_sql(11, '${SITE_1}'));
SELECT fx.wait_blocked('two', 'one');
SELECT fx.send('look', fx.find_sql(11));
SELECT fx.wait_blocked('look', 'one');
${commit('one')}
SELECT fx.finish('two');
SELECT fx.finish('look');
${must(`fx.reply('two') ->> 'result' = 'saved' AND (fx.reply('two') ->> 'repeat')::boolean AND fx.reply('two') -> 'orders' = fx.reply('one') -> 'orders'`, 'same request: the second must return the orders of the first')}
${must(`fx.reply('look') ->> 'result' = 'found' AND fx.reply('look') -> 'orders' = fx.reply('one') -> 'orders'`, 'same request: the look-up must wait and find them')}
${assert(`(SELECT count(*) = 1 FROM public.promotion_orders)`, 'same request: one set of orders')}`

// two waiting orders and one file in the inbox
const checkOneFile = `
INSERT INTO public.promotion_orders (id, kind, order_number, order_date, request_key, created_by)
VALUES ('${ORDER_1}', 'app', 'PO-2025-9001', '2025-06-02', '${ORDER_1}', '${ACTOR}'),
  ('${ORDER_2}', 'app', 'PO-2025-9002', '2025-06-02', '${ORDER_2}', '${ACTOR}');
INSERT INTO public.promotion_order_files (id, path, submission_id, sha256, mime, bytes, uploaded_by)
VALUES ('${FILE}', 'race/one', '${FILE}', repeat('a', 64), 'application/pdf', 1, '${ACTOR}');
${conn('one', 'two')}
${begin('one')}
SELECT fx.call('one', fx.attach_sql('${ORDER_1}'));
SELECT fx.send('two', fx.attach_sql('${ORDER_2}'));
SELECT fx.wait_blocked('two', 'one');
${commit('one')}
SELECT fx.finish('two');
${must(`fx.reply('one') ->> 'result' = 'saved' AND fx.reply('two') ->> 'result' = 'taken'`, 'one file: only one of two orders may take it')}
${assert(`(SELECT count(*) = 1 AND bool_and(order_id = '${ORDER_1}') FROM public.promotion_order_file_links)`, 'one file: linked to the first order only')}`

// an arm and its control: the same check; the control runs the mutated payload and must report
const pair = (name, control, { check, payload, expectError }) => [
  { name, check, expect: 'pass' },
  { name: control, check, payload, expectError },
]

export default {
  fixture,
  template,
  payload: FNS,
  arms: [
    ...pair('A. two saves for different sites in one year get consecutive numbers',
      'A control: a counter that is read without holding its row hands out the same number twice',
      { check: checkNumbers, payload: NO_COUNTER_LOCK, expectError: 'two saves must get different numbers' }),
    ...pair('B. two saves for one site: the second waits and is refused, having not seen the first order',
      'B control: without the site lock the second save is not refused',
      { check: checkOneSite, payload: NO_SITE_LOCK, expectError: 'one site: the second save must be judged against the first' }),
    ...pair('C. the same request twice at once makes one set of orders, and a look-up waits for the first try',
      'C control: without the request lock a look-up during the first try answers none',
      { check: checkSameRequest, payload: NO_REQUEST_LOCK, expectError: 'a look-up during a first try that does not end must answer busy' }),
    ...pair('D. one file in the inbox, two orders: the second is answered taken',
      'D control: without the file lock and the inbox condition of the claim, both orders get the file',
      { check: checkOneFile, payload: NO_FILE_CLAIM, expectError: 'one file: only one of two orders may take it' }),
  ],
}
