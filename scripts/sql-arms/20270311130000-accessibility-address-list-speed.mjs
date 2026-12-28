// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the address list speed-up (migration 20270311130000): _aac_shared_count compares the city last, _aac_actor_employee finds accounts through the
// indexes. The fixture world holds the OLD bodies; the helpers, both indexes and the grant lines are read from the REAL migrations, and the payload is the
// REAL new file. No timing is asserted: a poisoned city lookup and the sequential-scan counter stand for the cost.
import fs from 'node:fs'

const read = (name) => fs.readFileSync(`supabase/migrations/${name}.sql`, 'utf8')
const BASE = read('20270120120200_accessibility_address_check')
const OPTIONS = read('20261006160000_option_lists')
const LINKED = read('20260427050000_employees_linked_user_ids')
const FK_INDEXES = read('20260509120000_perf_sweep_fk_indexes')
const MIG = read('20270311130000_accessibility_address_list_speed')

const take = (src, re) => {
  const found = src.match(re)?.[0]
  if (!found) throw new Error(`not found in a real migration: ${re}`)
  return found
}
const fn = (src, name, tag) => take(src, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS ${tag.replaceAll('$', '\\$')}[\\s\\S]*?${tag.replaceAll('$', '\\$')};`))
const acl = (sig) => ['REVOKE ALL', 'GRANT EXECUTE'].map((verb) => {
  const found = BASE.split('\n').find((line) => line.startsWith(`${verb} ON FUNCTION public.${sig} `) && line.endsWith(';'))
  if (!found) throw new Error(`not found in a real migration: ${verb} ${sig}`)
  return found
}).join('\n')

const fixture = `
CREATE TABLE public.employees (
  id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[], status text NOT NULL DEFAULT 'active', street text, barangay text, city text);
CREATE TABLE public.option_list_values (id uuid PRIMARY KEY, list_key text NOT NULL, label text NOT NULL);
CREATE TABLE public.option_list_aliases (list_key text NOT NULL, alias_norm text NOT NULL, option_id uuid NOT NULL);
CREATE TABLE public.notification_registry (source text NOT NULL, key text NOT NULL, description text);
${take(LINKED, /CREATE INDEX IF NOT EXISTS employees_linked_user_ids_gin_idx[\s\S]*?;/)}
${take(FK_INDEXES, /CREATE INDEX IF NOT EXISTS idx_employees_user_id .*;/)}
${fn(OPTIONS, '_option_clean_text', '$$')}
${fn(BASE, '_aac_clean', '$fn$')}
${fn(BASE, '_aac_city_key', '$fn$')}
${fn(BASE, '_aac_actor_employee', '$fn$')}
${fn(BASE, '_aac_shared_count', '$fn$')}
${acl('_aac_actor_employee(uuid)')}
${acl('_aac_shared_count(uuid, text, text, text)')}
`

const assert = (cond, msg) => `DO $a$ BEGIN IF NOT COALESCE((${cond}), false) THEN RAISE EXCEPTION '${msg}'; END IF; END $a$;`
const emp = (key) => `md5('e${key}')::uuid`
const login = (key) => `md5('u${key}')::uuid`

// one matching neighbour, then one row that differs in street and one in barangay: neither of those two may cost a city lookup
const poisoned = `
INSERT INTO public.employees (id, street, barangay, city) VALUES
  (${emp('near')}, '1 Sample Street', 'Barangay Uno', 'Sample City'),
  (${emp('street')}, '2 Other Street', 'Barangay Uno', 'Poison City'),
  (${emp('barangay')}, '1 Sample Street', 'Barangay Dos', 'Poison City');
CREATE OR REPLACE FUNCTION public._aac_city_key(p text) RETURNS text LANGUAGE plpgsql STABLE SET search_path = '' AS $p$
BEGIN
  IF p = 'Poison City' THEN RAISE EXCEPTION 'the city was looked up for a row whose street or barangay differs'; END IF;
  RETURN 't:' || lower(public._aac_clean(p));
END $p$;`
const poisonedCheck = assert(
  `public._aac_shared_count(${emp('me')}, '1 Sample Street', 'Barangay Uno', 'Sample City') = 1`,
  'exactly the one matching neighbour must be counted')

const crowd = `
INSERT INTO public.employees (id, user_id, linked_user_ids)
  SELECT md5('e' || i)::uuid, md5('u' || i)::uuid, ARRAY[md5('a' || i)::uuid] FROM generate_series(1, 5000) i;
ANALYZE public.employees;`
// one transaction (the DO block), so pg_stat_xact_user_tables counts exactly the two calls
const noSeqScan = `DO $s$
DECLARE v_before bigint; v_after bigint; v_primary uuid; v_alias uuid;
BEGIN
  SELECT seq_scan INTO v_before FROM pg_stat_xact_user_tables WHERE relname = 'employees';
  v_primary := public._aac_actor_employee(md5('u42')::uuid);
  v_alias := public._aac_actor_employee(md5('a43')::uuid);
  SELECT seq_scan INTO v_after FROM pg_stat_xact_user_tables WHERE relname = 'employees';
  IF v_primary IS DISTINCT FROM ${emp(42)} OR v_alias IS DISTINCT FROM ${emp(43)} THEN RAISE EXCEPTION 'the lookup returned the wrong employee'; END IF;
  IF v_after IS DISTINCT FROM v_before THEN RAISE EXCEPTION 'the account lookup scanned the whole employees table'; END IF;
END $s$;`

// Same answers: the OLD bodies answer every case before the migration runs, the new ones must repeat them AND match the written expectation.
const row = (key, { user, linked = `'{}'`, status = 'active', street, barangay, city } = {}) =>
  `(${emp(key)}, ${user ? login(user) : 'NULL'}, ${linked}, '${status}', ${[street, barangay, city].map((v) => (v == null ? 'NULL' : `'${v}'`)).join(', ')})`
const logins = (...keys) => `ARRAY[${keys.map(login).join(', ')}]`
const home = { street: '1 Sample Street', barangay: 'Barangay Uno', city: 'Sample City' }
const world = `
INSERT INTO public.option_list_values VALUES (md5('city')::uuid, 'city', 'Sample City');
INSERT INTO public.option_list_aliases VALUES ('city', 'old sample town', md5('city')::uuid);
INSERT INTO public.employees (id, user_id, linked_user_ids, status, street, barangay, city) VALUES
  ${[
    row('me', home),
    row('spacing', { street: '  1   SAMPLE street ', barangay: 'barangay  uno', city: 'sample city' }),
    row('alias', { ...home, city: 'Old Sample Town' }),
    ...['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'].map((status) => row(status, { ...home, status })),
    row('nobarangay', { ...home, barangay: null }),
    row('nocity', { ...home, city: null }),
    row('nostreet', { ...home, street: null }),
    row('primary', { user: 'primary' }),
    row('lone', { linked: logins('lone', 'lone-second') }),
    row('two-a', { linked: logins('two') }),
    row('two-b', { linked: logins('two') }),
    row('own', { user: 'both' }),
    row('elsewhere', { linked: logins('both') }),
    row('nulllinked', { user: 'nulllinked', linked: 'NULL' }),
  ].join(',\n  ')};`
const q = (v) => (v == null ? 'NULL' : `'${v}'`)
const shared = (name, who, street, barangay, city, want) =>
  [name, `public._aac_shared_count(${emp(who)}, ${q(street)}, ${q(barangay)}, ${q(city)})::text`, q(want)]
const actor = (name, key, want) => [name, `public._aac_actor_employee(${key ? login(key) : 'NULL'})::text`, want ? `${emp(want)}::text` : 'NULL']
const cases = [
  shared('case and spacing differences and the city alias count, excluded statuses and self do not', 'me', home.street, home.barangay, home.city, 2),
  shared('the typed side is cleaned too', 'spacing', ' 1  sample STREET', 'BARANGAY UNO', 'old sample town', 2),
  shared('someone else asking counts the row that was self', 'nostreet', home.street, home.barangay, home.city, 3),
  shared('blank street counts nothing', 'me', '   ', home.barangay, home.city, 0),
  shared('NULL street counts nothing', 'me', null, home.barangay, home.city, 0),
  shared('NULL barangay matches NULL barangay only', 'me', home.street, null, home.city, 1),
  shared('NULL city matches NULL city only', 'me', home.street, home.barangay, null, 1),
  actor('primary login', 'primary', 'primary'),
  actor('lone alias', 'lone', 'lone'),
  actor('second login of the same alias row', 'lone-second', 'lone'),
  actor('two alias rows mean nobody', 'two', null),
  actor('primary beats an alias elsewhere', 'both', 'own'),
  actor('NULL linked_user_ids', 'nulllinked', 'nulllinked'),
  actor('unknown login', 'stranger', null),
  actor('NULL login', null, null),
]
const answers = `SELECT * FROM (VALUES ${cases.map(([name, got]) => `('${name}', ${got})`).join(',\n  ')}) t(name, got)`
const sameAnswers = `DO $c$
DECLARE v_bad text;
BEGIN
  SELECT string_agg(w.name || ' (old ' || COALESCE(o.got, 'null') || ', new ' || COALESCE(n.got, 'null') || ')', '; ') INTO v_bad
    FROM (VALUES ${cases.map(([name, , want]) => `('${name}', ${want}::text)`).join(',\n      ')}) w(name, want)
    LEFT JOIN old_answers o USING (name)
    LEFT JOIN (${answers}) n USING (name)
   WHERE o.got IS DISTINCT FROM w.want OR n.got IS DISTINCT FROM w.want;
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'answers differ: %', v_bad; END IF;
END $c$;`

const grants = ['public._aac_actor_employee(uuid)', 'public._aac_shared_count(uuid, text, text, text)'].map((sig) => assert(
  `NOT has_function_privilege('anon', '${sig}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${sig}', 'EXECUTE') AND has_function_privilege('service_role', '${sig}', 'EXECUTE')`,
  `only service_role may execute ${sig}`)).join('\n')

const OLD = 'SELECT 1;' // the control arms leave the old bodies in place

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'the city is looked up only for rows whose street and barangay already match (the list timed out on it)',
      setup: poisoned, check: poisonedCheck, expect: 'pass' },
    { name: 'control: the old body looks the city up for every active employee', setup: poisoned, payload: OLD, check: poisonedCheck,
      expectError: 'the city was looked up for a row whose street or barangay differs' },
    { name: 'the account lookup does not scan the employees table (once per checker per waiting guard)', setup: crowd, check: noSeqScan, expect: 'pass' },
    { name: 'control: the old body scans the whole table', setup: crowd, payload: OLD, check: noSeqScan,
      expectError: 'the account lookup scanned the whole employees table' },
    { name: 'same shared-address counts and same employee per login as before (a wrong count or checker on the list)',
      setup: `${world}\nCREATE TABLE old_answers AS ${answers};`, check: sameAnswers, expect: 'pass' },
    { name: 'session roles still cannot execute either function and the service role can', check: grants, expect: 'pass' },
  ],
}
