// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261019121500_photo_paths_decode_before_compare (issue #1503): photo URLs are stored percent-encoded
// (getPublicUrl -> encodeURI(key)) but storage.objects.name is the raw key. Three things are proved here:
//   1. public.url_percent_decode(): decodes UTF-8 runs, never raises (invalid UTF-8, %00, a stray '%' stay verbatim),
//      decodes ONCE (not twice), leaves '+' alone, is IMMUTABLE/STRICT, closed to anon/authenticated.
//   2. get_orphan_storage_paths(): an object named with a space / non-ASCII / '%' that a row references through its
//      ENCODED url is NOT listed as an orphan, an unencoded reference still matches (raw path stays referenced), a truly
//      unreferenced object IS listed, and every non-body attribute of the function is unchanged.
//   3. The corrective UPDATE clears photo_lost_at only where the decoded path exists in the photos bucket.
//
// FIXTURE = the pre-migration world: stub storage.objects, one stub table per column the function reads (derived from the
// previous migration's own arms, so the fixture cannot drift from them), the PREVIOUS get_orphan_storage_paths
// (20261009103000 verbatim) and synthetic rows. The `pre-fix` arm applies no payload and must fail the way the bug shows.
import fs from 'node:fs'

const PREVIOUS = fs.readFileSync('supabase/migrations/20261009103000_orphan_cleanup_grace_8_days.sql', 'utf8')
const payload = fs.readFileSync('supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql', 'utf8')

// ---- stub tables from the previous function's arms ----------------------------------------------------------------
const QUOTED = `'(?:[^']|'')*'`
const cols = new Map() // "table.column" -> 'text' | 'text[]'
for (const m of PREVIOUS.matchAll(new RegExp(`regexp_replace\\(\\s*([a-z_][a-z0-9_]*)\\s*,\\s*${QUOTED}\\s*,\\s*${QUOTED}\\s*\\)\\s*(?:AS\\s+[a-z_]+\\s+)?FROM\\s+public\\.([a-z_][a-z0-9_]*)`, 'gi'))) {
  cols.set(`${m[2]}.${m[1]}`, 'text')
}
for (const m of PREVIOUS.matchAll(/unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+u\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi)) {
  cols.set(`${m[2]}.${m[1]}`, 'text[]')
}
if (cols.size !== 46) throw new Error(`fixture expected 46 referenced columns, parsed ${cols.size}`)
cols.set('guard_soundoffs.photo_lost_at', 'timestamptz')
cols.set('deployment_soundoffs.photo_lost_at', 'timestamptz')
const tables = [...new Set([...cols.keys()].map((k) => k.split('.')[0]))]
const stubs = tables.map((t) => `CREATE TABLE public.${t} (id bigserial PRIMARY KEY);`).join('\n')
const alters = [...cols].map(([k, ty]) => { const [t, c] = k.split('.'); return `ALTER TABLE public.${t} ADD COLUMN ${c} ${ty};` }).join('\n')

const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const obj = (name) => `('photos', '${name}', '{"size": 1000}'::jsonb, now() - interval '30 days')`
const P = {
  space: 'incidents/u1/1.my photo.jpg',          // referenced ENCODED by a guard sound-off (lost-marked by mistake)
  accent: 'incidents/u1/2.café.jpg',             // referenced ENCODED by a deployment sound-off (lost-marked by mistake) + an employee
  percent: 'incidents/u1/3.100%.jpg',            // referenced ENCODED (%25) through an ARRAY column
  plain: 'incidents/u1/4.plain.jpg',             // referenced plain (control, unchanged by the fix)
  orphan: 'incidents/u1/5.unreferenced.jpg',     // referenced by nothing
  rawSpace: 'incidents/u1/6.raw space.jpg',      // referenced UNENCODED (an old/hand-written url): raw match must survive
  literalEsc: 'incidents/u1/7.a%41.jpg',         // name holds a literal "%41", referenced UNENCODED: raw match, must NOT be decoded away
  cjk: 'incidents/u1/8.中文.jpg',                 // referenced ENCODED, multi-byte run, through the other array shape
}
const URLS = {
  space: BASE + 'incidents/u1/1.my%20photo.jpg',
  accent: BASE + 'incidents/u1/2.caf%C3%A9.jpg',
  percent: BASE + 'incidents/u1/3.100%25.jpg',
  plain: BASE + P.plain,
  rawSpace: BASE + P.rawSpace,
  literalEsc: BASE + P.literalEsc,
  cjk: BASE + 'incidents/u1/8.%E4%B8%AD%E6%96%87.jpg',
  gone: BASE + 'incidents/u1/gone.jpg',                   // genuinely missing, plain
  goneEnc: BASE + 'incidents/u1/missing%20thing.jpg',     // genuinely missing, encoded: decoded path is NOT in storage
}

const fixture = `
CREATE SCHEMA storage;
CREATE TABLE storage.objects (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, bucket_id text NOT NULL, name text NOT NULL,
  metadata jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
${stubs}
${alters}
${PREVIOUS}
-- snapshot the previous function's non-body attributes for the "everything else is unchanged" proof
CREATE TABLE public._old_attrs AS
  SELECT prosecdef, proconfig::text AS config, prorettype::text AS rettype, proargtypes::text AS argtypes, proargnames::text AS argnames,
         provolatile, proparallel, proretset, prolang::text AS lang, proowner::regrole::text AS owner, proacl::text AS acl, proleakproof, pronargdefaults
    FROM pg_proc WHERE oid = 'public.get_orphan_storage_paths(integer)'::regprocedure;

INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES
  ${Object.values(P).map(obj).join(',\n  ')},
  ('photos', 'incidents/u1/young.jpg', '{"size": 1000}'::jsonb, now()),
  ('videos', 'incidents/u1/other-bucket.mp4', '{"size": 1000}'::jsonb, now() - interval '30 days');

-- guard sound-offs: g1 lost-marked by mistake (encoded url, object exists); g2 genuinely lost (plain, missing);
-- g3 genuinely lost (encoded, decoded path missing); g4 no photo.
INSERT INTO public.guard_soundoffs (photo_url, photo_lost_at) VALUES
  ('${URLS.space}', now()), ('${URLS.gone}', now()), ('${URLS.goneEnc}', now()), (NULL, NULL);
INSERT INTO public.deployment_soundoffs (photo_url, photo_lost_at) VALUES
  ('${URLS.accent}', now()), ('${URLS.goneEnc}', now());
INSERT INTO public.employees (photo_url) VALUES ('${URLS.plain}'), ('${URLS.rawSpace}'), ('${URLS.literalEsc}');
INSERT INTO public.sa_critical_incidents (photo_urls, video_urls) VALUES (ARRAY['${URLS.percent}']::text[], NULL);
INSERT INTO public.dar_entries (photo_urls) VALUES (ARRAY['${URLS.cjk}']::text[]);
`

const fail = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replace(/%/g, '%%')}'; END IF; END $t$;`
const sqlStr = (s) => `'${s.replace(/'/g, "''")}'`

const orphanCheck = `
${fail(`(SELECT array_agg(name ORDER BY name) FROM public.get_orphan_storage_paths()) = ARRAY[${sqlStr(P.orphan)}]::text[]`,
  'orphan list is not exactly the one unreferenced object')}
${fail(`(SELECT count(*) FROM public.get_orphan_storage_paths()) = 1`, 'orphan list size')}
`

const lostCheck = `
${fail(`(SELECT photo_lost_at IS NULL FROM public.guard_soundoffs WHERE photo_url = ${sqlStr(URLS.space)})`, 'photo_lost_at still set on the encoded space url')}
${fail(`(SELECT photo_lost_at IS NULL FROM public.deployment_soundoffs WHERE photo_url = ${sqlStr(URLS.accent)})`, 'photo_lost_at still set on the encoded accent url')}
${fail(`(SELECT photo_lost_at IS NOT NULL FROM public.guard_soundoffs WHERE photo_url = ${sqlStr(URLS.gone)})`, 'photo_lost_at cleared on a genuinely lost plain url')}
${fail(`(SELECT count(*) = 1 AND bool_and(photo_lost_at IS NOT NULL) FROM public.guard_soundoffs WHERE photo_url = ${sqlStr(URLS.goneEnc)})`, 'photo_lost_at cleared on a genuinely lost encoded url')}
${fail(`(SELECT count(*) = 1 AND bool_and(photo_lost_at IS NOT NULL) FROM public.deployment_soundoffs WHERE photo_url = ${sqlStr(URLS.goneEnc)})`, 'photo_lost_at cleared on a genuinely lost encoded deployment url')}
${fail(`(SELECT photo_lost_at IS NULL FROM public.guard_soundoffs WHERE photo_url IS NULL)`, 'photo_lost_at set on a row with no photo')}
`

const DECODE_CASES = [
  ['a%20b', 'a b'], ['caf%C3%A9', 'café'], ['%c3%a9', 'é'], ['%E4%B8%AD%E6%96%87', '中文'], ['100%25', '100%'], ['a%2Fb', 'a/b'],
  ['a+b', 'a+b'], ['plain/path.jpg', 'plain/path.jpg'], ['', ''], ['50%', '50%'], ['%zz', '%zz'], ['%41%', 'A%'], ['%4', '%4'],
  ['%25%32%30', '%20'],        // decoded once, never twice
  ['%FF', '%FF'], ['%E2%82', '%E2%82'], ['%00', '%00'], ['a%00b%20c', 'a%00b c'],  // invalid UTF-8 / NUL stay as written, the rest still decodes
]
const decodeCheck = `
${DECODE_CASES.map(([i, o]) => fail(`public.url_percent_decode(${sqlStr(i)}) IS NOT DISTINCT FROM ${sqlStr(o)}`, `decode of ${i.replace(/'/g, '')}`)).join('\n')}
${fail(`public.url_percent_decode(NULL) IS NULL`, 'decode of NULL is NULL (STRICT)')}
`

const attrCheck = `
${fail(`(SELECT provolatile = 'i' AND proisstrict AND NOT prosecdef AND proconfig::text LIKE '%search_path=pg_catalog, pg_temp%' FROM pg_proc WHERE oid = 'public.url_percent_decode(text)'::regprocedure)`, 'helper must be immutable, strict, invoker, search_path pinned')}
${fail(`NOT has_function_privilege('anon', 'public.url_percent_decode(text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.url_percent_decode(text)', 'EXECUTE') AND has_function_privilege('service_role', 'public.url_percent_decode(text)', 'EXECUTE')`, 'helper grants: open to anon or authenticated, or closed to service_role')}
${fail(`NOT has_function_privilege('anon', 'public.get_orphan_storage_paths(integer)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.get_orphan_storage_paths(integer)', 'EXECUTE') AND has_function_privilege('service_role', 'public.get_orphan_storage_paths(integer)', 'EXECUTE')`, 'orphan function grants changed')}
${fail(`(SELECT row(prosecdef, proconfig::text, prorettype::text, proargtypes::text, proargnames::text, provolatile, proparallel, proretset, prolang::text, proowner::regrole::text, proacl::text, proleakproof, pronargdefaults)
           IS NOT DISTINCT FROM (SELECT row(prosecdef, config, rettype, argtypes, argnames, provolatile, proparallel, proretset, lang, owner, acl, proleakproof, pronargdefaults) FROM public._old_attrs)
         FROM pg_proc WHERE oid = 'public.get_orphan_storage_paths(integer)'::regprocedure)`, 'a non-body attribute of get_orphan_storage_paths changed')}
`

const check = decodeCheck + attrCheck + orphanCheck + lostCheck

// Text mutations for the controls. Each throws when the text is not found, so a control can never be a silent no-op.
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 60)}`)
  return parts.join(to)
}
const DECODED_UNION = "    UNION SELECT public.url_percent_decode(path) FROM referenced_raw WHERE position('%' IN path) > 0\n"
const EXC = "      EXCEPTION WHEN OTHERS THEN\n        v_out := v_out || v_m[1];   -- not valid UTF-8 (or %00): keep it as written\n"
const updates = payload.slice(payload.indexOf('UPDATE public.guard_soundoffs g'))
// #2193 items 10, 8, 9: the two corrective UPDATEs one by one
const guardUpdate = payload.slice(payload.indexOf('UPDATE public.guard_soundoffs g'), payload.indexOf('UPDATE public.deployment_soundoffs d'))
const deploymentUpdate = payload.slice(payload.indexOf('UPDATE public.deployment_soundoffs d'))
if (!guardUpdate || !deploymentUpdate || guardUpdate + deploymentUpdate !== updates) throw new Error('#2193 item 10: could not split the two corrective UPDATEs')

// ---- #2193 item 6 / 40-style: get_orphan_storage_paths size-not-null, ORDER BY size DESC, LIMIT GREATEST(1, limit_n) ----
// Own arm setup (the shared fixture stays as it was): three unreferenced objects of known sizes plus a folder placeholder
// (metadata NULL, what the dashboard's "new folder" leaves behind). With the real function and the seed orphan (size 1000):
// big 9000 > mid 5000 > small 2000 > seed 1000.
const sizedObj = (name, size) => `('photos', '${name}', '{"size": ${size}}'::jsonb, now() - interval '30 days')`
const ORDER_NAMES = { big: 'incidents/u1/s-big.jpg', mid: 'incidents/u1/s-mid.jpg', small: 'incidents/u1/s-small.jpg' }
const orderSetup = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES
  ${sizedObj(ORDER_NAMES.big, 9000)},
  ${sizedObj(ORDER_NAMES.mid, 5000)},
  ${sizedObj(ORDER_NAMES.small, 2000)},
  ('photos', 'incidents/u1/.emptyFolderPlaceholder', NULL, now() - interval '30 days');
`
const orderedNames = (limit) => `(SELECT array_agg(name ORDER BY ord) FROM public.get_orphan_storage_paths(${limit}) WITH ORDINALITY AS t(name, size_bytes, created_at, folder, ord))`
const orderCheck = `
${fail(`NOT EXISTS (SELECT 1 FROM public.get_orphan_storage_paths(100) WHERE name LIKE '%emptyFolderPlaceholder')`, '#2193 item 6: a folder placeholder (no size) is listed as an orphan')}
${fail(`${orderedNames(100)} = ARRAY[${sqlStr(ORDER_NAMES.big)}, ${sqlStr(ORDER_NAMES.mid)}, ${sqlStr(ORDER_NAMES.small)}, ${sqlStr(P.orphan)}]::text[]`, '#2193 item 6: orphans are not listed biggest first')}
${fail(`${orderedNames(2)} = ARRAY[${sqlStr(ORDER_NAMES.big)}, ${sqlStr(ORDER_NAMES.mid)}]::text[]`, '#2193 item 6: limit_n 2 did not return the two biggest')}
${fail(`${orderedNames('NULL')} = ${orderedNames(100)}`, '#2193 item 6: a NULL limit did not fall back to the default')}
${fail(`${orderedNames(0)} = ARRAY[${sqlStr(ORDER_NAMES.big)}]::text[]`, '#2193 item 6: limit_n 0 must still return one row (GREATEST(1, limit_n))')}
${fail(`${orderedNames(-5)} = ARRAY[${sqlStr(ORDER_NAMES.big)}]::text[]`, '#2193 item 6: a negative limit_n must still return one row (GREATEST(1, limit_n))')}
`

// ---- #2193 items 8, 9, 10: the corrective UPDATEs' own guards, per table ----------------------------------------------
// item 8: a RAW (no %) url that is lost-marked while its object exists in photos must be left alone (guard: position('%' ...) > 0)
// item 9: an encoded url whose decoded name exists ONLY in another bucket must stay lost-marked (guard: bucket_id = 'photos')
const OTHER = { name: 'incidents/u1/9.only elsewhere.jpg', url: BASE + 'incidents/u1/9.only%20elsewhere.jpg' }
const scopeSetup = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES
  ('videos', ${sqlStr(OTHER.name)}, '{"size": 1000}'::jsonb, now() - interval '30 days');
INSERT INTO public.guard_soundoffs (photo_url, photo_lost_at) VALUES (${sqlStr(URLS.plain)}, now()), (${sqlStr(OTHER.url)}, now());
INSERT INTO public.deployment_soundoffs (photo_url, photo_lost_at) VALUES (${sqlStr(URLS.plain)}, now()), (${sqlStr(OTHER.url)}, now());
`
const stillLost = (table, url) => `(SELECT count(*) = 1 AND bool_and(photo_lost_at IS NOT NULL) FROM public.${table} WHERE photo_url = ${sqlStr(url)})`
const scopeCheck = `
${fail(stillLost('guard_soundoffs', URLS.plain), '#2193 item 8: guard_soundoffs raw url lost mark was cleared (the % guard is gone)')}
${fail(stillLost('deployment_soundoffs', URLS.plain), '#2193 item 8: deployment_soundoffs raw url lost mark was cleared (the % guard is gone)')}
${fail(stillLost('guard_soundoffs', OTHER.url), '#2193 item 9: guard_soundoffs lost mark cleared by an object in another bucket')}
${fail(stillLost('deployment_soundoffs', OTHER.url), '#2193 item 9: deployment_soundoffs lost mark cleared by an object in another bucket')}
${lostCheck}
`

// ---- #2193 item 7: every one of the 46 reference arms feeds the decode ----------------------------------------------------
// Parse the arms out of the payload's own referenced_raw CTE (one line each) so the sweep cannot drift from the SQL. Each arm gets
// a row holding an ENCODED url to its own object (name has a space), so the raw match cannot save it: only that arm plus the decode
// keeps the object off the orphan list. A control drops one arm and names the object that turns up.
const cteFrom = payload.indexOf('WITH referenced_raw AS (\n') + 'WITH referenced_raw AS (\n'.length
const armLines = payload.slice(cteFrom, payload.indexOf('\n  ),\n', cteFrom)).split('\n')
if (armLines.length !== 46) throw new Error(`#2193 item 7: expected 46 reference arms in the payload, parsed ${armLines.length}`)
const arms46 = armLines.map((line, i) => {
  const a = line.match(/unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+u\s+FROM\s+public\.([a-z_][a-z0-9_]*)/)
  const s = line.match(/SELECT regexp_replace\(\s*([a-z_][a-z0-9_]*)\s*,.*?FROM public\.([a-z_][a-z0-9_]*)/)
  const m = a ?? s
  if (!m) throw new Error(`#2193 item 7: cannot parse reference arm ${i}: ${line.slice(0, 80)}`)
  return { i, line, col: m[1], table: m[2], array: Boolean(a), name: `incidents/sweep/${i}.sw ap.jpg`, url: `${BASE}incidents/sweep/${i}.sw%20ap.jpg` }
})
const sweepSetup = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES
  ${arms46.map((x) => sizedObj(x.name, 1000)).join(',\n  ')};
${arms46.map((x) => `INSERT INTO public.${x.table} (${x.col}) VALUES (${x.array ? `ARRAY[${sqlStr(x.url)}]::text[]` : sqlStr(x.url)});`).join('\n')}
`
const sweepCheck = `
DO $t$ DECLARE v text; BEGIN
  SELECT string_agg(name, ', ') INTO v FROM public.get_orphan_storage_paths(10000) WHERE name LIKE 'incidents/sweep/%';
  IF v IS NOT NULL THEN RAISE EXCEPTION '#2193 item 7 reference arm dropped: %', v; END IF;
END $t$;
`
const sweepControls = arms46.map((x) => ({
  name: `control-item7-reference-arm-${x.i}-${x.table}-${x.col}`,
  setup: sweepSetup,
  payload: x.i === 0
    ? mutate(payload, x.line, '    SELECT NULL::text AS path WHERE false', `reference-arm-${x.i}`)
    : mutate(payload, x.line + '\n', '', `reference-arm-${x.i}`),
  check: sweepCheck,
  expectError: `#2193 item 7 reference arm dropped: ${x.name}`,
}))

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'prod-shaped-world', expect: 'pass' },
    { name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' },
    // FIDELITY: no payload -> the world keeps the old function and the mistaken marks, so the bug must show.
    { name: 'pre-fix-orphan-list', payload: '', check: orphanCheck, expectError: 'orphan list is not exactly the one unreferenced object' },
    { name: 'pre-fix-lost-marks', payload: '', check: lostCheck, expectError: 'photo_lost_at still set on the encoded space url' },
    {
      name: 'control-decoded-branch-removed',
      payload: mutate(payload, DECODED_UNION, '', 'decoded-branch'),
      expectError: 'orphan list is not exactly the one unreferenced object',
    },
    {
      name: 'control-raw-branch-removed',
      payload: mutate(payload, "    SELECT path FROM referenced_raw\n" + DECODED_UNION,
        "    SELECT public.url_percent_decode(path) AS path FROM referenced_raw WHERE position('%' IN path) > 0\n", 'raw-branch'),
      expectError: 'orphan list is not exactly the one unreferenced object',
    },
    {
      name: 'control-corrective-update-removed',
      payload: mutate(payload, updates, '', 'updates'),
      expectError: 'photo_lost_at still set on the encoded space url',
    },
    {
      name: 'control-decoder-raises-on-invalid-utf8',
      payload: mutate(payload, EXC, '', 'exception-handler'),
      expectError: 'invalid byte sequence',
    },
    {
      name: 'control-double-decode',
      payload: mutate(payload, "v_out := v_out || convert_from(decode(replace(v_m[1], '%', ''), 'hex'), 'UTF8');",
        "v_out := public.url_percent_decode(v_out || convert_from(decode(replace(v_m[1], '%', ''), 'hex'), 'UTF8'));", 'double-decode'),
      expectError: 'decode of %25%32%30',
    },
    {
      name: 'control-helper-opened-to-anon',
      inject: 'GRANT EXECUTE ON FUNCTION public.url_percent_decode(text) TO anon;',
      expectError: 'helper grants',
    },
    {
      name: 'control-orphan-function-reopened',
      inject: 'GRANT EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO authenticated;',
      expectError: 'orphan function grants changed',
    },
    {
      name: 'control-search-path-dropped',
      payload: mutate(payload, "SET search_path TO 'public', 'pg_temp'", 'SET statement_timeout TO 0', 'search-path'),
      expectError: 'a non-body attribute of get_orphan_storage_paths changed',
    },

    // ---- #2193 controls (tests only; the migration is unchanged) -------------------------------------------------------
    // item 1: STRICT removed -> a NULL input no longer returns NULL
    {
      name: 'control-item1-helper-not-strict',
      payload: mutate(payload, 'IMMUTABLE STRICT PARALLEL SAFE', 'IMMUTABLE PARALLEL SAFE', 'item1-strict'),
      expectError: 'decode of NULL is NULL (STRICT)',
    },
    // item 2: IMMUTABLE / search_path pin / SECURITY DEFINER of the helper (attrCheck)
    {
      name: 'control-item2-helper-not-immutable',
      payload: mutate(payload, 'IMMUTABLE STRICT PARALLEL SAFE', 'STABLE STRICT PARALLEL SAFE', 'item2-immutable'),
      expectError: 'helper must be immutable, strict, invoker, search_path pinned',
    },
    {
      name: 'control-item2-helper-search-path-unpinned',
      payload: mutate(payload, "SET search_path TO 'pg_catalog', 'pg_temp'", 'SET statement_timeout TO 0', 'item2-search-path'),
      expectError: 'helper must be immutable, strict, invoker, search_path pinned',
    },
    {
      name: 'control-item2-helper-security-definer',
      payload: mutate(payload, 'IMMUTABLE STRICT PARALLEL SAFE', 'SECURITY DEFINER IMMUTABLE STRICT PARALLEL SAFE', 'item2-definer'),
      expectError: 'helper must be immutable, strict, invoker, search_path pinned',
    },
    // item 3: helper grants beyond anon (inject: the migration's own REVOKE/GRANT would repair a setup-time change)
    {
      name: 'control-item3-helper-opened-to-authenticated',
      inject: 'GRANT EXECUTE ON FUNCTION public.url_percent_decode(text) TO authenticated;',
      expectError: 'helper grants',
    },
    {
      name: 'control-item3-helper-opened-to-public',
      inject: 'GRANT EXECUTE ON FUNCTION public.url_percent_decode(text) TO PUBLIC;',
      expectError: 'helper grants',
    },
    {
      name: 'control-item3-helper-closed-to-service-role',
      inject: 'REVOKE EXECUTE ON FUNCTION public.url_percent_decode(text) FROM service_role;',
      expectError: 'helper grants',
    },
    // item 4: 8-day grace (the fixture's young.jpg is an unreferenced object created now)
    {
      name: 'control-item4-grace-dropped',
      payload: mutate(payload, "AND o.created_at < now() - INTERVAL '8 days'", 'AND true', 'item4-grace'),
      expectError: 'orphan list is not exactly the one unreferenced object',
    },
    // item 5: bucket filter (the fixture's videos object is unreferenced)
    {
      name: 'control-item5-bucket-filter-dropped',
      payload: mutate(payload, "WHERE o.bucket_id = 'photos'\n    AND o.metadata->>'size' IS NOT NULL", "WHERE o.metadata->>'size' IS NOT NULL", 'item5-bucket'),
      expectError: 'orphan list is not exactly the one unreferenced object',
    },
    // item 6 (was N: no assertion): size-not-null, ORDER BY size DESC, LIMIT GREATEST(1, limit_n)
    { name: 'item6-size-order-limit', setup: orderSetup, check: orderCheck, expect: 'pass' },
    {
      name: 'control-item6-size-not-null-dropped',
      setup: orderSetup,
      payload: mutate(payload, "    AND o.metadata->>'size' IS NOT NULL\n", '', 'item6-size'),
      check: orderCheck,
      expectError: '#2193 item 6: a folder placeholder (no size) is listed as an orphan',
    },
    {
      name: 'control-item6-order-ascending',
      setup: orderSetup,
      payload: mutate(payload, "ORDER BY (o.metadata->>'size')::bigint DESC", "ORDER BY (o.metadata->>'size')::bigint ASC", 'item6-order'),
      check: orderCheck,
      expectError: '#2193 item 6: orphans are not listed biggest first',
    },
    {
      name: 'control-item6-limit-floor-dropped',
      setup: orderSetup,
      payload: mutate(payload, 'LIMIT GREATEST(1, COALESCE(limit_n, 5000))', 'LIMIT COALESCE(limit_n, 5000)', 'item6-limit-floor'),
      check: orderCheck,
      expectError: '#2193 item 6: limit_n 0 must still return one row',
    },
    {
      name: 'control-item6-limit-ignored',
      setup: orderSetup,
      payload: mutate(payload, 'LIMIT GREATEST(1, COALESCE(limit_n, 5000))', 'LIMIT 5000', 'item6-limit'),
      check: orderCheck,
      expectError: '#2193 item 6: limit_n 2 did not return the two biggest',
    },
    {
      name: 'control-item6-null-limit-default-dropped',
      setup: orderSetup,
      payload: mutate(payload, 'LIMIT GREATEST(1, COALESCE(limit_n, 5000))', 'LIMIT GREATEST(1, COALESCE(limit_n, 1))', 'item6-null-default'),
      check: orderCheck,
      expectError: '#2193 item 6: a NULL limit did not fall back to the default',
    },
    // item 7: every one of the 46 reference arms decodes (positive sweep, then one control per arm)
    { name: 'item7-sweep-every-reference-arm-decodes', setup: sweepSetup, check: sweepCheck, expect: 'pass' },
    ...sweepControls,
    // items 8, 9: guards inside the corrective UPDATE's WHERE, one control per table
    { name: 'item8-9-corrective-update-scope', setup: scopeSetup, check: scopeCheck, expect: 'pass' },
    {
      name: 'control-item8-guard-percent-guard-dropped',
      setup: scopeSetup,
      payload: mutate(payload, "   AND position('%' IN g.photo_url) > 0\n", '', 'item8-guard'),
      check: scopeCheck,
      expectError: '#2193 item 8: guard_soundoffs raw url lost mark was cleared',
    },
    {
      name: 'control-item8-deployment-percent-guard-dropped',
      setup: scopeSetup,
      payload: mutate(payload, "   AND position('%' IN d.photo_url) > 0\n", '', 'item8-deployment'),
      check: scopeCheck,
      expectError: '#2193 item 8: deployment_soundoffs raw url lost mark was cleared',
    },
    {
      name: 'control-item9-guard-bucket-guard-dropped',
      setup: scopeSetup,
      payload: mutate(payload, "      WHERE o.bucket_id = 'photos'\n        AND o.name = public.url_percent_decode(regexp_replace(g.photo_url",
        "      WHERE o.name = public.url_percent_decode(regexp_replace(g.photo_url", 'item9-guard'),
      check: scopeCheck,
      expectError: '#2193 item 9: guard_soundoffs lost mark cleared by an object in another bucket',
    },
    {
      name: 'control-item9-deployment-bucket-guard-dropped',
      setup: scopeSetup,
      payload: mutate(payload, "      WHERE o.bucket_id = 'photos'\n        AND o.name = public.url_percent_decode(regexp_replace(d.photo_url",
        "      WHERE o.name = public.url_percent_decode(regexp_replace(d.photo_url", 'item9-deployment'),
      check: scopeCheck,
      expectError: '#2193 item 9: deployment_soundoffs lost mark cleared by an object in another bucket',
    },
    // item 10: each corrective UPDATE removed alone
    {
      name: 'control-item10-guard-update-removed',
      payload: mutate(payload, guardUpdate, '', 'item10-guard'),
      expectError: 'photo_lost_at still set on the encoded space url',
    },
    {
      name: 'control-item10-deployment-update-removed',
      payload: mutate(payload, deploymentUpdate, '', 'item10-deployment'),
      expectError: 'photo_lost_at still set on the encoded accent url',
    },
  ],
}
