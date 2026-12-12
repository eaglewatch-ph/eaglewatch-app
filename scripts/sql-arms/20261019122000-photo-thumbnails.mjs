// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261019122000_photo_thumbnails (PR #1533 part B, plan rev 3.1): photo thumbnails `<k>.thumb.jpg`. Proved here against a stub world:
//   1. POLICY SPLIT on storage.objects: a thumbnail insert is admitted only for the uploader of the ORIGINAL (COALESCE(owner_id, owner::text)
//      = auth.uid()), never for a foreign / service-owned / missing original, never under guard-movements/, never for an inactive user,
//      never for anon; the base policy no longer admits a '.thumb.jpg' name at all (so a permissive OR between the two cannot override the
//      owner check: with the thumb policy dropped a thumbnail insert is refused by the base policy alone); ordinary originals still insert;
//      authenticated has no UPDATE / DELETE on a thumbnail; the catalog holds exactly the three photos policies.
//   2. storage_objects_page / storage_objects_count: keyset paging on name in C collation (no duplicates, no gaps, no skips), the prefix is
//      a literal starts-with (LIKE wildcards are not wildcards), count agrees with the walk, the limit is clamped, the columns are
//      (name, size, created_at, owner_id, mimetype) with owner_id falling back to the legacy `owner` column; service_role ONLY.
//   3. get_orphan_storage_paths: the thumbnail rule (a thumbnail is referenced iff its original is; a thumbnail whose original is gone is an
//      orphan; the 121500 decode behaviour and the 8-day grace are kept); every non-body attribute of the function is unchanged.
// CONTROLS: the same arms with the owner check, the original-exists check, the guard-movements exclusion, the active-user conjunct, the base
// policy's exclusion, the keyset comparison, the orphan join... broken, each of which must go red.
//
// 2026-11-17 #2193 (items 33-42 added as `item…` arms + `CONTROL item…` arms, tests only):
//   item 35 note: the thumbnail policy's `name LIKE '%.thumb.jpg'` conjunct cannot be shown by an insert (the base policy already admits every
//   non-thumbnail name, so the OR of the two policies is unchanged without it); its control reads the deparsed policy text (pg_policies.with_check).
//   item 36 note: the upper clamp is only visible with > 1000 rows, so that arm loads 1100 rows into its own bucket 'big'.
//
// FIXTURE = the pre-migration world: stub storage.objects with RLS and the two old policies, auth.uid(), is_active_user(), one stub table per
// column the 46 orphan arms read (derived from 20261019121500's own function body), the real url_percent_decode and the PREVIOUS
// get_orphan_storage_paths (20261019121500 verbatim). The `pre-fix` arms apply no payload and must fail the way the gap shows.
import fs from 'node:fs'
import { slice, asService, asAuth, asPostgres, assert, id } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261019122000_photo_thumbnails.sql'
const DECODE_MIG = 'supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const decodeFn = slice(DECODE_MIG, 'CREATE OR REPLACE FUNCTION public.url_percent_decode', 'GRANT EXECUTE ON FUNCTION public.url_percent_decode')
const orphanSrc = fs.readFileSync(DECODE_MIG, 'utf8')
const orphanFn = orphanSrc.slice(orphanSrc.indexOf('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths'), orphanSrc.indexOf('-- Corrective: a sound-off'))

// ---- the 46 arms of the orphan function -> stub tables ---------------------------------------------------------------------------
const QUOTED = `'(?:[^']|'')*'`
const cols = new Map() // "table.column" -> 'text' | 'text[]'
for (const m of orphanFn.matchAll(new RegExp(`regexp_replace\\(\\s*([a-z_][a-z0-9_]*)\\s*,\\s*${QUOTED}\\s*,\\s*${QUOTED}\\s*\\)\\s*(?:AS\\s+[a-z_]+\\s+)?FROM\\s+public\\.([a-z_][a-z0-9_]*)`, 'gi'))) cols.set(`${m[2]}.${m[1]}`, 'text')
for (const m of orphanFn.matchAll(/unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+u\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi)) cols.set(`${m[2]}.${m[1]}`, 'text[]')
if (cols.size !== 46) throw new Error(`fixture expected 46 referenced columns, parsed ${cols.size}`)
const tables = [...new Set([...cols.keys()].map((k) => k.split('.')[0]))]
const stubs = tables.map((t) => `CREATE TABLE public.${t} (id bigserial PRIMARY KEY);`).join('\n')
const alters = [...cols].map(([k, ty]) => { const [t, c] = k.split('.'); return `ALTER TABLE public.${t} ADD COLUMN ${c} ${ty};` }).join('\n')

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const url = (name) => BASE + encodeURI(name)

// ---- actors ----------------------------------------------------------------------------------------------------------------------
const U1 = 1, U2 = 2, INACTIVE = 3
const uid = (n) => id(n)

// ---- objects (policy world: young, so the orphan grace excludes them) -------------------------------------------------------------
const P = {
  own: 'sound/u1/own.jpg',                  // owned by U1 (owner_id)
  legacy: 'sound/u1/legacy.jpg',            // owner_id NULL, legacy `owner` = U1
  svc: 'sound/u1/svc.jpg',                  // service-role copy: no owner at all
  foreign: 'sound/u2/foreign.jpg',          // owned by U2
  inactive: 'sound/u3/own.jpg',             // owned by the inactive user
  gm: 'guard-movements/s1/u1/m.jpg',        // owned by U1, under guard-movements/
  retClaimed: 'sound/u1/retclaimed.jpg',    // owned by U1, storage_retirements 'claimed' (R12-B1): no thumbnail any more
  retRemoved: 'sound/u1/retremoved.jpg',    // owned by U1, ledger 'removed' AFTER the object was created (a half-finished removal): no thumbnail
  retNew: 'sound/u1/retnew.jpg',            // owned by U1, ledger 'removed' BEFORE the object was created (the name was re-used): a new object, admitted
}
const young = (name, owner_id, owner = 'NULL') => `('photos', ${q(name)}, ${owner_id === null ? 'NULL' : q(owner_id)}, ${owner}, '{"size": 1000, "mimetype": "image/jpeg"}'::jsonb, now())`

// ---- orphan world (old objects) ---------------------------------------------------------------------------------------------------
const OLD = `now() - interval '30 days'`
const T = {
  k1: 'th/k1.jpg', k1t: 'th/k1.jpg.thumb.jpg',                 // original referenced -> neither is an orphan
  k2: 'th/k2.jpg', k2t: 'th/k2.jpg.thumb.jpg',                 // original unreferenced -> both are orphans
  k3t: 'th/k3.jpg.thumb.jpg',                                  // thumbnail whose original is gone -> orphan
  k5: 'th/k 5.jpg', k5t: 'th/k 5.jpg.thumb.jpg',               // original referenced through its ENCODED url -> neither (decode kept)
  k7t: 'th/k7.jpg.thumb.jpg',                                  // young thumbnail, no original -> inside the grace, not listed
}
const oldObj = (name) => `('photos', ${q(name)}, NULL, NULL, '{"size": 1000}'::jsonb, ${name === T.k7t ? 'now()' : OLD})`
const EXPECT_ORPHANS = [T.k2, T.k2t, T.k3t].sort()

// ---- paging world: bucket 'pg' --------------------------------------------------------------------------------------------------
const PG_NAMES = ['B/1.jpg', 'a/1.jpg', 'a/2.jpg', 'p_x/1.jpg', 'pax/1.jpg', 'p%x/1.jpg', ...Array.from({ length: 24 }, (_, i) => `n/${String(i).padStart(2, '0')}.jpg`)]
const pgObj = (name, i) => `('pg', ${q(name)}, ${i === 0 ? q(uid(U1)) : 'NULL'}, ${i === 1 ? q(uid(U2)) : 'NULL'}::uuid, '{"size": ${100 + i}, "mimetype": "image/png"}'::jsonb, now() - interval '${i} days')`

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'active');
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$$;
REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
INSERT INTO public.profiles (id, status) VALUES ('${uid(U1)}', 'active'), ('${uid(U2)}', 'active'), ('${uid(INACTIVE)}', 'inactive');

CREATE SCHEMA storage;
CREATE TABLE storage.objects (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, bucket_id text NOT NULL, name text NOT NULL,
  owner uuid, owner_id text, metadata jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket_id, name)
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
GRANT ALL ON storage.objects TO service_role;
-- the two policies as the replay leaves them before this migration (000_bootstrap_out_of_band + the active-user conjunct)
CREATE POLICY photos_authenticated_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND bucket_id = 'photos');
CREATE POLICY photos_public_select ON storage.objects FOR SELECT TO anon, authenticated USING (bucket_id = 'photos');

${stubs}
${alters}
${decodeFn}
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
${orphanFn}
CREATE TABLE public._old_attrs AS
  SELECT prosecdef, proconfig::text AS config, prorettype::text AS rettype, proargtypes::text AS argtypes, proargnames::text AS argnames,
         provolatile, proparallel, proretset, prolang::text AS lang, proowner::regrole::text AS owner, proacl::text AS acl, proleakproof, pronargdefaults
    FROM pg_proc WHERE oid = 'public.get_orphan_storage_paths(integer)'::regprocedure;

-- part R's ledger (20261019121900), reduced to what the policy helper reads
CREATE TABLE public.storage_retirements (
  bucket_id text NOT NULL, name text NOT NULL, purpose text NOT NULL, state text NOT NULL, run_id uuid NOT NULL DEFAULT gen_random_uuid(),
  claimed_at timestamptz NOT NULL DEFAULT now(), removed_at timestamptz, marked_at timestamptz, PRIMARY KEY (bucket_id, name));
REVOKE ALL ON public.storage_retirements FROM PUBLIC, anon, authenticated;
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, claimed_at, removed_at) VALUES
  ('photos', '${P.retClaimed}', 'retention', 'claimed', now(), NULL),
  ('photos', '${P.retRemoved}', 'retention', 'removed', now() - interval '1 hour', now() + interval '1 hour'),
  ('photos', '${P.retNew}', 'retention', 'removed', now() - interval '2 hours', now() - interval '1 hour');

INSERT INTO storage.objects (bucket_id, name, owner_id, owner, metadata, created_at) VALUES
  ${young(P.own, uid(U1))},
  ${young(P.legacy, null, q(uid(U1)) + '::uuid')},
  ${young(P.svc, null)},
  ${young(P.foreign, uid(U2))},
  ${young(P.inactive, uid(INACTIVE))},
  ${young(P.gm, uid(U1))},
  ${young(P.retClaimed, uid(U1))},
  ${young(P.retRemoved, uid(U1))},
  ${young(P.retNew, uid(U1))},
  ${Object.values(T).map(oldObj).join(',\n  ')},
  ${PG_NAMES.map(pgObj).join(',\n  ')},
  ('other', 'a/1.jpg', NULL, NULL, '{"size": 1}'::jsonb, now());
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(T.k1))});
INSERT INTO public.dar_entries (photo_urls) VALUES (ARRAY[${q(url(T.k5))}]::text[]);
`

// ---- SQL helpers -----------------------------------------------------------------------------------------------------------------
const ins = (name, owner) => `INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('photos', ${q(name)}, ${q(owner)});`
const allowed = (n, name) => `${asAuth(n)} ${ins(name, uid(n))} ${asPostgres} ${assert(`EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(name)})`, `insert was not admitted: ${name}`)}`
const refused = (n, name, why) => `${asAuth(n)} DO $x$ BEGIN ${ins(name, uid(n))} RAISE EXCEPTION 'not refused: ${why}';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $x$; ${asPostgres}`

const policyChecks = [
  `-- admitted`,
  allowed(U1, `${P.own}.thumb.jpg`),
  allowed(U1, `${P.legacy}.thumb.jpg`),
  allowed(U1, 'sound/u1/brand-new.jpg'),
  allowed(U2, 'sound/u2/another.jpg'),
  `-- refused`,
  refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original'),
  refused(U1, `${P.svc}.thumb.jpg`, 'thumbnail on a service-role original (no owner)'),
  refused(U1, `${P.foreign}.thumb.jpg`, 'thumbnail on a foreign original'),
  refused(U1, 'sound/u1/ghost.jpg.thumb.jpg', 'thumbnail without an original'),
  refused(U1, `${P.own}.thumb.jpg.thumb.jpg`, 'thumbnail of a thumbnail'),   // the owner's own thumbnail (inserted above) exists
  refused(U1, 'sound/u1/self.thumb.jpg', 'a name that only looks like a thumbnail'),
  refused(U1, `${P.gm}.thumb.jpg`, 'thumbnail under guard-movements/'),
  // R12-B1: an original already claimed for retirement gets no thumbnail (a late thumbnail would outlive the photo)
  refused(U1, `${P.retClaimed}.thumb.jpg`, 'thumbnail on an original claimed for retirement'),
  refused(U1, `${P.retRemoved}.thumb.jpg`, 'thumbnail on an original whose removal is recorded'),
  allowed(U1, `${P.retNew}.thumb.jpg`),   // a ledger row older than the object: the name was re-used, this is a new photo
  refused(INACTIVE, `${P.inactive}.thumb.jpg`, 'inactive user'),
  `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);
   DO $x$ BEGIN INSERT INTO storage.objects (bucket_id, name) VALUES ('photos', 'sound/u1/anon.jpg'); RAISE EXCEPTION 'not refused: anon';
   EXCEPTION WHEN insufficient_privilege THEN NULL; END $x$; ${asPostgres}`,
].join('\n')

const noUpdateDelete = `${asPostgres} INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('photos', ${q(`${P.own}.thumb.jpg`)}, '${uid(U1)}') ON CONFLICT DO NOTHING;
${asAuth(U1)}
DO $x$ DECLARE n int; BEGIN
  UPDATE storage.objects SET name = name || 'x' WHERE bucket_id = 'photos' AND name = ${q(`${P.own}.thumb.jpg`)};
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'authenticated updated a thumbnail'; END IF;
  DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(`${P.own}.thumb.jpg`)};
  GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'authenticated deleted a thumbnail'; END IF;
END $x$; ${asPostgres}`

const catalogChecks = `
${assert(`(SELECT array_agg(policyname || ':' || cmd ORDER BY policyname) FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects') = ARRAY['photos_authenticated_insert:INSERT', 'photos_public_select:SELECT', 'photos_thumb_insert:INSERT']`, 'the photos policies are not exactly the three expected')}
${assert(`(SELECT roles FROM pg_policies WHERE policyname = 'photos_thumb_insert') = '{authenticated}'`, 'photos_thumb_insert is not TO authenticated')}
${assert(`(SELECT permissive FROM pg_policies WHERE policyname = 'photos_thumb_insert') = 'PERMISSIVE'`, 'photos_thumb_insert is not permissive')}`

// ---- paging ----------------------------------------------------------------------------------------------------------------------
const pageSql = (after, limit, prefix) => `public.storage_objects_page('pg', ${after === null ? 'NULL' : q(after)}, ${limit}, ${prefix === null ? 'NULL' : q(prefix)})`
const walk = `${asService}
DO $w$ DECLARE after text := NULL; got text[] := ARRAY[]::text[]; chunk text[]; pages int := 0; n bigint; expected text[]; BEGIN
  LOOP
    SELECT array_agg(p.name ORDER BY p.name COLLATE "C") INTO chunk FROM public.storage_objects_page('pg', after, 7, NULL) p;
    EXIT WHEN chunk IS NULL;
    got := got || chunk; after := chunk[cardinality(chunk)]; pages := pages + 1;
    IF pages > 20 THEN RAISE EXCEPTION 'paging does not terminate'; END IF;
  END LOOP;
  SELECT array_agg(o.name ORDER BY o.name COLLATE "C") INTO expected FROM storage.objects o WHERE o.bucket_id = 'pg';
  IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'paged walk is not the C-ordered full listing (duplicates, gaps or wrong order)'; END IF;
  IF pages <> ceil(${PG_NAMES.length}::numeric / 7) THEN RAISE EXCEPTION 'unexpected page count %', pages; END IF;
  SELECT public.storage_objects_count('pg', NULL) INTO n;
  IF n <> ${PG_NAMES.length} OR n <> cardinality(got) THEN RAISE EXCEPTION 'count does not equal the walk'; END IF;
END $w$; ${asPostgres}`
const sorted = (names) => names.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))   // JS string order = byte order for ASCII = C collation
const pageOther = `${asService}
${assert(`(SELECT array_agg(name ORDER BY name COLLATE "C") FROM ${pageSql(null, 3, null)}) = ARRAY[${sorted(PG_NAMES).slice(0, 3).map(q).join(', ')}]`, 'first page is not the 3 smallest names in C order')}
${assert(`(SELECT array_agg(name ORDER BY name COLLATE "C") FROM ${pageSql('B/1.jpg', 2, null)}) = ARRAY[${sorted(PG_NAMES).slice(sorted(PG_NAMES).indexOf('B/1.jpg') + 1).slice(0, 2).map(q).join(', ')}]`, 'keyset after B/1.jpg is wrong (C collation: uppercase sorts first)')}
${assert(`(SELECT count(*) FROM ${pageSql(null, 0, null)}) = 1`, 'limit 0 must clamp to 1')}
${assert(`(SELECT count(*) FROM ${pageSql(null, -5, null)}) = 1`, 'negative limit must clamp to 1')}
${assert(`(SELECT count(*) FROM ${pageSql(null, 100000, null)}) = ${PG_NAMES.length}`, 'a huge limit must return the bucket (clamped to 1000)')}
${assert(`(SELECT count(*) FROM public.storage_objects_page('pg', NULL, NULL, NULL)) = ${PG_NAMES.length}`, 'a NULL limit must default')}
${assert(`(SELECT array_agg(name) FROM ${pageSql(null, 50, 'p_x/')}) = ARRAY['p_x/1.jpg']`, "prefix p_x/ must be literal (the underscore is not a wildcard)")}
${assert(`(SELECT array_agg(name) FROM ${pageSql(null, 50, 'p%x/')}) = ARRAY['p%x/1.jpg']`, "a prefix holding a percent sign must be literal")}
${assert(`public.storage_objects_count('pg', 'a/') = 2 AND public.storage_objects_count('pg', 'zzz/') = 0 AND public.storage_objects_count('pg', 'p_x/') = 1`, 'prefix count wrong')}
${assert(`public.storage_objects_count('other', NULL) = 1 AND (SELECT count(*) FROM public.storage_objects_page('other', NULL, 10, NULL)) = 1`, 'bucket isolation wrong')}
${assert(`(SELECT size FROM ${pageSql(null, 50, 'B/')}) = 100 AND (SELECT mimetype FROM ${pageSql(null, 50, 'B/')}) = 'image/png'`, 'size / mimetype columns wrong')}
${assert(`(SELECT owner_id FROM ${pageSql(null, 50, 'B/')}) = '${uid(U1)}'`, 'owner_id column wrong')}
${assert(`(SELECT owner_id FROM ${pageSql(null, 50, 'a/1')}) = '${uid(U2)}'`, 'owner_id must fall back to the legacy owner column')}
${assert(`(SELECT created_at FROM ${pageSql(null, 50, 'a/2')}) < now() - interval '1 day'`, 'created_at column wrong')}
${assert(`(SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = 'public.storage_objects_page(text,text,integer,text)'::regprocedure AND false) IS NULL`, 'unreachable')}
${assert(`(SELECT proargnames FROM pg_proc WHERE oid = 'public.storage_objects_page(text,text,integer,text)'::regprocedure) = ARRAY['p_bucket','p_after','p_limit','p_prefix','name','size','created_at','owner_id','mimetype']`, 'column list of storage_objects_page changed')}
${asPostgres}`

const deniedTo = (role, call, label) => `RESET ROLE; SET ROLE ${role}; SELECT set_config('request.jwt.claims', '{"role":"${role}"}', false);
DO $x$ BEGIN PERFORM ${call}; RAISE EXCEPTION '${label} callable by ${role}'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $x$; ${asPostgres}`
const grantChecks = `
${['anon', 'authenticated'].map((r) => `${deniedTo(r, `* FROM public.storage_objects_page('pg', NULL, 1, NULL)`.replace('* FROM', '1 FROM'), 'storage_objects_page')}`).join('\n')}
${['anon', 'authenticated'].map((r) => `${deniedTo(r, `public.storage_objects_count('pg', NULL)`, 'storage_objects_count')}`).join('\n')}
${assert(`has_function_privilege('service_role', 'public.storage_objects_page(text,text,integer,text)', 'EXECUTE') AND has_function_privilege('service_role', 'public.storage_objects_count(text,text)', 'EXECUTE')`, 'service_role lost EXECUTE')}
${assert(`NOT has_function_privilege('anon', 'public.storage_objects_page(text,text,integer,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.storage_objects_page(text,text,integer,text)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.storage_objects_count(text,text)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.storage_objects_count(text,text)', 'EXECUTE')`, 'a paging RPC is open to a session role')}
${assert(`(SELECT bool_and(p.prosecdef AND coalesce(p.proconfig::text LIKE '%search_path=public, pg_temp%', false)) FROM pg_proc p WHERE p.proname IN ('storage_objects_page', 'storage_objects_count') AND p.pronamespace = 'public'::regnamespace)`, 'paging RPCs must be SECURITY DEFINER with a pinned search_path')}
${assert(`NOT has_function_privilege('anon', 'public.photo_thumb_original_owned_by_caller(text)', 'EXECUTE') AND has_function_privilege('authenticated', 'public.photo_thumb_original_owned_by_caller(text)', 'EXECUTE')`, 'photo_thumb_original_owned_by_caller is open to anon or closed to authenticated')}
${assert(`(SELECT p.prosecdef AND coalesce(p.proconfig::text LIKE '%search_path=public, pg_temp%', false) FROM pg_proc p WHERE p.oid = 'public.photo_thumb_original_owned_by_caller(text)'::regprocedure)`, 'photo_thumb_original_owned_by_caller must be SECURITY DEFINER with a pinned search_path')}
${assert(`(SELECT proacl::text FROM pg_proc WHERE oid = 'public.get_orphan_storage_paths(integer)'::regprocedure) = (SELECT acl FROM public._old_attrs)`, 'orphan function grants changed')}
${assert(`(SELECT p.prosecdef AND p.proconfig::text = o.config AND p.prorettype::text = o.rettype AND p.proargtypes::text = o.argtypes AND p.proargnames::text IS NOT DISTINCT FROM o.argnames AND p.provolatile = o.provolatile AND p.proparallel = o.proparallel AND p.proretset = o.proretset AND p.prolang::text = o.lang AND p.proowner::regrole::text = o.owner AND p.proleakproof = o.proleakproof AND p.pronargdefaults = o.pronargdefaults FROM pg_proc p, public._old_attrs o WHERE p.oid = 'public.get_orphan_storage_paths(integer)'::regprocedure)`, 'a non-body attribute of get_orphan_storage_paths changed')}`

// ---- orphan rule -----------------------------------------------------------------------------------------------------------------
const orphanChecks = `${asService}
${assert(`(SELECT array_agg(name ORDER BY name) FROM public.get_orphan_storage_paths(100)) = ARRAY[${EXPECT_ORPHANS.map(q).join(', ')}]`, 'orphan list is not exactly the unreferenced originals and their thumbnails (a thumbnail follows its original)')}
${assert(`NOT EXISTS (SELECT 1 FROM public.get_orphan_storage_paths(100) WHERE name IN (${[T.k1t, T.k5t, T.k7t].map(q).join(', ')}))`, 'a thumbnail of a referenced original (or inside the grace) was listed as an orphan')}
${assert(`EXISTS (SELECT 1 FROM public.get_orphan_storage_paths(100) WHERE name = ${q(T.k3t)})`, 'a thumbnail whose original is gone must be an orphan')}
${asPostgres}`

const check = [policyChecks, noUpdateDelete, catalogChecks, walk, pageOther, grantChecks, orphanChecks].join('\n')

const inPolicy = (name, from, to, label) => {
  const i = payload.indexOf(`CREATE POLICY ${name} ON storage.objects`)
  if (i < 0) throw new Error(`control ${label}: policy ${name} not found`)
  const j = payload.indexOf(');', i)
  const text = payload.slice(i, j + 2)
  const parts = text.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 70)}`)
  return payload.slice(0, i) + parts.join(to) + payload.slice(j + 2)
}
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 70)}`)
  return parts.join(to)
}

// ---- #2193 additions (tests only; the migration is unchanged) -----------------------------------------------------------------------
// Each new check below passes on the real migration (its own `item…` arm) and has a CONTROL arm that breaks exactly one rule.
const refusedIn = (n, bucket, name, why) => `${asAuth(n)} DO $x$ BEGIN INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES (${q(bucket)}, ${q(name)}, ${q(uid(n))}); RAISE EXCEPTION 'not refused: ${why}';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $x$; ${asPostgres}`
const policyCol = (policy, col) => `(SELECT ${col} FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = '${policy}')`

// item 33 (was N): the bucket_id = 'photos' conjunct of BOTH insert policies. A thumbnail of a photos original is offered to bucket 'other'.
const bucketChecks = `
${refusedIn(U1, 'other', 'sound/u1/in-other.jpg', '#2193 item 33 base: an original insert into another bucket')}
${refusedIn(U1, 'other', `${P.own}.thumb.jpg`, '#2193 item 33 thumb: a thumbnail insert into another bucket')}`

// items 34, 35: the base policy is TO authenticated (the thumbnail policy's role is asserted by catalogChecks); the thumbnail policy keeps its
// `name LIKE '%.thumb.jpg'` conjunct. That conjunct is BEHAVIOURALLY redundant (the base policy already admits every non-thumbnail name), so it is
// observed in the deparsed policy text, not through an insert.
const roleChecks = `
${assert(`${policyCol('photos_authenticated_insert', 'roles')} = '{authenticated}'`, '#2193 item 34: photos_authenticated_insert is not TO authenticated')}
${assert(`strpos(${policyCol('photos_thumb_insert', 'with_check')}, 'name ~~ ''%.thumb.jpg''') > 0`, '#2193 item 35: photos_thumb_insert lost its name LIKE thumb.jpg conjunct')}`

// item 36: the upper clamp of storage_objects_page needs more than 1000 rows to be visible (the 'pg' bucket holds 30)
const bigSetup = `INSERT INTO storage.objects (bucket_id, name, metadata) SELECT 'big', 'k/' || lpad(g::text, 5, '0'), '{"size": 1}'::jsonb FROM generate_series(1, 1100) g;`
const bigCheck = `${asService}
${assert(`(SELECT count(*) FROM public.storage_objects_page('big', NULL, 100000, NULL)) = 1000`, '#2193 item 36: a huge limit is not clamped to 1000')}
${assert(`(SELECT count(*) FROM public.storage_objects_page('big', NULL, NULL, NULL)) = 1000`, '#2193 item 36: a NULL limit does not default to 1000')}
${assert(`(SELECT count(*) FROM public.storage_objects_page('big', NULL, 5, NULL)) = 5`, '#2193 item 36: a small limit is not honoured')}
${asPostgres}`

// item 37: the page function's own bucket filter (the count function's has its own control)
const bucketIsolationCheck = `${asService}
${assert(`(SELECT count(*) FROM public.storage_objects_page('other', NULL, 10, NULL)) = 1`, '#2193 item 37: the page ignores the bucket')}
${asPostgres}`

// item 40 (was A / N): get_orphan_storage_paths after the thumbnail rewrite: size-not-null, ORDER BY size DESC, LIMIT clamp.
// Own arm setup: two unreferenced originals of known sizes (the seed orphans are all 1000) and a folder placeholder (metadata NULL).
const ORD = { big: 'th/s-big.jpg', mid: 'th/s-mid.jpg' }
const orphanOrderSetup = `INSERT INTO storage.objects (bucket_id, name, owner_id, owner, metadata, created_at) VALUES
  ('photos', ${q(ORD.big)}, NULL, NULL, '{"size": 9000}'::jsonb, ${OLD}),
  ('photos', ${q(ORD.mid)}, NULL, NULL, '{"size": 5000}'::jsonb, ${OLD}),
  ('photos', 'th/.emptyFolderPlaceholder', NULL, NULL, NULL, ${OLD});`
const orphanOrderChecks = `${asService}
${assert(`NOT EXISTS (SELECT 1 FROM public.get_orphan_storage_paths(100) WHERE name LIKE '%emptyFolderPlaceholder')`, '#2193 item 40: a folder placeholder (no size) is listed as an orphan')}
${assert(`(SELECT (array_agg(name ORDER BY ord))[1:2] FROM public.get_orphan_storage_paths(100) WITH ORDINALITY AS t(name, size_bytes, created_at, folder, ord)) = ARRAY[${q(ORD.big)}, ${q(ORD.mid)}]`, '#2193 item 40: orphans are not listed biggest first')}
${assert(`(SELECT count(*) FROM public.get_orphan_storage_paths(2)) = 2`, '#2193 item 40: limit_n 2 does not limit to two rows')}
${assert(`(SELECT count(*) FROM public.get_orphan_storage_paths(0)) = 1`, '#2193 item 40: limit_n 0 must still return one row (GREATEST)')}
${assert(`(SELECT count(*) FROM public.get_orphan_storage_paths(NULL)) = 5`, '#2193 item 40: a NULL limit does not fall back to the default')}
${asPostgres}`

// item 41: each disjunct of the helper's ledger test on its own. ret3 is a CLAIMED original whose claim PREDATES the object (so only the
// state = 'claimed' disjunct blocks it); retRemoved (policy world) has removed_at in the future (only the created_at <= removed_at disjunct blocks it).
const ret3 = 'sound/u1/ret3.jpg'
const ledgerSetup = `INSERT INTO storage.objects (bucket_id, name, owner_id, owner, metadata, created_at) VALUES ('photos', ${q(ret3)}, ${q(uid(U1))}, NULL, '{"size": 1000}'::jsonb, now());
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, claimed_at, removed_at) VALUES ('photos', ${q(ret3)}, 'retention', 'claimed', now() - interval '1 hour', NULL);`
const claimedOnly = refused(U1, `${ret3}.thumb.jpg`, '#2193 item 41: thumbnail on a claimed original whose claim predates the object')
const removedOnly = refused(U1, `${P.retRemoved}.thumb.jpg`, '#2193 item 41: thumbnail on an original whose removal is recorded')
const ledgerChecks = `${claimedOnly} ${removedOnly} ${allowed(U1, `${P.retNew}.thumb.jpg`)}`
const LEDGER_TEST = "(sr.state = 'claimed' OR o.created_at <= coalesce(sr.removed_at, sr.claimed_at))"

// item 42 (was N): the ownership helper stays executable by authenticated (every uploader) and service_role
const helperGrantChecks = `
${assert(`has_function_privilege('service_role', 'public.photo_thumb_original_owned_by_caller(text)', 'EXECUTE')`, '#2193 item 42: service_role lost EXECUTE on the ownership helper')}
${assert(`has_function_privilege('authenticated', 'public.photo_thumb_original_owned_by_caller(text)', 'EXECUTE')`, '#2193 item 42: authenticated lost EXECUTE on the ownership helper')}`

const PROD_SETUP = `DROP POLICY photos_authenticated_insert ON storage.objects; DROP POLICY photos_public_select ON storage.objects;
        CREATE POLICY "photos: authenticated upload" ON storage.objects FOR INSERT TO authenticated WITH CHECK ((SELECT public.is_active_user()) AND bucket_id = 'photos');
        CREATE POLICY "photos: owner or higher read" ON storage.objects FOR SELECT TO authenticated
          USING (bucket_id = 'photos' AND (auth.uid())::text = (storage.foldername(name))[1]);`

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'prod-shaped-world', expect: 'pass' },
    { name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' },
    // FIDELITY: no payload -> the world keeps the old policy and the old orphan function, so the gap must show.
    { name: 'pre-fix: a foreign thumbnail is admitted by the single old policy', payload: '', check: refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original'), expectError: 'not refused: foreign thumbnail' },
    { name: 'pre-fix: the orphan pre-filter lists thumbnails of referenced originals', payload: '', check: orphanChecks, expectError: 'orphan list is not exactly' },
    { name: 'pre-fix: the paging RPCs do not exist', payload: '', check: pageOther, expectError: 'storage_objects_page' },

    // PROD shape: the hand-made insert policy under its prod name, no photos_authenticated_insert / photos_public_select, and the narrow
    // authenticated SELECT ("photos: owner or higher read": own uid folder or admin roles - a guard sees none of their own photos).
    // The migration must drop the old name, and a thumbnail must still be admitted for the owner although the owner cannot SELECT the original.
    {
      name: 'prod-shaped-policies: old name dropped, owner admitted although SELECT hides the original, foreign / ghost / guard-movements refused',
      setup: `DROP POLICY photos_authenticated_insert ON storage.objects; DROP POLICY photos_public_select ON storage.objects;
        CREATE POLICY "photos: authenticated upload" ON storage.objects FOR INSERT TO authenticated WITH CHECK ((SELECT public.is_active_user()) AND bucket_id = 'photos');
        CREATE POLICY "photos: owner or higher read" ON storage.objects FOR SELECT TO authenticated
          USING (bucket_id = 'photos' AND (auth.uid())::text = (storage.foldername(name))[1]);`,
      check: `${assert(`NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'photos: authenticated upload')`, 'the prod insert policy survived')}
        ${asAuth(U1)} ${assert(`NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(P.own)})`, 'the fixture must hide the original from the owner')} ${asPostgres}
        ${allowed(U1, `${P.own}.thumb.jpg`)} ${allowed(U1, 'sound/u1/prod-new.jpg')}
        ${refused(U1, `${P.foreign}.thumb.jpg`, 'thumbnail on a foreign original')} ${refused(U1, 'sound/u1/ghost.jpg.thumb.jpg', 'thumbnail without an original')}
        ${refused(U1, `${P.gm}.thumb.jpg`, 'thumbnail under guard-movements/')} ${refused(U1, 'sound/u1/self.thumb.jpg', 'a name that only looks like a thumbnail')}`,
      expect: 'pass',
    },
    {
      name: 'pre-fix prod-shaped: the old prod policy admits a foreign thumbnail',
      payload: '',
      setup: `DROP POLICY photos_authenticated_insert ON storage.objects;
        CREATE POLICY "photos: authenticated upload" ON storage.objects FOR INSERT TO authenticated WITH CHECK ((SELECT public.is_active_user()) AND bucket_id = 'photos');`,
      check: refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original'),
      expectError: 'not refused: foreign thumbnail',
    },
    {
      name: 'CONTROL prod-shaped: the old prod policy is left in place by the migration (only photos_authenticated_insert replaced)',
      setup: `DROP POLICY photos_authenticated_insert ON storage.objects;
        CREATE POLICY "photos: authenticated upload" ON storage.objects FOR INSERT TO authenticated WITH CHECK ((SELECT public.is_active_user()) AND bucket_id = 'photos');`,
      payload: mutate(payload, 'DROP POLICY IF EXISTS "photos: authenticated upload" ON storage.objects;\n', '', 'prod-name'),
      check: refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original'),
      expectError: 'not refused: foreign thumbnail',
    },

    {
      name: 'CONTROL prod-shaped: the policy looks the original up inline (under the caller\'s own SELECT policy): the owner is no longer admitted',
      setup: PROD_SETUP,
      payload: inPolicy('photos_thumb_insert', "    AND (SELECT public.photo_thumb_original_owned_by_caller(name))\n", "    AND EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'photos' AND o.name = left(objects.name, -10) AND COALESCE(o.owner_id, o.owner::text) = (SELECT auth.uid())::text)\n", 'inline'),
      check: allowed(U1, `${P.own}.thumb.jpg`),
      expectError: 'new row violates row-level security',
    },

    // ===== controls =====================================================================================================
    {
      name: 'CONTROL R12-B1 the policy helper ignores the retirement ledger: a thumbnail for a claimed original is admitted',
      payload: mutate(payload, `       AND NOT EXISTS (
         SELECT 1 FROM public.storage_retirements sr
          WHERE sr.bucket_id = 'photos' AND sr.name = o.name
            AND (sr.state = 'claimed' OR o.created_at <= coalesce(sr.removed_at, sr.claimed_at))
       )
`, '', 'ledger'),
      check: refused(U1, `${P.retClaimed}.thumb.jpg`, 'thumbnail on an original claimed for retirement'),
      expectError: 'not refused: thumbnail on an original claimed for retirement',
    },
    {
      name: 'CONTROL R12-B1 the helper blocks on ANY ledger row (a re-used name stays blocked): the re-created original loses its thumbnail',
      payload: mutate(payload, "(sr.state = 'claimed' OR o.created_at <= coalesce(sr.removed_at, sr.claimed_at))", 'true', 'any-row'),
      check: allowed(U1, `${P.retNew}.thumb.jpg`),
      expectError: 'new row violates row-level security',
    },
    {
      name: 'CONTROL base policy admits thumbnail names again (the permissive OR): the owner check is bypassed',
      payload: mutate(payload, "    AND name NOT LIKE '%.thumb.jpg'\n  );", '  );', 'base-exclusion'),
      check: refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original'),
      expectError: 'not refused: foreign thumbnail',
    },
    {
      name: 'CONTROL thumbnail policy without the owner-of-original check',
      payload: mutate(payload, "       AND COALESCE(o.owner_id, o.owner::text) = (SELECT auth.uid())::text\n", '', 'owner-check'),
      check: refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original'),
      expectError: 'not refused: foreign thumbnail',
    },
    {
      name: 'CONTROL owner check ignores the legacy owner column (a NULL owner_id original can never get a thumbnail)',
      payload: mutate(payload, 'COALESCE(o.owner_id, o.owner::text) = (SELECT auth.uid())::text', 'o.owner_id = (SELECT auth.uid())::text', 'legacy-owner'),
      check: allowed(U1, `${P.legacy}.thumb.jpg`),
      expectError: 'new row violates row-level security',
    },
    {
      name: 'CONTROL owner check treats a service-role (NULL owner) original as anyone\'s',
      payload: mutate(payload, 'COALESCE(o.owner_id, o.owner::text) = (SELECT auth.uid())::text', 'COALESCE(o.owner_id, o.owner::text, (SELECT auth.uid())::text) = (SELECT auth.uid())::text', 'null-owner'),
      check: refused(U1, `${P.svc}.thumb.jpg`, 'thumbnail on a service-role original (no owner)'),
      expectError: 'not refused: thumbnail on a service-role original',
    },
    {
      name: 'CONTROL thumbnail policy without the original-owner check at all',
      payload: inPolicy('photos_thumb_insert', "    AND (SELECT public.photo_thumb_original_owned_by_caller(name))\n", '', 'exists'),
      check: refused(U1, 'sound/u1/ghost.jpg.thumb.jpg', 'thumbnail without an original'),
      expectError: 'not refused: thumbnail without an original',
    },
    {
      name: 'CONTROL the ownership lookup does not require the original to be in the photos bucket',
      payload: mutate(payload, "     WHERE o.bucket_id = 'photos'\n       AND o.name = left(p_thumb_name, -10)", "     WHERE o.name = left(p_thumb_name, -10)", 'lookup-bucket'),
      check: `${asPostgres} INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('other', 'sound/u1/elsewhere.jpg', '${uid(U1)}');
        ${refused(U1, 'sound/u1/elsewhere.jpg.thumb.jpg', 'thumbnail on an original that is not in photos')}`,
      expectError: 'not refused: thumbnail on an original that is not in photos',
    },
    {
      name: 'CONTROL the ownership lookup is open to anon (a definer lookup anyone can call)',
      inject: 'GRANT EXECUTE ON FUNCTION public.photo_thumb_original_owned_by_caller(text) TO anon;',
      check: grantChecks,
      expectError: 'photo_thumb_original_owned_by_caller is open to anon',
    },
    {
      name: 'CONTROL the ownership lookup loses its search_path pin',
      payload: mutate(payload, " STABLE SECURITY DEFINER\n SET search_path TO 'public', 'pg_temp'\nAS $function$\n  SELECT EXISTS (", ' STABLE SECURITY DEFINER\nAS $function$\n  SELECT EXISTS (', 'lookup-pin'),
      check: grantChecks,
      expectError: 'photo_thumb_original_owned_by_caller must be SECURITY DEFINER with a pinned search_path',
    },
    {
      name: 'CONTROL thumbnail policy without the thumbnail-of-a-thumbnail exclusion',
      payload: inPolicy('photos_thumb_insert', "    AND name NOT LIKE '%.thumb.jpg.thumb.jpg'\n", '', 'double'),
      check: `${allowed(U1, `${P.own}.thumb.jpg`)} ${refused(U1, `${P.own}.thumb.jpg.thumb.jpg`, 'thumbnail of a thumbnail')}`,
      expectError: 'not refused: thumbnail of a thumbnail',
    },
    {
      name: 'CONTROL thumbnail policy without the guard-movements exclusion',
      payload: inPolicy('photos_thumb_insert', "    AND name NOT LIKE 'guard-movements/%'\n", '', 'gm'),
      check: refused(U1, `${P.gm}.thumb.jpg`, 'thumbnail under guard-movements/'),
      expectError: 'not refused: thumbnail under guard-movements/',
    },
    {
      name: 'CONTROL thumbnail policy without the active-user conjunct',
      payload: inPolicy('photos_thumb_insert', "    (SELECT public.is_active_user())\n    AND bucket_id = 'photos'", "    bucket_id = 'photos'", 'active'),
      check: refused(INACTIVE, `${P.inactive}.thumb.jpg`, 'inactive user'),
      expectError: 'not refused: inactive user',
    },
    {
      name: 'CONTROL base policy without the active-user conjunct',
      payload: inPolicy('photos_authenticated_insert', "    (SELECT public.is_active_user())\n    AND bucket_id = 'photos'", "    bucket_id = 'photos'", 'base-active'),
      check: `${asAuth(INACTIVE)} DO $x$ BEGIN ${ins('sound/u3/new.jpg', uid(INACTIVE))} RAISE EXCEPTION 'not refused: inactive original'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $x$; ${asPostgres}`,
      expectError: 'not refused: inactive original',
    },
    {
      name: 'CONTROL thumbnail policy dropped: the base policy alone must refuse a thumbnail name (and a thumbnail by the owner then fails too)',
      inject: 'DROP POLICY photos_thumb_insert ON storage.objects;',
      check: `${refused(U2, `${P.own}.thumb.jpg`, 'foreign thumbnail on someone else original')} ${refused(U1, `${P.own}.thumb.jpg`, 'owner thumbnail while the thumbnail policy is dropped')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL a permissive UPDATE policy for authenticated appears: the no-update check goes red',
      inject: 'CREATE POLICY stray_update ON storage.objects FOR UPDATE TO authenticated USING (true) WITH CHECK (true);',
      check: noUpdateDelete,
      expectError: 'authenticated updated a thumbnail',
    },
    {
      name: 'CONTROL a permissive DELETE policy for authenticated appears: the no-delete check goes red',
      inject: 'CREATE POLICY stray_delete ON storage.objects FOR DELETE TO authenticated USING (true);',
      check: noUpdateDelete,
      expectError: 'authenticated deleted a thumbnail',
    },
    {
      name: 'CONTROL a stray photos insert policy appears: the catalog check goes red',
      inject: "CREATE POLICY stray_insert ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'photos');",
      check: catalogChecks,
      expectError: 'the photos policies are not exactly the three expected',
    },
    {
      name: 'CONTROL keyset comparison is >= (a row repeats on every page)',
      payload: mutate(payload, 'o.name COLLATE "C" > p_after COLLATE "C"', 'o.name COLLATE "C" >= p_after COLLATE "C"', 'keyset'),
      check: walk,
      expectError: 'paging does not terminate',
    },
    {
      name: 'CONTROL paging orders case-insensitively, not in C order',
      payload: mutate(mutate(payload, '   ORDER BY o.name COLLATE "C"\n   LIMIT LEAST', '   ORDER BY lower(o.name)\n   LIMIT LEAST', 'order'), 'o.name COLLATE "C" > p_after COLLATE "C"', 'lower(o.name) > lower(p_after)', 'order-cmp'),
      check: pageOther,
      expectError: 'keyset after B/1.jpg is wrong',
    },
    {
      name: 'CONTROL prefix is a LIKE pattern (the underscore matches any character)',
      payload: mutate(payload, '     AND (p_prefix IS NULL OR left(o.name, length(p_prefix)) = p_prefix)\n   ORDER BY', "     AND (p_prefix IS NULL OR o.name LIKE p_prefix || '%')\n   ORDER BY", 'prefix'),
      check: pageOther,
      expectError: 'must be literal',
    },
    {
      name: 'CONTROL limit is not clamped below',
      payload: mutate(payload, 'LIMIT LEAST(1000, GREATEST(1, COALESCE(p_limit, 1000)))', 'LIMIT LEAST(1000, COALESCE(p_limit, 1000))', 'clamp'),
      check: pageOther,
      expectError: 'must clamp to 1',
    },
    {
      name: 'CONTROL count ignores the bucket',
      payload: mutate(payload, "   WHERE o.bucket_id = p_bucket\n     AND (p_prefix IS NULL OR left(o.name, length(p_prefix)) = p_prefix);", '   WHERE (p_prefix IS NULL OR left(o.name, length(p_prefix)) = p_prefix);', 'count-bucket'),
      check: pageOther,
      expectError: 'prefix count wrong',
    },
    {
      name: 'CONTROL paging RPC opened to authenticated',
      inject: 'GRANT EXECUTE ON FUNCTION public.storage_objects_page(text, text, integer, text) TO authenticated;',
      check: grantChecks,
      expectError: 'storage_objects_page callable by authenticated',
    },
    {
      name: 'CONTROL count RPC opened to anon',
      inject: 'GRANT EXECUTE ON FUNCTION public.storage_objects_count(text, text) TO anon;',
      check: grantChecks,
      expectError: 'storage_objects_count callable by anon',
    },
    {
      name: 'CONTROL paging RPC loses its search_path pin',
      payload: mutate(payload, " STABLE SECURITY DEFINER\n SET search_path TO 'public', 'pg_temp'\nAS $function$\n  SELECT o.name,", ' STABLE SECURITY DEFINER\nAS $function$\n  SELECT o.name,', 'pin'),
      check: grantChecks,
      expectError: 'SECURITY DEFINER with a pinned search_path',
    },
    {
      name: 'CONTROL orphan function without the thumbnail join: a thumbnail of a referenced original is listed',
      payload: mutate(mutate(payload, "  LEFT JOIN referenced rt ON o.name LIKE '%.thumb.jpg' AND rt.path = left(o.name, -10)\n", '', 'rt-join'), '    AND rt.path IS NULL\n', '', 'rt-where'),
      check: orphanChecks,
      expectError: 'orphan list is not exactly',
    },
    {
      name: 'CONTROL orphan function treats every thumbnail as referenced (a thumbnail whose original is gone is never cleaned)',
      payload: mutate(payload, "LEFT JOIN referenced rt ON o.name LIKE '%.thumb.jpg' AND rt.path = left(o.name, -10)", "LEFT JOIN referenced rt ON o.name LIKE '%.thumb.jpg' AND true", 'rt-always'),
      check: orphanChecks,
      expectError: 'orphan list is not exactly',
    },
    {
      name: 'CONTROL orphan function loses the decode (an encoded reference no longer protects the thumbnail pair)',
      payload: mutate(payload, '    UNION SELECT public.url_percent_decode(path) FROM referenced_raw WHERE position(\'%\' IN path) > 0\n', '', 'decode'),
      check: orphanChecks,
      expectError: 'orphan list is not exactly',
    },
    {
      name: 'CONTROL orphan function reopened to authenticated',
      inject: 'GRANT EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO authenticated;',
      check: grantChecks,
      expectError: 'orphan function grants changed',
    },

    // ===== #2193 controls (tests only; the migration is unchanged) =========================================================
    // item 33 (was N): the bucket_id = 'photos' conjunct of each insert policy
    { name: 'item33-insert-into-another-bucket-refused', check: bucketChecks, expect: 'pass' },
    {
      name: 'CONTROL item33 base policy without the bucket conjunct: an original lands in another bucket',
      payload: inPolicy('photos_authenticated_insert', "    AND bucket_id = 'photos'\n", '', 'item33-base'),
      check: bucketChecks,
      expectError: 'not refused: #2193 item 33 base',
    },
    {
      name: 'CONTROL item33 thumbnail policy without the bucket conjunct: a thumbnail lands in another bucket',
      payload: inPolicy('photos_thumb_insert', "    AND bucket_id = 'photos'\n", '', 'item33-thumb'),
      check: bucketChecks,
      expectError: 'not refused: #2193 item 33 thumb',
    },
    // items 34, 35: policy role and the thumbnail-name conjunct (catalog level)
    { name: 'item34-35-policy-roles-and-thumb-name-conjunct', check: roleChecks, expect: 'pass' },
    {
      name: 'CONTROL item34 base policy widened from TO authenticated to TO public',
      payload: inPolicy('photos_authenticated_insert', 'FOR INSERT TO authenticated', 'FOR INSERT TO public', 'item34-base'),
      check: roleChecks,
      expectError: '#2193 item 34: photos_authenticated_insert is not TO authenticated',
    },
    {
      name: 'CONTROL item34 thumbnail policy widened from TO authenticated to TO public',
      payload: inPolicy('photos_thumb_insert', 'FOR INSERT TO authenticated', 'FOR INSERT TO public', 'item34-thumb'),
      check: catalogChecks,
      expectError: 'photos_thumb_insert is not TO authenticated',
    },
    {
      name: 'CONTROL item35 thumbnail policy without its name LIKE thumb.jpg conjunct',
      payload: inPolicy('photos_thumb_insert', "    AND name LIKE '%.thumb.jpg'\n", '', 'item35'),
      check: roleChecks,
      expectError: '#2193 item 35: photos_thumb_insert lost its name LIKE thumb.jpg conjunct',
    },
    // item 36: storage_objects_page upper clamp (needs > 1000 rows)
    { name: 'item36-page-upper-clamp', setup: bigSetup, check: bigCheck, expect: 'pass' },
    {
      name: 'CONTROL item36 paging limit has no upper clamp',
      setup: bigSetup,
      payload: mutate(payload, 'LIMIT LEAST(1000, GREATEST(1, COALESCE(p_limit, 1000)))', 'LIMIT GREATEST(1, COALESCE(p_limit, 1000))', 'item36'),
      check: bigCheck,
      expectError: '#2193 item 36: a huge limit is not clamped to 1000',
    },
    // item 37: page bucket filter and the first-page p_after IS NULL branch
    { name: 'item37-page-bucket-isolation', check: bucketIsolationCheck, expect: 'pass' },
    {
      name: 'CONTROL item37 page ignores the bucket',
      payload: mutate(payload, "   WHERE o.bucket_id = p_bucket\n     AND (p_after IS NULL OR", '   WHERE (p_after IS NULL OR', 'item37-bucket'),
      check: bucketIsolationCheck,
      expectError: '#2193 item 37: the page ignores the bucket',
    },
    {
      name: 'CONTROL item37 first page has no p_after IS NULL branch (a NULL cursor compares to nothing)',
      payload: mutate(payload, '(p_after IS NULL OR o.name COLLATE "C" > p_after COLLATE "C")', '(o.name COLLATE "C" > p_after COLLATE "C")', 'item37-first-page'),
      check: pageOther,
      expectError: 'first page is not the 3 smallest names',
    },
    // item 38: owner_id fallback to the legacy owner column, mimetype and size columns
    {
      name: 'CONTROL item38 page owner_id has no fallback to the legacy owner column',
      payload: mutate(payload, "         COALESCE(o.owner_id, o.owner::text),\n         o.metadata->>'mimetype'", "         o.owner_id,\n         o.metadata->>'mimetype'", 'item38-owner'),
      check: pageOther,
      expectError: 'owner_id must fall back to the legacy owner column',
    },
    {
      name: 'CONTROL item38 page mimetype column is null',
      payload: mutate(payload, "         o.metadata->>'mimetype'\n", "         NULL::text\n", 'item38-mime'),
      check: pageOther,
      expectError: 'size / mimetype columns wrong',
    },
    {
      name: 'CONTROL item38 page size column is null',
      payload: mutate(payload, "SELECT o.name,\n         (o.metadata->>'size')::bigint,\n", "SELECT o.name,\n         NULL::bigint,\n", 'item38-size'),
      check: pageOther,
      expectError: 'size / mimetype columns wrong',
    },
    // item 39: count prefix filter
    {
      name: 'CONTROL item39 count ignores the prefix',
      payload: mutate(payload, "     AND (p_prefix IS NULL OR left(o.name, length(p_prefix)) = p_prefix);", ';', 'item39'),
      check: pageOther,
      expectError: 'prefix count wrong',
    },
    // item 40: orphan function grace, size-not-null, ORDER BY size DESC, LIMIT clamp (after the thumbnail rewrite)
    {
      name: 'CONTROL item40 orphan function without the 8-day grace',
      payload: mutate(payload, "AND o.created_at < now() - INTERVAL '8 days'", 'AND true', 'item40-grace'),
      check: orphanChecks,
      expectError: 'orphan list is not exactly',
    },
    { name: 'item40-orphan-size-order-limit', setup: orphanOrderSetup, check: orphanOrderChecks, expect: 'pass' },
    {
      name: 'CONTROL item40 orphan function lists an object with no size (folder placeholder)',
      setup: orphanOrderSetup,
      payload: mutate(payload, "    AND o.metadata->>'size' IS NOT NULL\n", '', 'item40-size'),
      check: orphanOrderChecks,
      expectError: '#2193 item 40: a folder placeholder (no size) is listed as an orphan',
    },
    {
      name: 'CONTROL item40 orphan function lists smallest first',
      setup: orphanOrderSetup,
      payload: mutate(payload, "ORDER BY (o.metadata->>'size')::bigint DESC", "ORDER BY (o.metadata->>'size')::bigint ASC", 'item40-order'),
      check: orphanOrderChecks,
      expectError: '#2193 item 40: orphans are not listed biggest first',
    },
    {
      name: 'CONTROL item40 orphan function ignores limit_n',
      setup: orphanOrderSetup,
      payload: mutate(payload, 'LIMIT GREATEST(1, COALESCE(limit_n, 5000))', 'LIMIT 5000', 'item40-limit'),
      check: orphanOrderChecks,
      expectError: '#2193 item 40: limit_n 2 does not limit to two rows',
    },
    {
      name: 'CONTROL item40 orphan function has no GREATEST(1, ...) floor on limit_n',
      setup: orphanOrderSetup,
      payload: mutate(payload, 'LIMIT GREATEST(1, COALESCE(limit_n, 5000))', 'LIMIT COALESCE(limit_n, 5000)', 'item40-floor'),
      check: orphanOrderChecks,
      expectError: '#2193 item 40: limit_n 0 must still return one row',
    },
    {
      name: 'CONTROL item40 orphan function has no default for a NULL limit_n',
      setup: orphanOrderSetup,
      payload: mutate(payload, 'LIMIT GREATEST(1, COALESCE(limit_n, 5000))', 'LIMIT GREATEST(1, COALESCE(limit_n, 1))', 'item40-default'),
      check: orphanOrderChecks,
      expectError: '#2193 item 40: a NULL limit does not fall back to the default',
    },
    // item 41: the ledger test's two disjuncts, each alone
    { name: 'item41-ledger-disjuncts', setup: ledgerSetup, check: ledgerChecks, expect: 'pass' },
    {
      name: 'CONTROL item41 helper without the state = claimed disjunct (a claim older than the object no longer blocks)',
      setup: ledgerSetup,
      payload: mutate(payload, LEDGER_TEST, "(o.created_at <= coalesce(sr.removed_at, sr.claimed_at))", 'item41-state'),
      check: ledgerChecks,
      expectError: 'not refused: #2193 item 41: thumbnail on a claimed original whose claim predates the object',
    },
    {
      name: 'CONTROL item41 helper without the created_at <= removed_at disjunct (a recorded removal no longer blocks)',
      setup: ledgerSetup,
      payload: mutate(payload, LEDGER_TEST, "(sr.state = 'claimed')", 'item41-time'),
      check: ledgerChecks,
      expectError: 'not refused: #2193 item 41: thumbnail on an original whose removal is recorded',
    },
    // item 42 (was N): the ownership helper's grants to authenticated and service_role
    { name: 'item42-helper-grants', check: helperGrantChecks, expect: 'pass' },
    {
      name: 'CONTROL item42 helper EXECUTE revoked from authenticated (the grant assertion)',
      inject: 'REVOKE EXECUTE ON FUNCTION public.photo_thumb_original_owned_by_caller(text) FROM authenticated;',
      check: helperGrantChecks,
      expectError: '#2193 item 42: authenticated lost EXECUTE on the ownership helper',
    },
    {
      name: 'CONTROL item42 helper EXECUTE revoked from authenticated (every uploader is locked out of thumbnails)',
      inject: 'REVOKE EXECUTE ON FUNCTION public.photo_thumb_original_owned_by_caller(text) FROM authenticated;',
      check: allowed(U1, `${P.own}.thumb.jpg`),
      expectError: 'permission denied for function photo_thumb_original_owned_by_caller',
    },
    {
      name: 'CONTROL item42 helper EXECUTE revoked from service_role',
      inject: 'REVOKE EXECUTE ON FUNCTION public.photo_thumb_original_owned_by_caller(text) FROM service_role;',
      check: helperGrantChecks,
      expectError: '#2193 item 42: service_role lost EXECUTE on the ownership helper',
    },
    {
      name: 'CONTROL item42 helper EXECUTE granted to PUBLIC',
      inject: 'GRANT EXECUTE ON FUNCTION public.photo_thumb_original_owned_by_caller(text) TO PUBLIC;',
      check: grantChecks,
      expectError: 'photo_thumb_original_owned_by_caller is open to anon',
    },
  ],
}
