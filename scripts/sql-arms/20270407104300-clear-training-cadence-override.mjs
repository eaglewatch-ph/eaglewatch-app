// scripts/sql-arms/20270407104300-clear-training-cadence-override.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// public.clear_training_cadence_override (supabase/migrations/20270407104300_clear_training_cadence_override.sql), the one database step behind clearing a
// refresher setting: it deletes only while the rules the confirm box was computed from are still the stored ones. Arms: its allow and deny rules, each change it
// must see, and the two-session proof that a rule being saved is waited for and then seen. The CONTROL arm cuts the lock out and shows the bug come back.
//
// THE WORLD is a mini-schema. The overrides table, its unique index and its grants, and the app_settings table, are cut verbatim out of their migrations; the
// other tables carry only the columns the function reads. service_role bypasses RLS, as on Supabase, and holds only table grants.
import fs from 'node:fs'
import { id, assert, slice } from './lib/kit.mjs'

const M = (name) => `supabase/migrations/${name}.sql`
const MIGRATION = fs.readFileSync(M('20270407104300_clear_training_cadence_override'), 'utf8')
const TABLE = M('20260624160001_training_cadence_overrides')
const SETTINGS = M('002_master_lists')

const CL1 = id(1), CL2 = id(2), SITE = id(11), CUR = id(21), OTHER = id(22), M1 = id(31), M2 = id(32), MX = id(33)
const WINDOW = 'training.refresher_due_soon_days'
// The site's own setting, the client's track and module settings, and one of another track.
const O_SITE = id(41), O_CLIENT = id(42), O_MOD = id(43), O_OTHER = id(44), O_NEW = id(45)

const never = (ov, cur, site, client) =>
  `INSERT INTO public.training_cadence_overrides (id, curriculum_id, detachment_id, client_id, mode) VALUES ('${ov}', '${cur}', ${site}, ${client}, 'never');`

// what the app sends: the rules as read, here in reverse id order (the comparison must not depend on it)
const rules = (client) => `jsonb_build_object('client_id', '${client}',
  'due_soon_value', (SELECT value FROM public.app_settings WHERE key = '${WINDOW}'),
  'modules', (SELECT jsonb_agg(jsonb_build_object('id', id, 'value', refresher_interval_value, 'unit', refresher_interval_unit) ORDER BY id DESC)
                FROM public.training_modules WHERE curriculum_id = '${CUR}'),
  'overrides', (SELECT jsonb_agg(jsonb_build_object('id', id, 'module_id', module_id, 'detachment_id', detachment_id, 'client_id', client_id,
                  'mode', mode, 'value', refresher_interval_value, 'unit', refresher_interval_unit) ORDER BY id DESC)
                FROM public.training_cadence_overrides WHERE curriculum_id = '${CUR}'))`

const fixture = `
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.seen (name text PRIMARY KEY, j jsonb);
CREATE TABLE public.profiles (id uuid PRIMARY KEY);
CREATE TABLE public.clients (id uuid PRIMARY KEY);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, client_id uuid REFERENCES public.clients(id));
CREATE TABLE public.training_curricula (id uuid PRIMARY KEY);
CREATE TABLE public.training_modules (id uuid PRIMARY KEY, curriculum_id uuid NOT NULL REFERENCES public.training_curricula(id) ON DELETE CASCADE,
  refresher_interval_value integer, refresher_interval_unit text);
${slice(TABLE, 'create table if not exists public.training_cadence_overrides', 'nulls not distinct;')}
ALTER TABLE public.training_cadence_overrides ENABLE ROW LEVEL SECURITY;
${slice(SETTINGS, 'CREATE TABLE IF NOT EXISTS public.app_settings (', ');')}
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
${slice(TABLE, 'grant select, insert, update, delete on public.training_cadence_overrides to authenticated;', 'grant all on public.training_cadence_overrides to service_role;')}
ALTER ROLE service_role BYPASSRLS;
GRANT ALL ON public.detachments, public.training_modules, public.app_settings TO service_role;
GRANT SELECT, INSERT ON public.race_results TO service_role;
GRANT SELECT ON public.seen TO service_role;
`

const world = `
INSERT INTO public.clients VALUES ('${CL1}'), ('${CL2}');
INSERT INTO public.detachments VALUES ('${SITE}', '${CL1}');
INSERT INTO public.training_curricula VALUES ('${CUR}'), ('${OTHER}');
INSERT INTO public.training_modules VALUES ('${M1}', '${CUR}', NULL, NULL), ('${M2}', '${CUR}', 6, 'months'), ('${MX}', '${OTHER}', 12, 'months');
${never(O_SITE, CUR, `'${SITE}'`, 'NULL')}
${never(O_CLIENT, CUR, 'NULL', `'${CL1}'`)}
INSERT INTO public.training_cadence_overrides (id, curriculum_id, module_id, client_id, mode, refresher_interval_value, refresher_interval_unit)
  VALUES ('${O_MOD}', '${CUR}', '${M1}', '${CL1}', 'interval', 3, 'months');
${never(O_OTHER, OTHER, `'${SITE}'`, 'NULL')}
INSERT INTO public.app_settings (key, value) VALUES ('${WINDOW}', '14');
INSERT INTO public.seen VALUES ('rules', ${rules(CL1)});
`

const SENT = `(SELECT j FROM public.seen WHERE name = 'rules')`
const call = (ov = O_SITE, sent = SENT) => `public.clear_training_cadence_override('${ov}', '${CUR}', ${sent})`
const rows = `(SELECT count(*) FROM public.training_cadence_overrides)`
const there = (ov) => `EXISTS (SELECT 1 FROM public.training_cadence_overrides WHERE id = '${ov}')`

// one call as the app makes it (service_role), then what it answered
const answers = (expr, want, what) => `SET ROLE service_role;
  DO $a$ DECLARE v text; BEGIN v := ${expr}; IF v IS DISTINCT FROM '${want}' THEN RAISE EXCEPTION '${what}: expected ${want}, got %', v; END IF; END $a$;
  RESET ROLE;`
const refused = (what, left = 4) => `${answers(call(), 'changed', what)}
  ${assert(`${rows} = ${left}`, `${what}: a row was deleted`)}`

// record the answer (or the error) as session `s`
const record = (s, expr) => `DO $e$ BEGIN
  BEGIN INSERT INTO public.race_results SELECT '${s}', (${expr})::text;
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${s}', SQLSTATE || ' ' || SQLERRM); END;
END $e$;`
// s1 holds its open transaction until s2 is seen BLOCKED on it, or has finished
const wait = `DO $w$ /* s1_waiting */ DECLARE i int; BEGIN
  FOR i IN 1..150 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN INSERT INTO public.race_results VALUES ('wait', 'done'); RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)) AND a.wait_event_type = 'Lock') THEN INSERT INTO public.race_results VALUES ('wait', 'blocked'); RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 neither blocked on s1 nor finished';
END $w$;`
const gate = `DO $g$ DECLARE i int; BEGIN FOR i IN 1..100 LOOP
  PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.state = 'active' AND a.query LIKE '%s1_waiting%') THEN RETURN; END IF; PERFORM pg_sleep(0.1);
  END LOOP; RAISE EXCEPTION 'race setup: s1 never reached its wait'; END $g$;`

// another admin is saving the client's rule while the clear arrives
const saveClientRule = `UPDATE public.training_cadence_overrides SET mode = 'interval', refresher_interval_value = 1, refresher_interval_unit = 'months' WHERE id = '${O_CLIENT}';`
const ruleRace = {
  s1: `BEGIN;\n${saveClientRule}\n${wait}\nCOMMIT;`,
  s2: `${gate}\nSET ROLE service_role;\n${record('s2', call())}`,
}
// no window saved: the box was computed from no row
const noWindow = `DELETE FROM public.app_settings WHERE key = '${WINDOW}';`
const sentNoWindow = `${noWindow}
UPDATE public.seen SET j = jsonb_set(j, '{due_soon_value}', 'null') WHERE name = 'rules';`
// another admin is saving the window for the first time while the clear arrives: there is no row to lock yet
const firstWindowRace = {
  s1: `BEGIN;\nINSERT INTO public.app_settings (key, value) VALUES ('${WINDOW}', '30');\n${wait}\nCOMMIT;`,
  s2: ruleRace.s2,
}
// another admin is changing the saved window while the clear arrives: the row is there to lock
const windowChangeRace = {
  s1: `BEGIN;\nUPDATE public.app_settings SET value = '30' WHERE key = '${WINDOW}';\n${wait}\nCOMMIT;`,
  s2: ruleRace.s2,
}
const result = (s) => `(SELECT outcome FROM public.race_results WHERE session = '${s}')`

const LOCK = 'LOCK TABLE public.training_cadence_overrides IN SHARE ROW EXCLUSIVE MODE;'
if (!MIGRATION.includes(LOCK)) throw new Error('control: the override table lock was not found in the migration')
const NO_LOCK = MIGRATION.replace(LOCK, '')
const WINDOW_LOCK = `WHERE s.key = '${WINDOW}' FOR SHARE;`
if (MIGRATION.split(WINDOW_LOCK).length !== 2) throw new Error('control: the window row lock was not found once in the migration')
const NO_WINDOW_LOCK = MIGRATION.replace(WINDOW_LOCK, `WHERE s.key = '${WINDOW}';`)

export default {
  fixture,
  template: world,
  payload: MIGRATION,
  arms: [
    // ── allow and deny ────────────────────────────────────────────────────
    {
      name: 'ALLOW: service_role clears a site setting whose rules are unchanged; only that row goes; a second call answers changed',
      check: `${answers(call(), 'cleared', 'site')}
        ${assert(`NOT ${there(O_SITE)} AND ${rows} = 3`, 'site: not exactly the one row')}
        ${answers(call(), 'changed', 'second call')}`,
      expect: 'pass',
    },
    {
      name: 'ALLOW: service_role clears a client setting whose rules are unchanged',
      check: `${answers(call(O_CLIENT), 'cleared', 'client')}
        ${assert(`NOT ${there(O_CLIENT)} AND ${rows} = 3`, 'client: not exactly the one row')}`,
      expect: 'pass',
    },
    {
      name: 'DENY: authenticated cannot execute the function',
      check: `SET ROLE authenticated; SELECT ${call(O_SITE, 'NULL')};`,
      expectError: 'permission denied for function clear_training_cadence_override',
    },
    {
      name: 'DENY: anon cannot execute the function',
      check: `SET ROLE anon; SELECT ${call(O_SITE, 'NULL')};`,
      expectError: 'permission denied for function clear_training_cadence_override',
    },

    // ── a change since the box was computed ───────────────────────────────
    { name: 'CHANGED: the client rule', setup: saveClientRule, check: refused('client rule'), expect: 'pass' },
    {
      name: 'CHANGED: a module default',
      setup: `UPDATE public.training_modules SET refresher_interval_value = 1, refresher_interval_unit = 'months' WHERE id = '${M1}';`,
      check: refused('module default'),
      expect: 'pass',
    },
    {
      name: 'CHANGED: an override was added',
      setup: `INSERT INTO public.training_cadence_overrides (id, curriculum_id, module_id, detachment_id, mode) VALUES ('${O_NEW}', '${CUR}', '${M2}', '${SITE}', 'never');`,
      check: refused('added', 5),
      expect: 'pass',
    },
    { name: 'CHANGED: the site moved to another client', setup: `UPDATE public.detachments SET client_id = '${CL2}' WHERE id = '${SITE}';`, check: refused('moved'), expect: 'pass' },
    { name: 'CHANGED: the due-soon window', setup: `UPDATE public.app_settings SET value = '30' WHERE key = '${WINDOW}';`, check: refused('window'), expect: 'pass' },
    {
      name: 'ALLOW: no due-soon window saved, then or now, clears',
      setup: sentNoWindow,
      check: `${answers(call(), 'cleared', 'no window')}
        ${assert(`NOT ${there(O_SITE)} AND ${rows} = 3`, 'no window: not exactly the one row')}`,
      expect: 'pass',
    },
    { name: 'CHANGED: the row is already gone', setup: `DELETE FROM public.training_cadence_overrides WHERE id = '${O_SITE}';`, check: refused('gone', 3), expect: 'pass' },
    {
      name: 'CHANGED: rules that are missing or not lists never clear',
      check: `${answers(call(O_SITE, 'NULL'), 'changed', 'null rules')}
        ${answers(call(O_SITE, `${SENT} - 'modules'`), 'changed', 'no modules')}
        ${answers(call(O_SITE, `jsonb_set(${SENT}, '{overrides}', '{}')`), 'changed', 'overrides not a list')}
        ${noWindow}
        ${answers(call(O_SITE, `${SENT} - 'due_soon_value'`), 'changed', 'no window key, no window row')}
        ${assert(`${rows} = 4`, 'malformed: a row was deleted')}`,
      expect: 'pass',
    },

    // ── two sessions ──────────────────────────────────────────────────────
    {
      name: 'RACE a client rule being saved: the clear waits for it, then answers changed and the setting stays',
      race: ruleRace,
      check: `${assert(`${result('wait')} = 'blocked'`, 'rule race: the clear did not wait')}
        ${assert(`${result('s2')} = 'changed'`, 'rule race: s2 did not answer changed')}
        ${assert(`${there(O_SITE)}`, 'rule race: the setting was deleted')}`,
      expect: 'pass',
    },
    {
      name: 'RACE the first due-soon window being saved: the clear waits for it, then answers changed and the setting stays',
      setup: sentNoWindow,
      race: firstWindowRace,
      check: `${assert(`${result('wait')} = 'blocked'`, 'window race: the clear did not wait')}
        ${assert(`${result('s2')} = 'changed'`, 'window race: s2 did not answer changed')}
        ${assert(`${there(O_SITE)}`, 'window race: the setting was deleted')}`,
      expect: 'pass',
    },
    {
      name: 'RACE the saved due-soon window being changed: the clear waits for it, then answers changed and the setting stays',
      race: windowChangeRace,
      check: `${assert(`${result('wait')} = 'blocked'`, 'window change race: the clear did not wait')}
        ${assert(`${result('s2')} = 'changed'`, 'window change race: s2 did not answer changed')}
        ${assert(`${there(O_SITE)}`, 'window change race: the setting was deleted')}`,
      expect: 'pass',
    },
    {
      name: 'RACE CONTROL (the window row lock cut out): the clear does not wait and deletes against the window being changed (the bug)',
      payload: NO_WINDOW_LOCK,
      race: windowChangeRace,
      check: `${assert(`${result('wait')} = 'done'`, 'window control: the clear waited')}
        ${assert(`${result('s2')} = 'cleared'`, 'window control: s2 did not clear')}`,
      expect: 'pass',
    },
    {
      name: 'RACE CONTROL (the override table lock cut out): the clear does not wait and deletes against the rule being saved (the bug)',
      payload: NO_LOCK,
      race: ruleRace,
      check: `${assert(`${result('wait')} = 'done'`, 'control: the clear waited')}
        ${assert(`${result('s2')} = 'cleared'`, 'control: s2 did not clear')}`,
      expect: 'pass',
    },
  ],
}
