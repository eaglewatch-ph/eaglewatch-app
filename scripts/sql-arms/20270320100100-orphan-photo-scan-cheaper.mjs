// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270320100100_orphan_photo_scan_cheaper (issue #553). get_orphan_storage_paths is rewritten to do less work and must return exactly the rows it
// returned before. It is the pre-filter of a job that deletes files, so a photo in use that starts being listed is the bad direction. Proved on top of
// the fixture chain of 20270314100000-media-link-cleanup.mjs (imported, never edited: that file is applied, so the body in place is the live one):
//   1. EQUALITY, old body (installed as public.zz_orphan_old, its md5 asserted) against new: every value of lib/storage/media-ref.fixture.json, one at
//      a time, in a scalar and in an array column; then hand-made reference forms loaded together, with the expected list spelled out, also under a
//      small limit.
//   2. COLUMNS: each of the 46 columns of storage_reference_arms() alone keeps its object off the list.
//   3. service_role can call it, anon and authenticated cannot.
//   4. the predecessor guard refuses a foreign body; a re-apply is a no-op.
//   CONTROLS (each must go red): the strip without its regular expression fallback, no app link paths, no thumbnail test, one arm dropped.
import fs from 'node:fs'
import mediaLink from './20270314100000-media-link-cleanup.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20270320100100_orphan_photo_scan_cheaper.sql', 'utf8')
const PREV_MIG = fs.readFileSync('supabase/migrations/20270314100000_media_link_cleanup.sql', 'utf8')
const ROWS = JSON.parse(fs.readFileSync('lib/storage/media-ref.fixture.json', 'utf8'))
const PRED = mediaLink.payload   // the chain with 20270314100000 applied
const NEW = `${PRED}\n${MIG}`

const OLD_MD5 = '4ee75506fb1ff635357588546da18fb3'
const HEAD = 'CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths('
const oldStart = PREV_MIG.indexOf(HEAD)
const oldEnd = PREV_MIG.indexOf('$function$;', oldStart)
if (oldStart < 0 || oldEnd < 0) throw new Error('the old get_orphan_storage_paths text was not found')
const OLD_COPY = `${PREV_MIG.slice(oldStart, oldEnd).replace(HEAD, 'CREATE OR REPLACE FUNCTION public.zz_orphan_old(')}$function$;
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE proname = 'zz_orphan_old') = '${OLD_MD5}'`, 'equality: the old copy is not the old body')}`

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`
const tn = (name) => `${name}.thumb.jpg`
const HOST = 'https://demo.supabase.co'
const pub = (name) => `${HOST}/storage/v1/object/public/photos/${name}`
const app = (name) => `/media/photos/${name}`
const AGED = "now() - interval '30 days'"
const obj = (name, { size = 1000, created = AGED, metadata = `'{"size": ${size}}'::jsonb` } = {}) => `('photos', ${q(name)}, ${metadata}, ${created}, ${created})`
const insObjs = (rows) => `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${rows.join(', ')} ON CONFLICT (bucket_id, name) DO NOTHING;`

// the rows one body returns and the other does not, both ways round
const differ = (n) => `(SELECT coalesce(array_agg(d.side || ' ' || d.name), ARRAY[]::text[]) FROM (
  SELECT 'only old:' AS side, x.name FROM (SELECT * FROM public.zz_orphan_old(${n}) EXCEPT ALL SELECT * FROM public.get_orphan_storage_paths(${n})) x
  UNION ALL
  SELECT 'only new:', y.name FROM (SELECT * FROM public.get_orphan_storage_paths(${n}) EXCEPT ALL SELECT * FROM public.zz_orphan_old(${n})) y) d)`
const ALL = 100000

// ---- 1a. the shared fixture, one value at a time (another row naming the same object would hide a lost spelling) ------------------------------------
const decoded = (s) => { try { return decodeURIComponent(s) } catch { return s } }
// every name either body could read out of a value, so that a difference in any of them shows
const namesOf = (row) => {
  const stripped = row.value.replace(/^https?:\/\/[^/]+\/storage\/v1\/object\/(public\/)?photos\//, '')
  const bare = stripped.replace(/^(https?:\/\/[^/]+)?\/media\/photos\//, '')
  const forms = [row.value, stripped, bare, bare.split('?')[0].split('#')[0]]
  return [...forms, ...forms.map(decoded), ...row.sql.map(([, name]) => name), row.display?.[1]]
}
const FIXTURE_NAMES = [...new Set(ROWS.flatMap(namesOf))].filter((n) => n && !n.includes('\u0000') && n.length < 1000)
const fixtureCheck = `
${OLD_COPY}
${insObjs(FIXTURE_NAMES.map((n) => obj(n)))}
DO $eq$
DECLARE
  e jsonb;
  v_col text;
  v_id bigint;
  v_base integer;
  v_protecting integer := 0;
  v_diff text[];
BEGIN
  v_base := (SELECT count(*) FROM public.get_orphan_storage_paths(${ALL}));
  FOR e IN SELECT x FROM jsonb_array_elements($fixture$${JSON.stringify(ROWS)}$fixture$::jsonb) AS t(x) LOOP
    FOREACH v_col IN ARRAY ARRAY['scalar', 'array'] LOOP
      IF v_col = 'scalar' THEN
        INSERT INTO public.guard_uirs (photo_url) VALUES (e->>'value') RETURNING id INTO v_id;
      ELSE
        INSERT INTO public.guard_uirs (photo_urls) VALUES (ARRAY[e->>'value']) RETURNING id INTO v_id;
      END IF;
      v_diff := ${differ(ALL)};
      IF cardinality(v_diff) > 0 THEN RAISE EXCEPTION 'equality: fixture row [%] in a % column differs: %', e->>'name', v_col, v_diff; END IF;
      IF (SELECT count(*) FROM public.get_orphan_storage_paths(${ALL})) < v_base THEN v_protecting := v_protecting + 1; END IF;
      DELETE FROM public.guard_uirs WHERE id = v_id;
    END LOOP;
  END LOOP;
  IF v_base = 0 OR v_protecting < ${ROWS.length} THEN
    RAISE EXCEPTION 'equality: the fixture pass compared nothing worth comparing (% listed at the start, % values kept an object)', v_base, v_protecting;
  END IF;
END $eq$;
`

// ---- 1b. reference forms, all loaded together, each on its own objects -----------------------------------------------------------------------------
const K = (n) => `oscan/${n}.jpg`
const SPACED = 'oscan/my photo.jpg'
const APP_SPACED = 'oscan/app photo.jpg'
const QUERY_SPACED = 'oscan/query photo.jpg'
const TWICE = 'oscan/twice-a/storage/v1/object/public/photos/oscan/twice-b'
const KEPT = []     // referenced: must not be listed
const LISTED = []   // nothing in use names it: must be listed
const VALUES = []   // the stored values
const form = (value, kept = [], listed = []) => { VALUES.push(value); KEPT.push(...kept); LISTED.push(...listed) }
form(pub(K('https')), [K('https')])
form(`http://127.0.0.1:54321/storage/v1/object/public/photos/${K('http')}`, [K('http')])
form(`${HOST}/storage/v1/object/photos/${K('no-public')}`, [K('no-public')])
form(`https:///storage/v1/object/public/photos/${K('empty-host')}`, [], [K('empty-host')])
form(`${HOST}/extra/storage/v1/object/public/photos/${K('extra-path')}`, [], [K('extra-path')])
form(`${pub('oscan/twice-a')}/storage/v1/object/public/photos/oscan/twice-b`, [TWICE], ['oscan/twice-a', 'oscan/twice-b'])
form(K('bare-key'), [K('bare-key')])
form(app(K('app-relative')), [K('app-relative')])
form(`https://app.example.test${app(K('app-absolute'))}`, [K('app-absolute')])
form(pub(encodeURI(SPACED)), [SPACED])
form(app(encodeURI(APP_SPACED)), [APP_SPACED])
form('oscan/100%25.jpg', ['oscan/100%25.jpg'])   // a name that really holds %25, stored as it is
form(`${pub(K('query'))}?v=1`, [K('query')])
form(`${pub(K('fragment'))}#x`, [K('fragment')])
form(`${app(encodeURI(QUERY_SPACED))}?v=1`, [QUERY_SPACED])
form(pub(K('thumbed')), [K('thumbed'), tn(K('thumbed'))])
form(K('original-gone-but-named'), [tn(K('original-gone-but-named'))])
LISTED.push(tn(K('original-gone')), K('orphan'), tn(K('orphan')))
const AFTER_NULL = K('after-null')
KEPT.push(AFTER_NULL)
const YOUNG = K('young')
const NO_SIZE = K('no-size')
// distinct sizes, above every other object of the fixture: a small limit then has one right answer. The kept objects are the largest, so a body that
// applies its limit before leaving them out comes back short.
const sized = [...LISTED, ...KEPT].map((n, i) => obj(n, { size: 1000000 + i }))
const formsCheck = `
${OLD_COPY}
${insObjs([...sized, obj(YOUNG, { created: "now() - interval '7 days'" }), obj(NO_SIZE, { metadata: `'{}'::jsonb` })])}
${VALUES.map((v, i) => (i % 2
    ? `INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([v])});`
    : `INSERT INTO public.employees (photo_url) VALUES (${q(v)});`)).join('\n')}
INSERT INTO public.guard_uirs (photo_urls) VALUES (ARRAY[NULL, ${q(pub(AFTER_NULL))}]::text[]);
DO $eq$
DECLARE
  v_diff text[];
  v_got text[];
  v_want text[] := (SELECT array_agg(n ORDER BY n COLLATE "C") FROM unnest(${arr(LISTED)}) n);
BEGIN
  v_diff := ${differ(ALL)} || ${differ(3)};
  IF cardinality(v_diff) > 0 THEN RAISE EXCEPTION 'equality: the new body differs from the old one: %', v_diff; END IF;
  v_got := (SELECT coalesce(array_agg(name ORDER BY name COLLATE "C"), ARRAY[]::text[]) FROM public.get_orphan_storage_paths(${ALL}) WHERE name LIKE 'oscan/%');
  IF v_got IS DISTINCT FROM v_want THEN RAISE EXCEPTION 'equality: wrong list: %', v_got; END IF;
END $eq$;
`

// ---- 2. every registry column, alone, keeps its object ----------------------------------------------------------------------------------------------
const COL_ORPHAN = 'oscan/col/orphan.jpg'
const columnsCheck = `
${insObjs([obj(COL_ORPHAN)])}
DO $cols$
DECLARE
  a record;
  v_name text;
  v_n integer := 0;
  v_got text[];
BEGIN
  FOR a IN SELECT DISTINCT tbl, col, kind FROM public.storage_reference_arms() LOOP
    v_name := 'oscan/col/' || a.tbl || '.' || a.col || '.jpg';
    INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ('photos', v_name, '{"size": 1000}'::jsonb, ${AGED}, ${AGED});
    EXECUTE format('INSERT INTO public.%I (%I) VALUES (' || CASE WHEN a.kind = 'array' THEN 'ARRAY[%L]' ELSE '%L' END || ')', a.tbl, a.col, ${q(pub(''))} || v_name);
    v_n := v_n + 1;
  END LOOP;
  IF v_n <> 46 THEN RAISE EXCEPTION 'columns: expected 46 registry columns, got %', v_n; END IF;
  v_got := (SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.get_orphan_storage_paths(${ALL}) WHERE name LIKE 'oscan/col/%');
  IF v_got IS DISTINCT FROM ${arr([COL_ORPHAN])} THEN RAISE EXCEPTION 'columns: only the unnamed object may be listed: %', v_got; END IF;
END $cols$;
`

// ---- 3. permissions ---------------------------------------------------------------------------------------------------------------------------------
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const denied = (who, label) => `${who}
DO $x$ BEGIN PERFORM * FROM public.get_orphan_storage_paths(5); RAISE EXCEPTION 'not refused: ${label}'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END $x$;`
const grantsCheck = `
${insObjs([obj(COL_ORPHAN)])}
${asService}
${assert(`EXISTS (SELECT 1 FROM public.get_orphan_storage_paths(${ALL}) WHERE name = ${q(COL_ORPHAN)})`, 'grants: service_role must get the list')}
${denied(asAuth(1), 'authenticated')}
${denied(asAnon, 'anon')}
${asPostgres}
`

// ---- 4. guard and controls ---------------------------------------------------------------------------------------------------------------------------
const foreign = `CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000) RETURNS TABLE(name text, size_bytes bigint, created_at timestamptz, folder text) LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT NULL::text, NULL::bigint, NULL::timestamptz, NULL::text WHERE false $f$;`
// a changed body would be refused by the migration's own postcondition before the check ran
const noPost = MIG.slice(0, MIG.indexOf('-- ---- 2. postcondition'))
const mutate = (from, to, label) => {
  const parts = noPost.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return `${PRED}\n${parts.join(to)}`
}
const DIFFERS = 'equality: the new body differs from the old one'

export default {
  fixture: mediaLink.fixture,
  payload: NEW,
  arms: [
    { name: 'equality: each shared fixture value, in a scalar and in an array column, gives the same list as the old body', check: fixtureCheck, expect: 'pass' },
    { name: 'equality: every reference form together gives the same list as the old body, and it is the expected one', check: formsCheck, expect: 'pass' },
    { name: 'columns: each of the 46 columns keeps its object off the list', check: columnsCheck, expect: 'pass' },
    { name: 'grants: service_role can call it, anon and authenticated cannot', check: grantsCheck, expect: 'pass' },
    { name: 're-apply is a no-op: the guard accepts this file own body', payload: `${NEW}\n${MIG}`, check: columnsCheck, expect: 'pass' },
    { name: 'predecessor guard: a foreign get_orphan_storage_paths makes the migration raise and change nothing', payload: `${PRED}\n${foreign}\n${MIG}`, check: '', expectError: 'guard_orphan_scan_cheaper: get_orphan_storage_paths is not the body' },

    // ===== CONTROLS: each must go RED ===========================================================================================================
    { name: 'CONTROL the prefix strip without its regular expression fallback', payload: mutate("ELSE regexp_replace(ref, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '')", 'ELSE ref', 'fallback'), check: formsCheck, expectError: DIFFERS },
    { name: 'CONTROL the body without the app link paths', payload: mutate("regexp_replace(path, '^(https?://[^/]+)?/media/photos/', '') AS bare", 'path AS bare', 'app-link'), check: formsCheck, expectError: DIFFERS },
    { name: 'CONTROL the body without the thumbnail test', payload: mutate("    AND NOT EXISTS (SELECT 1 FROM referenced r WHERE r.path = CASE WHEN o.name LIKE '%.thumb.jpg' THEN left(o.name, -10) END)\n", '', 'thumbnail'), check: formsCheck, expectError: DIFFERS },
    { name: 'CONTROL a dropped arm lists the object only that column names', payload: mutate('    UNION ALL SELECT photo_url AS ref FROM public.inspection_answers WHERE photo_url IS NOT NULL\n', '', 'arm'), check: columnsCheck, expectError: 'columns: only the unnamed object may be listed' },
  ],
}
