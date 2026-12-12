// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261019122100_movement_documents_private (PR #1533 part A, plan rev 3.1): guard-movement attachments move to the PRIVATE bucket
// `movement-documents`. Proved here against a stub world that already carries part R (its real migration is applied in the fixture):
//   1. BUCKET POLICIES on storage.objects: an active admin-tier / supervisor user may insert only into their OWN uid segment of
//      guard-movements/<slot>/<uid>/<file> or ias/<uid>/<file>; everybody else (foreign uid, wrong depth, wrong prefix, SA, guard, inactive,
//      anon) is denied; NO SELECT / UPDATE / DELETE for a session role; exactly one policy names the bucket; the bucket is private, 10 MB.
//   2. FORGED REFERENCES (enforce_movement_attachment_ref on guard_movement_reports, leave_3rd_day_status, ias_records): authenticated direct
//      INSERT/UPDATE with a foreign key, a moved (ownerless) object's key, a foreign legacy URL, a bare key; own key ok; unchanged ok; array
//      element ok / foreign denied; admin denied; legacy setting 'false' (or absent) refuses legacy URLs; service_role and no claim pass.
//   3. PARENT BINDING of leave_3rd_day_status: supervisor / SA / admin re-parent denied (also a child holding a migrated object), the denied
//      attempt leaves the row alone, an unchanged parent and other columns are fine, service_role may repair.
//   4. ORPHANS: get_orphan_movement_document_paths is private-raw-only plus legacy raw-and-decoded; a literal %41 key through
//      copy -> CAS -> orphan query -> R's claim; service_role only.
//   5. movement_attachment_cas: in-function allowlist == the registry columns of the three tables (arrays too), conflict returns false,
//      the new value must be a movement-documents reference, R's retirement trigger still fires; one audit row per rewritten row with
//      updated_at / edited_by unchanged.
//   6. grants, attributes, trigger coverage / registry parity, idempotent re-run.
// CONTROLS: the same arms with the ownership check, the owner-null rule, the legacy switch, the role gate, the parent guard, the policy's uid
// segment, the raw-only rule, the CAS allowlist... broken, each of which must go red.
// #2193 (PR B) added one control per rule for items 43-56 (arms tagged `#2193 item <n>`). Four rules are redundant in the migration: removing
// them changes no observable result (each was probed on 2026-11-17: the mutated migration still passed every check, "NO ERROR RAISED"), so they
// carry no control:
//   #2193 item 47: NULL uid in movement_document_ref_owned_by not controlled because `COALESCE(owner, ...) = p_uid::text` is NULL for a NULL uid, so
//     the private path finds no row and the legacy path's bool_and is false anyway; the explicit `p_uid IS NULL` is defence in depth. Still asserted.
//   #2193 item 49: skipping empty refs (`CONTINUE WHEN v_ref = ''`) not controlled because the helper already returns true for the empty kind.
//   #2193 item 53: `p_new IS NULL` in movement_attachment_cas not controlled because movement_ref_parse(NULL) is 'empty', which the 'private'
//     test refuses with the same 22023 error. Old NULL and the private-parse rule have their own controls.
//   #2193 item 46: the stand-alone `v_path !~ '//'` test not controlled because the dot / empty-segment regex already matches '//' (an empty
//     segment). It is controlled together with that regex (arms "admit a double slash", private and legacy), which narrows the regex first.
import fs from 'node:fs'
import { slice, asService, asAuth, asPostgres, assert, id } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261019122100_movement_documents_private.sql'
const R_MIG = 'supabase/migrations/20261019121900_storage_retirements.sql'
const DECODE_MIG = 'supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const rPayload = fs.readFileSync(R_MIG, 'utf8')
const decodeFn = slice(DECODE_MIG, 'CREATE OR REPLACE FUNCTION public.url_percent_decode', 'GRANT EXECUTE ON FUNCTION public.url_percent_decode')
const orphanSrc = fs.readFileSync(DECODE_MIG, 'utf8')
const orphanBody = orphanSrc.slice(orphanSrc.indexOf('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths'), orphanSrc.indexOf('-- Restate the grants'))

// ---- the 46 arms -> stub tables (the three movement tables get uuid ids) -----------------------------------------------------------------
const QUOTED = `'(?:[^']|'')*'`
const cols = new Map()
for (const m of orphanBody.matchAll(new RegExp(`regexp_replace\\(\\s*([a-z_][a-z0-9_]*)\\s*,\\s*${QUOTED}\\s*,\\s*${QUOTED}\\s*\\)\\s*(?:AS\\s+[a-z_]+\\s+)?FROM\\s+public\\.([a-z_][a-z0-9_]*)`, 'gi'))) cols.set(`${m[2]}.${m[1]}`, 'text')
for (const m of orphanBody.matchAll(/unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+u\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi)) cols.set(`${m[2]}.${m[1]}`, 'text[]')
if (cols.size !== 46) throw new Error(`fixture expected 46 referenced columns, parsed ${cols.size}`)
const MOVEMENT_TABLES = ['guard_movement_reports', 'leave_3rd_day_status', 'ias_records']
const tables = [...new Set([...cols.keys()].map((k) => k.split('.')[0]))]
const stubs = tables.filter((t) => !MOVEMENT_TABLES.includes(t)).map((t) => `CREATE TABLE public.${t} (id bigserial PRIMARY KEY, note text, updated_at timestamptz NOT NULL DEFAULT now());`).join('\n')
const mvStubs = MOVEMENT_TABLES.map((t) => `CREATE TABLE public.${t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text, submitted_by uuid, edited_by uuid, updated_at timestamptz NOT NULL DEFAULT now()${t === 'leave_3rd_day_status' ? ', parent_movement_id uuid' : ''});`).join('\n')
const alters = [...cols].map(([k, ty]) => { const [t, c] = k.split('.'); return `ALTER TABLE public.${t} ADD COLUMN ${c} ${ty};` }).join('\n')
const mvCols = [...cols].filter(([k]) => MOVEMENT_TABLES.includes(k.split('.')[0])).map(([k, ty]) => ({ tbl: k.split('.')[0], col: k.split('.')[1], kind: ty === 'text[]' ? 'array' : 'scalar' }))
if (mvCols.length !== 22) throw new Error(`expected 22 movement columns, parsed ${mvCols.length}`)
const expectedPairs = mvCols.map((c) => `('${c.tbl}', '${c.col}', '${c.kind}')`).join(', ')

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const uid = (n) => id(n)
const SUP1 = 1, SUP2 = 2, ADM = 3, SA = 4, INACT = 5, GUARD = 6
const PHOTOS = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const url = (name) => PHOTOS + encodeURI(name)
const ref = (name) => `movement-documents/${name}`

// ---- objects ---------------------------------------------------------------------------------------------------------------------
const K = {
  own: `guard-movements/s1/${uid(SUP1)}/own.jpg`,                 // movement-documents, owner SUP1
  other: `guard-movements/s1/${uid(SUP2)}/other.jpg`,             // owner SUP2
  moved: `guard-movements/${uid(SUP2)}/moved.jpg`,                // owner NULL (a service-role copy from the move script)
  pct: `guard-movements/s1/${uid(SUP1)}/a%41.jpg`,                // literal %41, owner SUP1
  look: `guard-movements/s1/${uid(SUP1)}/aA.jpg`,                 // the DECODED lookalike, owner SUP2
}
const L = {
  own: `guard-movements/${uid(SUP1)}/leg.jpg`,                    // photos, owner SUP1
  foreign: `guard-movements/${uid(SUP2)}/legf.jpg`,               // photos, owner SUP2
  svc: `guard-movements/${uid(SUP2)}/svc.jpg`,                    // photos, no owner
}
const I = {
  own: `ias/${uid(SUP1)}/own.pdf`,                                 // movement-documents, owner SUP1
  other: `ias/${uid(SUP2)}/other.pdf`,                             // owner SUP2
  moved: `discipline/ias_guard_explanation/${uid(SUP2)}/m.pdf`,    // owner NULL (moved IAS object keeps its source name)
}
const LG = {
  pctOwn: `guard-movements/${uid(SUP1)}/p%41.jpg`,                 // photos, owner SUP1, literal %41
  pctLook: `guard-movements/${uid(SUP1)}/pA.jpg`,                  // photos, owner SUP2: the DECODED lookalike
  iasOwn: `discipline/ias_guard_explanation/${uid(SUP1)}/l.pdf`,   // photos, owner SUP1
  nullA: `guard-movements/${uid(SUP1)}/n.jpg`,                     // photos, NO owner: reached through the raw name %6e.jpg, which does not exist
  rawB: `guard-movements/${uid(SUP1)}/%6f.jpg`,                    // photos, owner SUP1: the caller's own literal %6f name
  nullB: `guard-movements/${uid(SUP1)}/o.jpg`,                     // photos, NO owner: its decoded twin of rawB
}
const OLD = `now() - interval '30 days'`
const OR = {
  ref: 'guard-movements/s9/u/ref.jpg', orphan: 'guard-movements/s9/u/orphan.jpg', arr: 'guard-movements/s9/u/arr.jpg', leave: 'guard-movements/s9/u/leave.jpg',
  ias: 'ias/u/ias.pdf', legacy: 'guard-movements/s9/u/legacy.jpg', pct: 'guard-movements/s9/u/a%41.jpg', look: 'guard-movements/s9/u/aA.jpg', young: 'guard-movements/s9/u/young.jpg',
}
const obj = (bucket, name, owner, created = 'now()') =>
  `(${q(bucket)}, ${q(name)}, ${owner === null ? 'NULL' : q(uid(owner))}, '{"size": ${1000 + name.length}, "mimetype": "image/jpeg"}'::jsonb, ${created})`
const objects = [
  obj('movement-documents', K.own, SUP1), obj('movement-documents', K.other, SUP2), obj('movement-documents', K.moved, null),
  obj('movement-documents', K.pct, SUP1), obj('movement-documents', K.look, SUP2),
  obj('photos', L.own, SUP1), obj('photos', L.foreign, SUP2), obj('photos', L.svc, null),
  obj('movement-documents', I.own, SUP1), obj('movement-documents', I.other, SUP2), obj('movement-documents', I.moved, null),
  obj('photos', LG.pctOwn, SUP1), obj('photos', LG.pctLook, SUP2), obj('photos', LG.iasOwn, SUP1),
  obj('photos', LG.nullA, null), obj('photos', LG.rawB, SUP1), obj('photos', LG.nullB, null),
  ...Object.entries(OR).map(([k, n]) => obj('movement-documents', n, null, k === 'young' ? 'now()' : OLD)),
]

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'active', roles text[] NOT NULL DEFAULT '{}');
INSERT INTO public.profiles (id, status, roles) VALUES
  ('${uid(SUP1)}', 'active', '{supervisor}'), ('${uid(SUP2)}', 'active', '{supervisor}'), ('${uid(ADM)}', 'active', '{admin}'),
  ('${uid(SA)}', 'active', '{sa}'), ('${uid(INACT)}', 'inactive', '{supervisor}'), ('${uid(GUARD)}', 'active', '{guard}');
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active'); $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select coalesce((select roles && ARRAY['admin','super_admin','department_manager'] from public.profiles where id = (select auth.uid())), false); $$;
CREATE FUNCTION public.is_admin_or_supervisor() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select public.is_admin_tier() or coalesce((select roles && ARRAY['supervisor'] from public.profiles where id = (select auth.uid())), false); $$;
GRANT EXECUTE ON FUNCTION public.is_active_user(), public.is_admin_tier(), public.is_admin_or_supervisor() TO authenticated;

CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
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
-- the photos world as the replay leaves it (a public bucket): other buckets must never be affected by the new policy
CREATE POLICY photos_public_select ON storage.objects FOR SELECT TO anon, authenticated USING (bucket_id = 'photos');
INSERT INTO storage.buckets (id, name, public) VALUES ('photos', 'photos', true);

CREATE TABLE public.app_settings (key text PRIMARY KEY, value text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;   -- no policy: a session cannot read it, the DEFINER trigger can

${stubs}
${mvStubs}
${alters}
-- guard_movements audit stand-in (20260513000000: AFTER UPDATE, one row per UPDATE that changed a column, changed_by = auth.uid())
CREATE TABLE public.guard_movement_audit (movement_id uuid, op text, changed_by uuid, old_row jsonb, new_row jsonb, changed_fields text[]);
CREATE FUNCTION public.snapshot_guard_movement() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
DECLARE v_old jsonb := to_jsonb(OLD); v_new jsonb := to_jsonb(NEW); k text; d text[] := ARRAY[]::text[];
BEGIN
  FOR k IN SELECT jsonb_object_keys(v_new) LOOP IF (v_old -> k) IS DISTINCT FROM (v_new -> k) THEN d := d || k; END IF; END LOOP;
  IF cardinality(d) > 0 THEN INSERT INTO public.guard_movement_audit VALUES (NEW.id, 'update', auth.uid(), v_old, v_new, d); END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER trg_guard_movement_audit AFTER UPDATE ON public.guard_movement_reports FOR EACH ROW EXECUTE FUNCTION public.snapshot_guard_movement();
${decodeFn}
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
-- part R, verbatim (the registry, the retirement trigger on every registry table, the claim)
${rPayload}
INSERT INTO storage.objects (bucket_id, name, owner_id, metadata, created_at) VALUES
  ${objects.join(',\n  ')};
`

// ---- SQL helpers -----------------------------------------------------------------------------------------------------------------
const as = { sup1: asAuth(SUP1), sup2: asAuth(SUP2), adm: asAuth(ADM), sa: asAuth(SA), guard: asAuth(GUARD), inact: asAuth(INACT), svc: asService, pg: asPostgres }
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const refuses = (sql, code = '42501') => `DO $x$ BEGIN ${sql} RAISE EXCEPTION 'not refused'; EXCEPTION WHEN SQLSTATE '${code}' THEN NULL; END $x$;`
const insGm = (col, v) => `INSERT INTO public.guard_movement_reports (submitted_by, ${col}) VALUES ('${uid(SUP1)}', ${q(v)});`
const insGmArr = (vals) => `INSERT INTO public.guard_movement_reports (submitted_by, photo_urls) VALUES ('${uid(SUP1)}', ARRAY[${vals.map(q).join(', ')}]::text[]);`
const setting = (v) => `UPDATE public.app_settings SET value = ${q(v)} WHERE key = 'movement.legacy_public_refs';`
const insObj = (bucket, name) => `INSERT INTO storage.objects (bucket_id, name, metadata) VALUES (${q(bucket)}, ${q(name)}, '{"size": 10, "mimetype": "image/png"}'::jsonb);`
const GM = 'rbtd_proof_attachment_url'
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`

// ---- 1. bucket policies ----------------------------------------------------------------------------------------------------------
const policyChecks = `
-- allowed
${as.sup1} ${insObj('movement-documents', `guard-movements/slot/${uid(SUP1)}/n1.jpg`)}
${as.adm} ${insObj('movement-documents', `guard-movements/slot/${uid(ADM)}/n2.pdf`)}
${as.adm} ${insObj('movement-documents', `ias/${uid(ADM)}/n3.pdf`)}
${as.sup2} ${insObj('movement-documents', `ias/${uid(SUP2)}/n4.pdf`)}
-- denied: someone else's uid segment, wrong depth, wrong prefix, the uid in the wrong place
${as.sup1} ${refuses(insObj('movement-documents', `guard-movements/slot/${uid(SUP2)}/x.jpg`))}
${refuses(insObj('movement-documents', `guard-movements/${uid(SUP1)}/x.jpg`))}
${refuses(insObj('movement-documents', `guard-movements/a/b/${uid(SUP1)}/x.jpg`))}
${refuses(insObj('movement-documents', `guard-movements/slot/${uid(SUP1)}/deeper/x.jpg`))}
${refuses(insObj('movement-documents', `x/slot/${uid(SUP1)}/x.jpg`))}
${refuses(insObj('movement-documents', `${uid(SUP1)}/slot/x.jpg`))}
${refuses(insObj('movement-documents', `ias/${uid(SUP2)}/x.pdf`))}
${refuses(insObj('movement-documents', `ias/${uid(SUP1)}/deeper/x.pdf`))}
${refuses(insObj('movement-documents', `ias/${uid(SUP1)}`))}
-- denied: roles / status
${as.sa} ${refuses(insObj('movement-documents', `guard-movements/slot/${uid(SA)}/x.jpg`))}
${as.guard} ${refuses(insObj('movement-documents', `guard-movements/slot/${uid(GUARD)}/x.jpg`))}
${as.inact} ${refuses(insObj('movement-documents', `guard-movements/slot/${uid(INACT)}/x.jpg`))}
${asAnon} ${refuses(insObj('movement-documents', `guard-movements/slot/${uid(SUP1)}/x.jpg`))}
-- NO select / update / delete for a session role: the bucket is invisible to everyone, even to the owner of an object
${as.sup1}
${assert(`(SELECT count(*) FROM storage.objects WHERE bucket_id = 'movement-documents') = 0`, 'SELECT must see nothing in movement-documents')}
${assert(`(SELECT count(*) FROM storage.objects WHERE bucket_id = 'photos') = 9`, 'the photos bucket stays readable (public select policy untouched)')}
DO $d$ DECLARE n int; BEGIN
  DELETE FROM storage.objects WHERE bucket_id = 'movement-documents'; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'DELETE must touch nothing'; END IF;
  UPDATE storage.objects SET name = name || 'x' WHERE bucket_id = 'movement-documents'; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'UPDATE must touch nothing'; END IF;
END $d$;
${as.adm}
${assert(`(SELECT count(*) FROM storage.objects WHERE bucket_id = 'movement-documents') = 0`, 'admin SELECT must see nothing either')}
${as.pg}
${assert(`(SELECT count(*) FROM storage.objects WHERE bucket_id = 'movement-documents' AND name LIKE '%n1.jpg') = 1`, 'the allowed uploads landed')}
-- catalog: exactly one policy names the bucket, an INSERT; the bucket is private, 10 MB, the photos MIME list
${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND (coalesce(qual, '') || coalesce(with_check, '')) LIKE '%movement-documents%') = 1`, 'exactly one policy names movement-documents')}
${assert(`(SELECT cmd FROM pg_policies WHERE schemaname = 'storage' AND policyname = 'movement_documents_insert') = 'INSERT'`, 'the policy is an INSERT policy')}
${assert(`(SELECT public = false AND file_size_limit = 10485760 AND 'application/pdf' = ANY (allowed_mime_types) AND 'image/heic' = ANY (allowed_mime_types) AND NOT ('text/html' = ANY (allowed_mime_types)) FROM storage.buckets WHERE id = 'movement-documents')`, 'bucket private, 10 MB, photos MIME list')}
`

// ---- 2. forged references --------------------------------------------------------------------------------------------------------
const forgeChecks = `
${as.sup1}
-- own key: ok on all three tables, scalar and array
${insGm(GM, ref(K.own))}
${insGmArr([ref(K.own)])}
INSERT INTO public.leave_3rd_day_status (submitted_by, attachment_url) VALUES ('${uid(SUP1)}', ${q(ref(K.own))});
INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(ref(I.own))});
-- a foreign user's key, a moved (ownerless) object's key, a key that names nothing, a decoded lookalike owned by someone else: all denied
${refuses(insGm(GM, ref(K.other)))}
${refuses(insGm(GM, ref(K.moved)))}
${refuses(insGm(GM, ref('guard-movements/s1/nothing.jpg')))}
${refuses(insGm(GM, ref(K.look)))}
${refuses(`INSERT INTO public.leave_3rd_day_status (submitted_by, attachment_url) VALUES ('${uid(SUP1)}', ${q(ref(K.other))});`)}
${refuses(`INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(ref(I.moved))});`)}
${refuses(`INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(ref(I.other))});`)}
-- namespace per column: a guard-movements key in the IAS column and an ias/ key in a movement column are refused even for the owner
${refuses(`INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(ref(K.own))});`)}
${refuses(insGm(GM, ref(I.own)))}
${refuses(`INSERT INTO public.leave_3rd_day_status (submitted_by, attachment_url) VALUES ('${uid(SUP1)}', ${q(ref(I.own))});`)}
${refuses(insGm(GM, 'movement-documents/movement-documents/x.jpg'))}
${refuses(insGm(GM, ref(K.own) + ' '))}
${refuses(insGm(GM, ref(K.own) + '?x=1'))}
-- a literal %41 key is matched raw: the owner's reference works, the lookalike (decoded) does not
${insGm(GM, ref(K.pct))}
-- legacy public URLs: own object ok (setting is 'true'), a foreign object / a service copy denied, a bare key and junk denied
${insGm(GM, url(L.own))}
${refuses(insGm(GM, url(L.foreign)))}
${refuses(insGm(GM, url(L.svc)))}
${refuses(insGm(GM, L.own))}
${refuses(insGm(GM, 'https://example.com/photos/' + L.own))}
${refuses(insGm(GM, url('nothing/here.jpg')))}
-- empty strings reference nothing
${insGm(GM, '')}
-- array: a kept element plus a new own one is fine; a new foreign element is denied (inside an UPDATE as well)
${insGmArr([ref(K.own), ref(K.pct)])}
${refuses(insGmArr([ref(K.own), ref(K.other)]))}
${refuses(insGmArr([url(L.foreign)]))}
-- UPDATE: a NEW foreign value denied; the same value written again and an unrelated column pass even when the stored value is foreign
${as.pg}
INSERT INTO public.guard_movement_reports (id, submitted_by, ${GM}, photo_urls, note) VALUES ('${id(900)}', '${uid(SUP1)}', ${q(ref(K.other))}, ${arr([ref(K.other), ref(K.moved)])}, 'n');
${as.sup1}
UPDATE public.guard_movement_reports SET ${GM} = ${GM}, note = 'edited' WHERE id = '${id(900)}';
UPDATE public.guard_movement_reports SET photo_urls = photo_urls WHERE id = '${id(900)}';
UPDATE public.guard_movement_reports SET photo_urls = photo_urls || ${arr([ref(K.own)])} WHERE id = '${id(900)}';
${refuses(`UPDATE public.guard_movement_reports SET photo_urls = photo_urls || ${arr([ref(K.look)])} WHERE id = '${id(900)}';`)}
${refuses(`UPDATE public.guard_movement_reports SET ${GM} = ${q(ref(K.moved))} WHERE id = '${id(900)}';`)}
${refuses(`UPDATE public.guard_movement_reports SET ${GM} = ${q(url(L.foreign))} WHERE id = '${id(900)}';`)}
UPDATE public.guard_movement_reports SET ${GM} = NULL WHERE id = '${id(900)}';
${assert(`(SELECT ${GM} IS NULL FROM public.guard_movement_reports WHERE id = '${id(900)}')`, 'clearing a reference is always allowed')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE ${GM} = ${q(ref(K.other))} OR ${GM} = ${q(ref(K.moved))}) = 0`, 'no forged row landed')}
-- the other columns of the registry are covered too (every scalar column refuses a foreign key)
${mvCols.filter((c) => c.tbl === 'guard_movement_reports' && c.kind === 'scalar').map((c) => refuses(insGm(c.col, ref(K.other)))).join('\n')}
-- admins are NOT exempt
${as.adm}
${refuses(insGm(GM, ref(K.own)))}
${refuses(insGm(GM, ref(K.other)))}
${refuses(`INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(ADM)}', ${q(ref(I.other))});`)}
-- service_role and a missing claim pass on purpose (the IAS action uses the admin client after its own gate; the move script is the service role)
${as.svc}
${insGm(GM, ref(K.other))}
${insGm(GM, ref(K.moved))}
INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(ADM)}', ${q(ref('ias/' + uid(ADM) + '/new.pdf'))});
UPDATE public.ias_records SET guard_explanation_url = ${q(ref(I.other))} WHERE guard_explanation_url = ${q(ref(I.own))};
${as.pg}
${insGm(GM, ref(K.other))}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE ${GM} = ${q(ref(K.other))}) = 2`, 'service role and psql writes land')}
`

const legacyOffChecks = `
${as.pg} ${setting('false')}
${as.sup1}
-- with the switch off a legacy URL is refused even for the caller's own object; the private reference still works
${refuses(insGm(GM, url(L.own)))}
${refuses(insGmArr([url(L.own)]))}
${insGm(GM, ref(K.own))}
-- unchanged legacy values still pass an edit
${as.pg} INSERT INTO public.guard_movement_reports (id, submitted_by, ${GM}) VALUES ('${id(901)}', '${uid(SUP1)}', ${q(url(L.own))});
${as.sup1} UPDATE public.guard_movement_reports SET ${GM} = ${GM}, note = 'x' WHERE id = '${id(901)}';
-- an absent setting row counts as 'false'
${as.pg} DELETE FROM public.app_settings WHERE key = 'movement.legacy_public_refs';
${as.sup1} ${refuses(insGm(GM, url(L.own)))}
${assert(`true`, 'ok')}
`

const legacyOnChecks = `
${assert(`(SELECT value FROM public.app_settings WHERE key = 'movement.legacy_public_refs') = 'true'`, 'the setting is seeded true')}
${as.sup1}
${insGm(GM, url(L.own))}
INSERT INTO public.leave_3rd_day_status (submitted_by, attachment_url) VALUES ('${uid(SUP1)}', ${q(url(L.own))});
${refuses(`INSERT INTO public.leave_3rd_day_status (submitted_by, attachment_url) VALUES ('${uid(SUP1)}', ${q(url(L.foreign))});`)}
`

// ---- 2b. legacy candidates, the helper, the shared parse fixture ------------------------------------------------------------------
const PCASES = JSON.parse(fs.readFileSync('lib/movements/attachment-ref.fixture.json', 'utf8'))
const parseChecks = PCASES.map((c) => assert(
  `(SELECT kind || '|' || coalesce(path, '') FROM public.movement_ref_parse(${q(c.ref)})) = ${q(c.kind + '|' + (c.path ?? ''))}`, 'parse fixture: ' + c.name.replace(/['%]/g, ''))).join('\n')
const legacyCandidateChecks = `
${as.sup1}
-- the URL's raw path names the caller's own p%41 AND its decoded path names somebody else's pA: refused (every existing candidate must be the caller's)
${refuses(insGm(GM, PHOTOS + LG.pctOwn))}
${refuses(insGmArr([PHOTOS + LG.pctOwn]))}
-- an OWNERLESS decoded object (both owner fields NULL) must not pass through an encoded raw name (R6-B1: bool_and skips a NULL comparison):
--   (a) the raw %6e name does not exist, the decoded n.jpg has no owner; (b) the caller's own raw %6f name exists, the decoded o.jpg has no owner
${refuses(insGm(GM, PHOTOS + LG.nullA.replace('n.jpg', '%6e.jpg')))}
${refuses(insGmArr([PHOTOS + LG.nullA.replace('n.jpg', '%6e.jpg')]))}
${refuses(insGm(GM, PHOTOS + LG.rawB))}
${refuses(insGmArr([PHOTOS + LG.rawB]))}
-- the same object written the way getPublicUrl writes it (the % encoded as %25): only the own literal name exists -> ok
${insGm(GM, url(LG.pctOwn))}
-- IAS legacy URL under discipline/ias_guard_explanation/: own ok in the IAS column, refused in a movement column (namespace)
INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(url(LG.iasOwn))});
${refuses(insGm(GM, url(LG.iasOwn)))}
${refuses(`INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(url(L.own))});`)}
-- shape: query / fragment / spaces / traversal refused even for an own object
${refuses(insGm(GM, url(L.own) + '?x=1'))}
${refuses(insGm(GM, url(L.own) + '#f'))}
${refuses(insGm(GM, url(L.own) + ' '))}
${refuses(insGm(GM, PHOTOS + 'guard-movements/../' + L.own))}
`
const helperChecks = `
${asService}
${assert(`NOT public.movement_document_ref_owned_by(${q(PHOTOS + LG.nullA.replace('n.jpg', '%6e.jpg'))}, '${uid(SUP1)}') AND NOT public.movement_document_ref_owned_by(${q(PHOTOS + LG.rawB)}, '${uid(SUP1)}') AND NOT public.movement_document_ref_owned_by(${q(url(LG.nullA))}, '${uid(SUP1)}')`, 'helper: an ownerless decoded candidate is never the caller')}
${assert(`public.movement_document_ref_owned_by(${q(ref(K.own))}, '${uid(SUP1)}')`, 'helper: own key, default scope')}
${assert(`NOT public.movement_document_ref_owned_by(${q(ref(K.own))}, '${uid(SUP2)}')`, 'helper: foreign key refused')}
${assert(`NOT public.movement_document_ref_owned_by(${q(ref(K.moved))}, '${uid(SUP2)}')`, 'helper: moved object refused for everyone')}
${assert(`NOT public.movement_document_ref_owned_by(${q(ref(K.own))}, '${uid(SUP1)}', 'ias')`, 'helper: guard-movements key in the ias scope')}
${assert(`public.movement_document_ref_owned_by(${q(ref(I.own))}, '${uid(SUP1)}', 'ias') AND NOT public.movement_document_ref_owned_by(${q(ref(I.own))}, '${uid(SUP1)}', 'movement')`, 'helper: ias key in its scope only')}
${assert(`NOT public.movement_document_ref_owned_by(${q(ref(I.other))}, '${uid(SUP1)}', 'ias') AND NOT public.movement_document_ref_owned_by(${q(ref(I.moved))}, '${uid(SUP1)}', 'ias')`, 'helper: foreign and moved ias keys')}
${assert(`public.movement_document_ref_owned_by(${q(url(L.own))}, '${uid(SUP1)}') AND NOT public.movement_document_ref_owned_by(${q(url(L.foreign))}, '${uid(SUP1)}')`, 'helper: legacy own / foreign')}
${assert(`NOT public.movement_document_ref_owned_by(${q(PHOTOS + LG.pctOwn)}, '${uid(SUP1)}') AND public.movement_document_ref_owned_by(${q(url(LG.pctOwn))}, '${uid(SUP1)}')`, 'helper: every candidate must be the caller')}
${assert(`public.movement_document_ref_owned_by(${q(url(LG.iasOwn))}, '${uid(SUP1)}', 'ias') AND NOT public.movement_document_ref_owned_by(${q(url(LG.iasOwn))}, '${uid(SUP1)}', 'movement')`, 'helper: legacy ias namespace')}
${assert(`public.movement_document_ref_owned_by('', '${uid(SUP1)}') AND NOT public.movement_document_ref_owned_by(${q(ref(K.own) + ' ')}, '${uid(SUP1)}') AND NOT public.movement_document_ref_owned_by(${q(ref(K.own))}, NULL) AND NOT public.movement_document_ref_owned_by(${q(ref(K.own))}, '${uid(SUP1)}', 'bogus')`, 'helper: empty ok, invalid / null uid / bad scope refused')}
${as.pg} ${setting('false')}
${asService}
${assert(`NOT public.movement_document_ref_owned_by(${q(url(L.own))}, '${uid(SUP1)}') AND public.movement_document_ref_owned_by(${q(ref(K.own))}, '${uid(SUP1)}')`, 'helper: legacy switch false')}
-- callers: service_role only
${as.sup1} ${refuses(`PERFORM public.movement_document_ref_owned_by(${q(ref(K.own))}, '${uid(SUP1)}');`)}
${as.adm} ${refuses(`PERFORM public.movement_ref_parse('x');`)}
${asAnon} ${refuses(`PERFORM public.movement_document_ref_owned_by('', '${uid(SUP1)}');`)}
${as.pg}
`

// ---- 3. parent binding -----------------------------------------------------------------------------------------------------------
const P1 = id(910), P2 = id(911), C1 = id(920), C2 = id(921)
const parentChecks = `
${as.pg}
INSERT INTO public.guard_movement_reports (id, submitted_by) VALUES ('${P1}', '${uid(SUP1)}'), ('${P2}', '${uid(SUP2)}');
INSERT INTO public.leave_3rd_day_status (id, submitted_by, parent_movement_id) VALUES ('${C1}', '${uid(SUP1)}', '${P1}');
INSERT INTO public.leave_3rd_day_status (id, submitted_by, parent_movement_id, attachment_url) VALUES ('${C2}', '${uid(SUP2)}', '${P2}', ${q(ref(K.moved))});
${[as.sup1, as.sup2, as.sa, as.adm, as.guard].map((who) => `${who}
${refuses(`UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P2}' WHERE id = '${C1}';`)}
${refuses(`UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P1}' WHERE id = '${C2}';`)}
${refuses(`UPDATE public.leave_3rd_day_status SET parent_movement_id = NULL WHERE id = '${C1}';`)}`).join('\n')}
${as.pg}
${assert(`(SELECT parent_movement_id FROM public.leave_3rd_day_status WHERE id = '${C1}') = '${P1}'`, 'a denied re-parent leaves the row alone')}
${assert(`(SELECT parent_movement_id FROM public.leave_3rd_day_status WHERE id = '${C2}') = '${P2}' AND (SELECT attachment_url FROM public.leave_3rd_day_status WHERE id = '${C2}') = ${q(ref(K.moved))}`, 'the migrated attachment stays with its own parent')}
-- the same parent written again, and other columns, are fine
${as.sup1}
UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P1}', note = 'same parent' WHERE id = '${C1}';
UPDATE public.leave_3rd_day_status SET note = 'other column' WHERE id = '${C1}';
-- INSERT under a visible parent with an own upload is fine; with a foreign key it is denied
INSERT INTO public.leave_3rd_day_status (submitted_by, parent_movement_id, attachment_url) VALUES ('${uid(SUP1)}', '${P1}', ${q(ref(K.own))});
${refuses(`INSERT INTO public.leave_3rd_day_status (submitted_by, parent_movement_id, attachment_url) VALUES ('${uid(SUP1)}', '${P1}', ${q(ref(K.other))});`)}
-- service_role and no claim may repair
${as.svc} UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P2}' WHERE id = '${C1}';
${as.pg} UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P1}' WHERE id = '${C1}';
${assert(`(SELECT parent_movement_id FROM public.leave_3rd_day_status WHERE id = '${C1}') = '${P1}'`, 'service repairs worked')}
`

// ---- 4. orphans ------------------------------------------------------------------------------------------------------------------
const orphanList = (extra = '') => `array_to_string(ARRAY(SELECT name FROM public.get_orphan_movement_document_paths(100) ${extra} ORDER BY name), ',')`
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const orphanChecks = `
${as.pg}
INSERT INTO public.guard_movement_reports (id, submitted_by, ml_birth_cert_url, photo_urls, rbtd_proof_attachment_url, rbtd_attachment_url) VALUES
  ('${id(930)}', '${uid(SUP1)}', ${q(ref(OR.ref))}, ${arr([ref(OR.arr)])}, ${q(url(OR.legacy))}, ${q(url(OR.pct))});
INSERT INTO public.leave_3rd_day_status (submitted_by, attachment_url) VALUES ('${uid(SUP1)}', ${q(ref(OR.leave))});
INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(ref(OR.ias))});
-- referenced (private raw, array, 3rd-day, IAS) and legacy-protected (copied, row still legacy; raw AND decoded URL forms) are not orphans; young is not listed.
-- The legacy URL of a literal-%41 name is stored encoded (a%2541) and protects its DECODED form only: the aA lookalike stays an orphan.
${assert(`${orphanList()} = ${q([OR.look, OR.orphan].sort().join(','))}`, 'orphan list before the rewrite')}
-- copy -> CAS -> orphan query: the rewritten raw reference protects the literal %41 name, still not the decoded lookalike
${asService}
SELECT public.movement_attachment_cas('guard_movement_reports', '${id(930)}', 'rbtd_attachment_url', ${q(url(OR.pct))}, ${q(ref(OR.pct))});
${as.pg}
${assert(`(SELECT rbtd_attachment_url FROM public.guard_movement_reports WHERE id = '${id(930)}') = ${q(ref(OR.pct))}`, 'CAS rewrote the reference')}
${assert(`${orphanList(`WHERE name LIKE 'guard-movements/s9/%'`)} = ${q([OR.look, OR.orphan].sort().join(','))}`, 'after the rewrite the raw reference still protects the pct-41 key and not aA')}
-- R's claim agrees: only the lookalike and the orphan are claimable, the raw-referenced %41 key is not. (A legacy URL names the PHOTOS bucket, so the claim
-- does not see it - the pre-filter above does; a claimed copy makes the later CAS fail with EW410, row stays legacy.)
${asService}
${assert(`array_to_string(ARRAY(SELECT unnest(public.storage_retire_claim('movement-documents', ${arr([OR.pct, OR.look, OR.orphan, OR.ref])}, 'orphan', '${RUN}')) ORDER BY 1), ',') = ${q([OR.look, OR.orphan].sort().join(','))}`, 'claim: raw pct-41 key protected, lookalike claimable')}
${as.pg}
-- drop the reference: the %41 object becomes an orphan
UPDATE public.guard_movement_reports SET rbtd_attachment_url = NULL WHERE id = '${id(930)}';
${assert(`${orphanList(`WHERE name LIKE '%a%41.jpg'`)} LIKE '%' || ${q(OR.pct)} || '%'`, 'an unreferenced pct-41 key is an orphan')}
-- service role only; the limit is honoured
${assert(`NOT has_function_privilege('authenticated', 'public.get_orphan_movement_document_paths(integer)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.get_orphan_movement_document_paths(integer)', 'EXECUTE') AND has_function_privilege('service_role', 'public.get_orphan_movement_document_paths(integer)', 'EXECUTE')`, 'orphan function: service_role only')}
${assert(`(SELECT count(*) FROM public.get_orphan_movement_document_paths(2)) = 2`, 'limit honoured')}
${assert(`(SELECT bool_and(folder = split_part(name, '/', 1)) FROM public.get_orphan_movement_document_paths(100))`, 'folder column')}
${as.sup1} ${refuses(`PERFORM * FROM public.get_orphan_movement_document_paths(5);`)}
`

// ---- 5. CAS ----------------------------------------------------------------------------------------------------------------------
const casChecks = `
${as.pg}
INSERT INTO public.guard_movement_reports (id, submitted_by, edited_by, sl_attachment_url, photo_urls, note) VALUES
  ('${id(940)}', '${uid(SUP1)}', '${uid(SUP2)}', ${q(url(L.own))}, ${arr([url(L.own), url(L.svc)])}, 'n');
INSERT INTO public.leave_3rd_day_status (id, submitted_by, attachment_url) VALUES ('${id(941)}', '${uid(SUP1)}', ${q(url(L.own))});
INSERT INTO public.ias_records (id, submitted_by, guard_explanation_url) VALUES ('${id(942)}', '${uid(SUP1)}', ${q(url(L.own))});
CREATE TEMP TABLE _before AS SELECT updated_at, edited_by FROM public.guard_movement_reports WHERE id = '${id(940)}';
GRANT SELECT ON _before TO service_role;
${asService}
CREATE TEMP TABLE _r (n text, v boolean);
INSERT INTO _r SELECT 'scalar', public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', ${q(url(L.own))}, ${q(ref('guard-movements/new/a.jpg'))});
INSERT INTO _r SELECT 'conflict', public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', ${q(url(L.own))}, ${q(ref('guard-movements/new/b.jpg'))});
INSERT INTO _r SELECT 'array', public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'photo_urls', ${q(url(L.svc))}, ${q(ref('guard-movements/new/c.jpg'))});
INSERT INTO _r SELECT 'array-missing', public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'photo_urls', ${q(url('nope.jpg'))}, ${q(ref('guard-movements/new/d.jpg'))});
INSERT INTO _r SELECT 'leave', public.movement_attachment_cas('leave_3rd_day_status', '${id(941)}', 'attachment_url', ${q(url(L.own))}, ${q(ref('guard-movements/new/e.jpg'))});
INSERT INTO _r SELECT 'ias', public.movement_attachment_cas('ias_records', '${id(942)}', 'guard_explanation_url', ${q(url(L.own))}, ${q(ref('discipline/ias_guard_explanation/x/e.pdf'))});
INSERT INTO _r SELECT 'no-row', public.movement_attachment_cas('guard_movement_reports', '${id(949)}', 'sl_attachment_url', 'x', ${q(ref('guard-movements/new/f.jpg'))});
${assert(`(SELECT v FROM _r WHERE n = 'scalar') AND NOT (SELECT v FROM _r WHERE n = 'conflict') AND (SELECT v FROM _r WHERE n = 'array') AND NOT (SELECT v FROM _r WHERE n = 'array-missing') AND (SELECT v FROM _r WHERE n = 'leave') AND (SELECT v FROM _r WHERE n = 'ias') AND NOT (SELECT v FROM _r WHERE n = 'no-row')`, 'cas results')}
${as.pg}
${assert(`(SELECT sl_attachment_url FROM public.guard_movement_reports WHERE id = '${id(940)}') = ${q(ref('guard-movements/new/a.jpg'))}`, 'scalar rewritten, a conflict does not overwrite')}
${assert(`(SELECT photo_urls FROM public.guard_movement_reports WHERE id = '${id(940)}') = ${arr([url(L.own), ref('guard-movements/new/c.jpg')])}`, 'only the planned array element was replaced, order kept')}
${assert(`(SELECT attachment_url FROM public.leave_3rd_day_status WHERE id = '${id(941)}') = ${q(ref('guard-movements/new/e.jpg'))}`, 'leave rewritten')}
-- audit: one row per rewritten row (three CAS calls rewrote this movement), changed_by null, changed_fields = the attachment column, old_row keeps the old URL;
-- updated_at and edited_by are untouched
${assert(`(SELECT count(*) FROM public.guard_movement_audit WHERE movement_id = '${id(940)}') = 2`, 'one audit row per rewrite (scalar + array)')}
${assert(`(SELECT bool_and(changed_by IS NULL AND cardinality(changed_fields) = 1) FROM public.guard_movement_audit WHERE movement_id = '${id(940)}')`, 'audit rows: no actor, one changed field')}
${assert(`(SELECT old_row->>'sl_attachment_url' FROM public.guard_movement_audit WHERE movement_id = '${id(940)}' AND changed_fields = ARRAY['sl_attachment_url']) = ${q(url(L.own))}`, 'audit old_row keeps the old URL')}
${assert(`(SELECT b.updated_at = g.updated_at AND b.edited_by = g.edited_by FROM _before b, public.guard_movement_reports g WHERE g.id = '${id(940)}')`, 'updated_at and edited_by unchanged by the rewrite')}
-- allowlist: unknown table / column / non-attachment column of an attachment table raise; a bad new value raises; no sessions
${asService}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'note', 'n', ${q(ref('guard-movements/x'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_soundoffs', '${id(940)}', 'photo_url', 'a', ${q(ref('guard-movements/x'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'submitted_by', 'n', ${q(ref('guard-movements/x'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', ${q(url(L.own))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', NULL);`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', NULL, ${q(ref('x'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', 'movement-documents/');`, '22023')}
${as.sup1} ${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', ${q(ref('x'))});`)}
${as.adm} ${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', ${q(ref('x'))});`)}
${asAnon} ${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', ${q(ref('x'))});`)}
-- namespace per column: a movement column takes guard-movements/ keys only, the IAS column ias/ or the moved discipline/ias_guard_explanation/ keys only
${asService}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'photo_urls', 'a', ${q(ref('ias/u/x.pdf'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('leave_3rd_day_status', '${id(941)}', 'attachment_url', 'a', ${q(ref('discipline/ias_guard_explanation/u/x.pdf'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('ias_records', '${id(942)}', 'guard_explanation_url', 'a', ${q(ref('guard-movements/s/u/x.pdf'))});`, '22023')}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(940)}', 'sl_attachment_url', 'a', ${q(ref('guard-movements/../x.pdf'))});`, '22023')}
-- R's retirement barrier still fires for the service-role CAS: a retired target is refused (EW410) and the row stays legacy
${as.pg}
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id) VALUES ('movement-documents', 'guard-movements/gone/g.jpg', 'orphan', 'removed', '${RUN}');
INSERT INTO public.guard_movement_reports (id, submitted_by, el_attachment_url) VALUES ('${id(943)}', '${uid(SUP1)}', ${q(url(L.own))});
${asService}
${refuses(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(943)}', 'el_attachment_url', ${q(url(L.own))}, ${q(ref('guard-movements/gone/g.jpg'))});`, 'EW410')}
${as.pg}
${assert(`(SELECT el_attachment_url FROM public.guard_movement_reports WHERE id = '${id(943)}') = ${q(url(L.own))}`, 'a refused CAS leaves the row legacy')}
`

// every registry column of the three tables is CAS-able (returns false for a missing row, not an error), every other registry column raises
const casParityChecks = `
${asService}
DO $p$ DECLARE r record; v boolean; n int := 0; raised boolean; BEGIN
  FOR r IN SELECT * FROM public.storage_reference_arms() LOOP
    raised := false; v := NULL;
    BEGIN
      v := public.movement_attachment_cas(r.tbl, '${id(999)}', r.col, 'old', CASE WHEN r.tbl = 'ias_records' THEN 'movement-documents/ias/new' ELSE 'movement-documents/guard-movements/new' END);
    EXCEPTION WHEN SQLSTATE '22023' THEN raised := true; END;
    IF r.tbl IN ('guard_movement_reports', 'leave_3rd_day_status', 'ias_records') THEN
      IF raised OR v IS NOT FALSE THEN RAISE EXCEPTION 'cas allowlist is missing %.%', r.tbl, r.col; END IF;
      n := n + 1;
    ELSIF NOT raised THEN RAISE EXCEPTION 'cas allowlist admits %.%', r.tbl, r.col;
    END IF;
  END LOOP;
  IF n <> 22 THEN RAISE EXCEPTION 'cas parity: % columns, expected 22', n; END IF;
END $p$;
${as.pg}
`

// ---- 6. catalog ------------------------------------------------------------------------------------------------------------------
const catalogChecks = `
${as.pg}
-- the trigger is on exactly the three tables, with exactly the registry columns / kinds of those tables
${assert(`(SELECT array_agg(c.relname::text ORDER BY c.relname) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'trg_movement_attachment_ref' AND NOT t.tgisinternal) = ARRAY['guard_movement_reports','ias_records','leave_3rd_day_status']`, 'trigger coverage')}
${assert(`(SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  CROSS JOIN LATERAL (SELECT string_agg(quote_literal(col) || ', ' || quote_literal(kind), ', ' ORDER BY col) AS exp, count(*) AS n FROM public.storage_reference_arms() WHERE tbl = c.relname) e
  WHERE t.tgname = 'trg_movement_attachment_ref' AND pg_get_triggerdef(t.oid) LIKE '%enforce_movement_attachment_ref(' || e.exp || ')' AND cardinality(string_to_array(t.tgattr::text, ' ')) = e.n) = 3`, 'trigger arguments and UPDATE OF list equal the registry columns and kinds of each table')}
${assert(`(SELECT bool_and(t.tgenabled = 'O' AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2) FROM pg_trigger t WHERE t.tgname IN ('trg_movement_attachment_ref', 'trg_leave_3rd_day_parent_guard'))`, 'row-level BEFORE, enabled')}
${assert(`(SELECT (t.tgtype & 16) = 16 FROM pg_trigger t WHERE t.tgname = 'trg_leave_3rd_day_parent_guard') AND (SELECT (t.tgtype & 4) = 0 AND (t.tgtype & 8) = 0 FROM pg_trigger t WHERE t.tgname = 'trg_leave_3rd_day_parent_guard')`, 'the parent guard is UPDATE only')}
-- attributes: the DEFINER ones pin search_path and are volatile where they must be; the parent guard is INVOKER
${assert(`(SELECT bool_and(p.prosecdef AND p.proconfig::text LIKE '%search_path=public, pg_temp%') FROM pg_proc p WHERE p.proname IN ('enforce_movement_attachment_ref', 'get_orphan_movement_document_paths', 'movement_attachment_cas', 'movement_document_ref_owned_by'))`, 'DEFINER + pinned search_path')}
${assert(`(SELECT NOT p.prosecdef FROM pg_proc p WHERE p.proname = 'guard_leave_3rd_day_parent')`, 'parent guard is SECURITY INVOKER')}
${assert(`(SELECT p.provolatile = 'v' FROM pg_proc p WHERE p.proname = 'movement_attachment_cas') AND (SELECT p.provolatile = 'v' FROM pg_proc p WHERE p.proname = 'enforce_movement_attachment_ref')`, 'volatile')}
-- grants: closed to every session role; only the service role may call the RPCs; trigger functions are not callable at all
${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN (VALUES ('anon'), ('authenticated')) r(role) WHERE p.proname IN ('enforce_movement_attachment_ref', 'guard_leave_3rd_day_parent', 'get_orphan_movement_document_paths', 'movement_attachment_cas', 'movement_document_ref_owned_by', 'movement_ref_parse') AND has_function_privilege(r.role, p.oid, 'EXECUTE'))`, 'movement functions open to a session role')}
${assert(`has_function_privilege('service_role', 'public.movement_attachment_cas(text, uuid, text, text, text)', 'EXECUTE')`, 'cas for service_role')}
${assert(`(SELECT value FROM public.app_settings WHERE key = 'movement.legacy_public_refs') = 'true'`, 'legacy switch seeded true')}
`

const preFixChecks = `
-- today: any session may save a reference to somebody else's attachment (no trigger) and re-parent a child
${as.sup1} ${insGm(GM, ref(K.other))}
${as.pg}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE ${GM} = ${q(ref(K.other))}) = 1`, 'the forged reference was saved')}
`

// ---- #2193 (PR B): checks and fixtures for the new controls ----------------------------------------------------------------------------
// Every check below passes on the real migration; each carries `#2193 item <n>` in its message so a control can name exactly the rule it broke.
// refusesAs: the statement must raise <code>, else THIS message. acceptsAs: the statement must NOT raise <code>, else THIS message.
const refusesAs = (sql, label, code = '42501') => `DO $x$ BEGIN ${sql} RAISE EXCEPTION 'not refused: ${label}'; EXCEPTION WHEN SQLSTATE '${code}' THEN NULL; END $x$;`
const acceptsAs = (sql, label, code = '42501') => `DO $x$ BEGIN ${sql} EXCEPTION WHEN SQLSTATE '${code}' THEN RAISE EXCEPTION 'wrongly refused: ${label}'; END $x$;`
const sz = (n) => `'{"size": ${n}, "mimetype": "image/jpeg"}'::jsonb`

// item 45: bucket settings (private, 10 MB, the exact MIME allowlist); re-apply over a stale bucket row
const MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/avif', 'application/pdf']
const bucketChecks = `
${as.pg}
${assert(`(SELECT public = false FROM storage.buckets WHERE id = 'movement-documents')`, '#2193 item 45 the bucket is private')}
${assert(`(SELECT file_size_limit = 10485760 FROM storage.buckets WHERE id = 'movement-documents')`, '#2193 item 45 the bucket size limit is 10 MB')}
${assert(`(SELECT (SELECT array_agg(m ORDER BY m) FROM unnest(allowed_mime_types) m) = ARRAY[${[...MIMES].sort().map(q).join(', ')}]::text[] FROM storage.buckets WHERE id = 'movement-documents')`, '#2193 item 45 the MIME allowlist is exactly the nine photo and PDF types')}
`
const staleBucket = `INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types) VALUES ('movement-documents', 'movement-documents', true, 1048576, ARRAY['text/html']);`

// item 48: a legacy URL that names no existing object is refused (count(o.name) > 0), distinct from the namespace refusal
const GHOST = `guard-movements/${uid(SUP1)}/ghost.jpg`
const ghostChecks = `
${asService}
${assert(`public.movement_document_ref_owned_by(${q(url(L.own))}, '${uid(SUP1)}')`, '#2193 item 48 baseline: an own legacy object is accepted')}
${assert(`NOT public.movement_document_ref_owned_by(${q(url(GHOST))}, '${uid(SUP1)}')`, '#2193 item 48 helper: a legacy URL naming no existing object is refused')}
${as.sup1} ${refusesAs(insGm(GM, url(GHOST)), '#2193 item 48 trigger: a legacy URL naming no existing object is refused')}
`

// item 52: orphan listing rules (bucket, size present, 8-day grace, order, limit). Own fixture rows, all under guard-movements/s8/
const ORDN = (n) => `guard-movements/s8/u/${n}.jpg`
const ORPH_PHOTO = ORDN('photo-old')
const s8 = (cond = 'true') => `SELECT name FROM public.get_orphan_movement_document_paths(100) WHERE name LIKE 'guard-movements/s8/%' AND ${cond}`
const orphanRuleChecks = `
${as.pg}
INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES
  ('movement-documents', ${q(ORDN('small'))}, ${sz(100)}, now() - interval '30 days'),
  ('movement-documents', ${q(ORDN('tie-b'))}, ${sz(9000000)}, now() - interval '30 days'),
  ('movement-documents', ${q(ORDN('tie-a'))}, ${sz(9000000)}, now() - interval '30 days'),
  ('movement-documents', ${q(ORDN('big'))}, ${sz(10000000)}, now() - interval '30 days'),
  ('photos', ${q(ORPH_PHOTO)}, ${sz(20000000)}, now() - interval '30 days'),
  ('movement-documents', ${q(ORDN('nosize'))}, '{"mimetype": "image/jpeg"}'::jsonb, now() - interval '30 days'),
  ('movement-documents', ${q(ORDN('nometa'))}, NULL, now() - interval '30 days'),
  ('movement-documents', ${q(ORDN('age5'))}, ${sz(6000000)}, now() - interval '5 days'),
  ('movement-documents', ${q(ORDN('age9'))}, ${sz(7000000)}, now() - interval '9 days');
${assert(`EXISTS (${s8(`name = ${q(ORDN('big'))}`)})`, '#2193 item 52 baseline: an old unreferenced object of the bucket is listed')}
${assert(`NOT EXISTS (${s8(`name = ${q(ORPH_PHOTO)}`)})`, '#2193 item 52 only the movement-documents bucket is listed')}
${assert(`NOT EXISTS (${s8(`name IN (${q(ORDN('nosize'))}, ${q(ORDN('nometa'))})`)})`, '#2193 item 52 an object without a size is not listed')}
${assert(`NOT EXISTS (${s8(`name = ${q(ORDN('age5'))}`)})`, '#2193 item 52 an object younger than the grace period is not listed')}
${assert(`EXISTS (${s8(`name = ${q(ORDN('age9'))}`)})`, '#2193 item 52 an object older than the grace period is listed')}
${assert(`(${s8()} LIMIT 1) = ${q(ORDN('big'))}`, '#2193 item 52 order: the largest object (numeric size) comes first')}
${assert(`array_to_string(ARRAY(${s8('size_bytes = 9000000')}), ',') = ${q(ORDN('tie-a') + ',' + ORDN('tie-b'))}`, '#2193 item 52 order: equal sizes are ordered by name')}
${assert(`(SELECT count(*) FROM public.get_orphan_movement_document_paths(2)) = 2`, '#2193 item 52 limit: a limit of 2 returns 2 rows')}
${assert(`(SELECT count(*) FROM public.get_orphan_movement_document_paths(0)) = 1 AND (SELECT count(*) FROM public.get_orphan_movement_document_paths(-3)) = 1`, '#2193 item 52 limit: zero or negative is floored to one row')}
${assert(`(SELECT count(*) FROM public.get_orphan_movement_document_paths(NULL::integer)) = (SELECT count(*) FROM public.get_orphan_movement_document_paths(100)) AND (SELECT count(*) FROM public.get_orphan_movement_document_paths(100)) > 2`, '#2193 item 52 limit: NULL falls back to the 5000 default')}
`

// item 56: the legacy switch seed never overwrites an owner's later value (ON CONFLICT DO NOTHING)
const keepFalseChecks = `
${as.pg}
${assert(`(SELECT value FROM public.app_settings WHERE key = 'movement.legacy_public_refs') = 'false'`, '#2193 item 56 an owner false survives a re-apply of the migration')}
${as.sup1} ${refusesAs(insGm(GM, url(L.own)), '#2193 item 56 the legacy URL stays refused after the re-apply')}
`
const setFalse = `UPDATE public.app_settings SET value = 'false' WHERE key = 'movement.legacy_public_refs';`
// items 43 / 44: the upload policy, one conjunct at a time
const policyRuleChecks = `
${as.sup1}
${insObj('movement-documents', `guard-movements/slot/${uid(SUP1)}/r1.jpg`)}
${insObj('movement-documents', `ias/${uid(SUP1)}/r2.pdf`)}
${refusesAs(insObj('movement-documents', `x/slot/${uid(SUP1)}/r.jpg`), '#2193 item 44 the guard-movements prefix is required')}
${refusesAs(insObj('movement-documents', `x/${uid(SUP1)}/r.pdf`), '#2193 item 44 the ias prefix is required')}
${refusesAs(insObj('movement-documents', `ias/${uid(SUP2)}/r.pdf`), '#2193 item 44 ias branch - only the own uid segment')}
${refusesAs(insObj('movement-documents', `ias/${uid(SUP1)}/deeper/r.pdf`), '#2193 item 44 ias branch - exactly two folders')}
${refusesAs(insObj('photos', `guard-movements/slot/${uid(SUP1)}/r.jpg`), '#2193 item 44 the policy is bound to the movement-documents bucket')}
${as.inact} ${refusesAs(insObj('movement-documents', `guard-movements/slot/${uid(INACT)}/r.jpg`), '#2193 item 43 an inactive supervisor is denied')}
`

// item 46: movement_ref_parse, one rule per assertion
const PRI = 'movement-documents/guard-movements/s/u/'
const LGC = 'https://h.supabase.co/storage/v1/object/public/photos/guard-movements/'
const C46 = {
  ws: 'allowlist - whitespace inside a key', qry: 'allowlist - a query', frag: 'allowlist - a fragment', bsl: 'allowlist - a backslash', nonAscii: 'allowlist - a non-ASCII character',
  pDot: 'private - a single dot segment', pDotDot: 'private - a dot-dot segment', pSlash: 'private - a double slash', pTrail: 'private - a trailing slash',
  lDot: 'legacy - a single dot segment', lDotDot: 'legacy - a dot-dot segment', lSlash: 'legacy - a double slash', lTrail: 'legacy - a trailing slash',
  eDot: 'legacy - an encoded dot', eSlash: 'legacy - an encoded slash', eBsl: 'legacy - an encoded backslash', eNul: 'legacy - an encoded NUL',
  eCase: 'legacy - encoded forms in upper case', emptyStr: 'the empty string is empty', emptyNull: 'NULL is empty',
}
const parseCases = [
  [PRI + 'a.jpg', 'private', 'baseline private reference'], [LGC + 'u/x.jpg', 'legacy', 'baseline legacy URL'],
  [PRI + 'a b.jpg', 'invalid', C46.ws], [PRI + 'a.jpg?x=1', 'invalid', C46.qry], [PRI + 'a.jpg#f', 'invalid', C46.frag],
  [PRI + 'a\\b.jpg', 'invalid', C46.bsl], [PRI + 'é.jpg', 'invalid', C46.nonAscii],
  ['movement-documents/guard-movements/./x.jpg', 'invalid', C46.pDot], ['movement-documents/guard-movements/../x.jpg', 'invalid', C46.pDotDot],
  ['movement-documents/guard-movements//x.jpg', 'invalid', C46.pSlash], ['movement-documents/guard-movements/s/', 'invalid', C46.pTrail],
  [LGC + './x.jpg', 'invalid', C46.lDot], [LGC + '../x.jpg', 'invalid', C46.lDotDot],
  [LGC + 'u//x.jpg', 'invalid', C46.lSlash], [LGC + 'u/', 'invalid', C46.lTrail],
  [LGC + 'u%2ex.jpg', 'invalid', C46.eDot], [LGC + 'u%2fx.jpg', 'invalid', C46.eSlash], [LGC + 'u%5cx.jpg', 'invalid', C46.eBsl], [LGC + 'u%00x.jpg', 'invalid', C46.eNul],
  [LGC + 'u%2Ex.jpg', 'invalid', C46.eCase + ' (dot)'], [LGC + 'u%2Fx.jpg', 'invalid', C46.eCase + ' (slash)'], [LGC + 'u%5Cx.jpg', 'invalid', C46.eCase + ' (backslash)'],
  ['', 'empty', C46.emptyStr], [null, 'empty', C46.emptyNull],
]
const parseRuleChecks = `
${as.pg}
${parseCases.map(([r, kind, label]) => assert(`(SELECT kind FROM public.movement_ref_parse(${r === null ? 'NULL' : q(r)})) = ${q(kind)}`, `#2193 item 46 ${label}`)).join('\n')}
`

// item 47: p_scope validation and the scope -> prefix mapping of movement_document_ref_owned_by
const owned = (r, who, scope) => `public.movement_document_ref_owned_by(${q(r)}, ${who === null ? 'NULL' : `'${uid(who)}'`}${scope === undefined ? '' : `, ${scope === null ? 'NULL' : q(scope)}`})`
const scopeChecks = `
${asService}
${assert(`${owned(ref(K.own), SUP1, 'movement')} AND NOT ${owned(ref(K.own), SUP1, 'ias')}`, '#2193 item 47 private - the movement scope maps to guard-movements')}
${assert(`${owned(ref(I.own), SUP1, 'ias')} AND NOT ${owned(ref(I.own), SUP1, 'movement')}`, '#2193 item 47 private - the ias scope maps to ias')}
${assert(`${owned(url(L.own), SUP1, 'movement')} AND NOT ${owned(url(L.own), SUP1, 'ias')}`, '#2193 item 47 legacy - the movement scope maps to guard-movements')}
${assert(`${owned(url(LG.iasOwn), SUP1, 'ias')} AND NOT ${owned(url(LG.iasOwn), SUP1, 'movement')}`, '#2193 item 47 legacy - the ias scope maps to discipline/ias_guard_explanation')}
${assert(`NOT ${owned(ref(K.own), SUP1, 'bogus')}`, '#2193 item 47 an unknown scope is refused')}
${assert(`NOT ${owned(ref(K.own), SUP1, null)}`, '#2193 item 47 a NULL scope is refused')}
${assert(`NOT ${owned(ref(K.own), null, 'movement')}`, '#2193 item 47 a NULL uid is refused')}
`

// item 49: only NEW values are judged (scalar changed, array elements not in the old row)
const newOnlyChecks = `
${as.pg}
-- two rows, so each control trips only ITS rule: 960 holds a foreign SCALAR only, 961 holds foreign array ELEMENTS only
INSERT INTO public.guard_movement_reports (id, submitted_by, ${GM}, note) VALUES ('${id(960)}', '${uid(SUP1)}', ${q(ref(K.other))}, 'n');
INSERT INTO public.guard_movement_reports (id, submitted_by, photo_urls, note) VALUES ('${id(961)}', '${uid(SUP1)}', ${arr([ref(K.other), ref(K.moved)])}, 'n');
${as.sup1}
${acceptsAs(`UPDATE public.guard_movement_reports SET ${GM} = ${GM}, note = 'edited' WHERE id = '${id(960)}';`, '#2193 item 49 scalar - an unchanged foreign value is not judged again')}
${acceptsAs(`UPDATE public.guard_movement_reports SET photo_urls = photo_urls, note = 'edited again' WHERE id = '${id(961)}';`, '#2193 item 49 array - elements already in the old row are not judged again')}
${acceptsAs(`UPDATE public.guard_movement_reports SET photo_urls = photo_urls || ${arr([ref(K.own)])} WHERE id = '${id(961)}';`, '#2193 item 49 array - a new own element beside kept foreign ones is accepted')}
${refusesAs(`UPDATE public.guard_movement_reports SET ${GM} = ${q(ref(K.look))} WHERE id = '${id(960)}';`, '#2193 item 49 scalar - a changed foreign value is judged')}
${refusesAs(`UPDATE public.guard_movement_reports SET photo_urls = photo_urls || ${arr([ref(K.look)])} WHERE id = '${id(961)}';`, '#2193 item 49 array - a new foreign element is judged')}
`

// item 50: the trigger judges ias_records in the ias scope and the other two tables in the movement scope
const scopeTableChecks = `
${as.sup1}
${acceptsAs(`INSERT INTO public.ias_records (submitted_by, guard_explanation_url) VALUES ('${uid(SUP1)}', ${q(ref(I.own))});`, '#2193 item 50 ias_records is judged in the ias scope')}
${acceptsAs(insGm(GM, ref(K.own)), '#2193 item 50 the movement tables are judged in the movement scope')}
`

// item 51: the parent guard lets an unchanged parent through, and service_role / a missing claim pass
const parentRuleChecks = `
${as.pg}
INSERT INTO public.guard_movement_reports (id, submitted_by) VALUES ('${P1}', '${uid(SUP1)}'), ('${P2}', '${uid(SUP2)}');
INSERT INTO public.leave_3rd_day_status (id, submitted_by, parent_movement_id) VALUES ('${C1}', '${uid(SUP1)}', '${P1}');
${as.sup1}
${refusesAs(`UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P2}' WHERE id = '${C1}';`, '#2193 item 51 baseline - a real re-parent is refused')}
${acceptsAs(`UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P1}', note = 'same parent' WHERE id = '${C1}';`, '#2193 item 51 an update that keeps the parent is accepted')}
${as.svc} ${acceptsAs(`UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P2}' WHERE id = '${C1}';`, '#2193 item 51 service_role may re-parent')}
${as.pg} ${acceptsAs(`UPDATE public.leave_3rd_day_status SET parent_movement_id = '${P1}' WHERE id = '${C1}';`, '#2193 item 51 psql with no claim may re-parent')}
`

// item 53: movement_attachment_cas - old value must be set, new value must parse as private, array vs scalar branch
const casRuleChecks = `
${as.pg}
INSERT INTO public.guard_movement_reports (id, submitted_by, sl_attachment_url, photo_urls, note) VALUES ('${id(970)}', '${uid(SUP1)}', ${q(url(L.own))}, ${arr([url(L.own), url(L.svc)])}, 'n');
${asService}
${refusesAs(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(970)}', 'sl_attachment_url', NULL, ${q(ref('guard-movements/new/n1.jpg'))});`, '#2193 item 53 a NULL old value is refused', '22023')}
${refusesAs(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(970)}', 'sl_attachment_url', 'a', ${q(ref('guard-movements/../x.jpg'))});`, '#2193 item 53 a new value with a dot segment is refused', '22023')}
${refusesAs(`PERFORM public.movement_attachment_cas('guard_movement_reports', '${id(970)}', 'sl_attachment_url', 'a', ${q(ref('guard-movements//x.jpg'))});`, '#2193 item 53 a new value with a double slash is refused', '22023')}
${assert(`public.movement_attachment_cas('guard_movement_reports', '${id(970)}', 'sl_attachment_url', ${q(url(L.own))}, ${q(ref('guard-movements/new/s1.jpg'))})`, '#2193 item 53 scalar branch - the matching value is rewritten')}
${assert(`NOT public.movement_attachment_cas('guard_movement_reports', '${id(970)}', 'photo_urls', ${q(url('nope.jpg'))}, ${q(ref('guard-movements/new/x.jpg'))})`, '#2193 item 53 array branch - an old element that is not in the array returns false')}
${assert(`public.movement_attachment_cas('guard_movement_reports', '${id(970)}', 'photo_urls', ${q(url(L.svc))}, ${q(ref('guard-movements/new/c.jpg'))})`, '#2193 item 53 array branch - the matching element is rewritten')}
${assert(`(SELECT photo_urls FROM public.guard_movement_reports WHERE id = '${id(970)}') = ${arr([url(L.own), ref('guard-movements/new/c.jpg')])}`, '#2193 item 53 array branch - only the matching element is replaced')}
`

// item 54: both namespaces of the IAS column are accepted by the CAS
const casIasChecks = `
${as.pg}
INSERT INTO public.ias_records (id, submitted_by, guard_explanation_url) VALUES ('${id(971)}', '${uid(SUP1)}', ${q(url(L.own))});
${asService}
${acceptsAs(`PERFORM public.movement_attachment_cas('ias_records', '${id(971)}', 'guard_explanation_url', ${q(url(L.own))}, ${q(ref('ias/u/c1.pdf'))});`, '#2193 item 54 the ias namespace is accepted for the IAS column', '22023')}
${acceptsAs(`PERFORM public.movement_attachment_cas('ias_records', '${id(971)}', 'guard_explanation_url', ${q(ref('ias/u/c1.pdf'))}, ${q(ref('discipline/ias_guard_explanation/x/c2.pdf'))});`, '#2193 item 54 the moved discipline namespace is accepted for the IAS column', '22023')}
${assert(`(SELECT guard_explanation_url FROM public.ias_records WHERE id = '${id(971)}') = ${q(ref('discipline/ias_guard_explanation/x/c2.pdf'))}`, '#2193 item 54 the IAS column holds the last rewrite')}
`
// ==== #2193 NEW CHECKS END

// ---- text mutations for the controls ----------------------------------------------------------------------------------------------
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 70)} (found ${parts.length - 1})`)
  return parts.join(to)
}
const mutateFirst = (src, from, to, label) => {
  const i = src.indexOf(from)
  if (i < 0) throw new Error(`control ${label}: text not found: ${from.slice(0, 70)}`)
  return src.slice(0, i) + to + src.slice(i + from.length)
}
const OWNER = `COALESCE(o.owner_id, o.owner::text) = p_uid::text`
const noOwnerCheck = mutateFirst(payload, OWNER, 'true', 'no-owner-check')
const nullOwnerOk = mutateFirst(payload, OWNER, `(o.owner_id IS NULL AND o.owner IS NULL OR COALESCE(o.owner_id, o.owner::text) = p_uid::text)`, 'null-owner-ok')
const legacyIgnoresSwitch = mutate(payload, `'false') <> 'true' THEN`, `'false') <> 'true' AND false THEN`, 'legacy-ignores-switch')
const legacyAnyCandidate = mutate(payload, `bool_and(left(c.name, length(v_lpfx)) = v_lpfx AND (o.name IS NULL OR COALESCE(COALESCE(o.owner_id, o.owner::text) = p_uid::text, false)))`, `bool_or(o.name IS NOT NULL AND COALESCE(o.owner_id, o.owner::text) = p_uid::text)`, 'legacy-any-candidate')
const legacyNullOwnerSkipped = mutate(payload, `(o.name IS NULL OR COALESCE(COALESCE(o.owner_id, o.owner::text) = p_uid::text, false))`, `(o.name IS NULL OR COALESCE(o.owner_id, o.owner::text) = p_uid::text)`, 'legacy-null-owner-skipped')
const legacyAnyOwner = mutate(payload, `bool_and(left(c.name, length(v_lpfx)) = v_lpfx AND (o.name IS NULL OR COALESCE(COALESCE(o.owner_id, o.owner::text) = p_uid::text, false)))`, `bool_and(true)`, 'legacy-any-owner')
const allRoles = mutate(payload, `IF v_role <> 'authenticated' THEN`, `IF false THEN`, 'all-roles')
const noNamespace = mutate(payload, `RETURN left(v_p.path, length(v_pfx)) = v_pfx\n       AND EXISTS (`, `RETURN EXISTS (`, 'no-namespace')
const parseAnything = mutate(payload, `IF p_ref !~ '^[A-Za-z0-9._~%!$&''()*+,;=:@/-]+$' THEN`, `IF false THEN`, 'parse-anything')
const casNoNamespace = mutate(payload, `ELSE p_new LIKE 'movement-documents/guard-movements/%' END) THEN`, `ELSE true END) THEN`, 'cas-no-namespace')
const noParentTrigger = mutate(payload, `CREATE TRIGGER trg_leave_3rd_day_parent_guard
  BEFORE UPDATE OF parent_movement_id ON public.leave_3rd_day_status
  FOR EACH ROW EXECUTE FUNCTION public.guard_leave_3rd_day_parent();`, '', 'no-parent-trigger')
const parentAdminsPass = mutate(payload, `IF v_role IN ('', 'service_role') THEN`, `IF v_role IN ('', 'service_role', 'authenticated') AND (SELECT public.is_admin_tier()) OR v_role IN ('', 'service_role') THEN`, 'parent-admins-pass')
const parentSupervisorsPass = mutate(payload, `IF v_role IN ('', 'service_role') THEN`, `IF v_role IN ('', 'service_role') OR coalesce((SELECT roles && ARRAY['supervisor','sa'] FROM public.profiles WHERE id = (SELECT auth.uid())), false) THEN`, 'parent-supervisors-pass')
const policyAnyUid = mutate(payload, `         AND (storage.foldername(name))[3] = (SELECT auth.uid())::text )`, `         AND true )`, 'policy-any-uid')
const policyAnyRole = mutate(payload, `    AND (SELECT public.is_admin_or_supervisor())\n`, '', 'policy-any-role')
const policyAnyDepth = mutate(payload, `         AND array_length(storage.foldername(name), 1) = 3\n`, '', 'policy-any-depth')
const decodedPrivate = mutate(payload, `cand AS (SELECT DISTINCT c.name AS n FROM refs r CROSS JOIN LATERAL public.storage_ref_candidates(r.ref, 'photos') c)`,
  `cand AS (SELECT DISTINCT c.name AS n FROM refs r CROSS JOIN LATERAL public.storage_ref_candidates(r.ref, 'photos') c UNION SELECT public.url_percent_decode(c.name) FROM refs r CROSS JOIN LATERAL public.storage_ref_candidates(r.ref, 'photos') c)`, 'decoded-private')
const orphanIgnoresLegacy = mutate(payload, `CROSS JOIN LATERAL public.storage_ref_candidates(r.ref, 'photos') c)`, `CROSS JOIN LATERAL public.storage_ref_candidates(r.ref, 'photos') c WHERE c.bucket_id = 'movement-documents')`, 'orphan-ignores-legacy')
const casNoAllowlist = mutate(payload, `  IF v_kind IS NULL THEN`, `  v_kind := coalesce(v_kind, 'scalar');\n  IF false THEN`, 'cas-no-allowlist')
const casDropsColumn = mutate(payload, `      ('guard_movement_reports', 'ui_ias_url', 'scalar'),\n`, '', 'cas-drops-column')
const casNoCompare = mutate(payload, `WHERE id = $2 AND %I = $3', p_table, p_col, p_col)`, `WHERE id = $2 AND $3 IS NOT NULL', p_table, p_col)`, 'cas-no-compare')
const noIasTrigger = mutate(payload, `WHERE a.tbl IN ('guard_movement_reports', 'leave_3rd_day_status', 'ias_records')
     GROUP BY a.tbl`, `WHERE a.tbl IN ('guard_movement_reports', 'leave_3rd_day_status')
     GROUP BY a.tbl`, 'no-ias-trigger')

// ---- #2193 (PR B): mutations for the new controls ---------------------------------------------------------------------------------
const MIME_TAIL = `'image/avif', 'application/pdf'])`
const mimeExtra = mutate(payload, MIME_TAIL, `'image/avif', 'application/pdf', 'text/html'])`, 'mime-extra')
const mimeMissing = mutate(payload, MIME_TAIL, `'image/avif'])`, 'mime-missing')
const staleMimeKept = mutate(payload, `allowed_mime_types = EXCLUDED.allowed_mime_types;`, `allowed_mime_types = storage.buckets.allowed_mime_types;`, 'conflict-keeps-mime')
const staleSizeKept = mutate(payload, `file_size_limit = EXCLUDED.file_size_limit,`, `file_size_limit = storage.buckets.file_size_limit,`, 'conflict-keeps-size')
const stalePublicKept = mutate(payload, `SET public = false,`, `SET public = storage.buckets.public,`, 'conflict-keeps-public')
const legacyCountDropped = mutate(payload, `SELECT count(o.name) > 0\n         AND bool_and(`, `SELECT bool_and(`, 'legacy-count-dropped')
const orphanAnyBucket = mutate(payload, `     WHERE o.bucket_id = 'movement-documents'\n       AND o.metadata->>'size' IS NOT NULL`, `     WHERE true\n       AND o.metadata->>'size' IS NOT NULL`, 'orphan-any-bucket')
const orphanNoSize = mutate(payload, `       AND o.metadata->>'size' IS NOT NULL\n`, '', 'orphan-no-size')
const orphanGraceShort = mutate(payload, `o.created_at < now() - interval '8 days'`, `o.created_at < now() - interval '1 day'`, 'orphan-grace-short')
const orphanGraceLong = mutate(payload, `o.created_at < now() - interval '8 days'`, `o.created_at < now() - interval '20 days'`, 'orphan-grace-long')   // 20 days: the 30-day-old baseline stays listed, the 9-day-old one drops out
const orphanAscending = mutate(payload, `ORDER BY (o.metadata->>'size')::bigint DESC, o.name`, `ORDER BY (o.metadata->>'size')::bigint ASC, o.name`, 'orphan-ascending')
const orphanReversedTiebreak = mutate(payload, `ORDER BY (o.metadata->>'size')::bigint DESC, o.name`, `ORDER BY (o.metadata->>'size')::bigint DESC, o.name DESC`, 'orphan-reversed-tiebreak')   // reversed, not dropped: with no tiebreak either order of two equal sizes is legal, so the control could pass by luck
const orphanTextOrder = mutate(payload, `ORDER BY (o.metadata->>'size')::bigint DESC, o.name`, `ORDER BY o.metadata->>'size' DESC, o.name`, 'orphan-text-order')
const orphanNoLimit = mutate(payload, `     LIMIT GREATEST(1, COALESCE($1, 5000))\n`, '', 'orphan-no-limit')
const orphanLimitFloor = mutate(payload, `GREATEST(1, COALESCE($1, 5000))`, `GREATEST(0, COALESCE($1, 5000))`, 'orphan-limit-floor')
const orphanLimitDefault = mutate(payload, `GREATEST(1, COALESCE($1, 5000))`, `GREATEST(1, COALESCE($1, 1))`, 'orphan-limit-default')
const seedOverwrites = mutate(payload, `ON CONFLICT (key) DO NOTHING;`, `ON CONFLICT (key) DO UPDATE SET value = 'true';`, 'seed-overwrites')
// item 55: the four functions no control reopened (CAS and the orphan function already have one each)
const GRANT_TARGETS = [
  ['movement_ref_parse', 'movement_ref_parse(text)'],
  ['movement_document_ref_owned_by', 'movement_document_ref_owned_by(text, uuid, text)'],
  ['enforce_movement_attachment_ref', 'enforce_movement_attachment_ref()'],
  ['guard_leave_3rd_day_parent', 'guard_leave_3rd_day_parent()'],
]
// items 43 / 44: one policy conjunct dropped at a time
const policyNoActive = mutate(payload, `    (SELECT public.is_active_user())\n    AND bucket_id = 'movement-documents'`, `    bucket_id = 'movement-documents'`, 'policy-no-active')
const policyAnyBucket = mutate(payload, `    AND bucket_id = 'movement-documents'\n    AND (SELECT public.is_admin_or_supervisor())`, `    AND (SELECT public.is_admin_or_supervisor())`, 'policy-any-bucket')
const policyAnyGmPrefix = mutate(payload, `(storage.foldername(name))[1] = 'guard-movements'`, `true`, 'policy-any-gm-prefix')
const policyAnyIasPrefix = mutate(payload, `(storage.foldername(name))[1] = 'ias'`, `true`, 'policy-any-ias-prefix')
const policyIasAnyUid = mutate(payload, `AND (storage.foldername(name))[2] = (SELECT auth.uid())::text )`, `AND true )`, 'policy-ias-any-uid')
const policyIasAnyDepth = mutate(payload, `         AND array_length(storage.foldername(name), 1) = 2\n`, '', 'policy-ias-any-depth')

// item 46: movement_ref_parse. The traversal test is ONE regex (dot, dot-dot and empty segments) plus a redundant '//' test; each control keeps the
// others and drops exactly one rule. The '//' control also narrows the regex to dot segments and the trailing slash, because the unchanged regex
// already matches '//' (an empty segment): '//' is only observable once that overlap is removed.
const privFrom = `IF v_path !~ '(^|/)(\\.{0,2})?(/|$)' AND v_path !~ '//' THEN\n      kind := 'private';`
const privTo = (re, slash = true) => `IF v_path !~ '${re}'${slash ? ` AND v_path !~ '//'` : ''} THEN\n      kind := 'private';`
const legFrom = `IF v_path !~ '(^|/)(\\.{0,2})?(/|$)' AND v_path !~ '//' AND v_path !~* '%(2e|2f|5c|00)' THEN`
const legTo = (re, slash = true, enc = `v_path !~* '%(2e|2f|5c|00)'`) => `IF v_path !~ '${re}'${slash ? ` AND v_path !~ '//'` : ''} AND ${enc} THEN`
const ONLY_DOT2 = '(^|/)(\\.{2})?(/|$)'      // '..' and empty segments; a single '.' slips through
const ONLY_DOT1 = '(^|/)(\\.{0,1})?(/|$)'    // '.' and empty segments; '..' slips through
const NO_EMPTY = '(^|/)\\.{1,2}(/|$)'          // dot segments only; a trailing slash slips through ('//' is still caught by its own test)
const NO_SLASH2 = '(^|/)\\.{1,2}(/|$)|/$'      // dot segments and a trailing slash; '//' slips through once its own test is gone
const parseControls = [
  ...[['whitespace', '\\s', C46.ws], ['a query', '?', C46.qry], ['a fragment', '#', C46.frag], ['a backslash', '\\\\', C46.bsl], ['a non-ASCII character', 'À-ÿ', C46.nonAscii]]
    .map(([n, cls, label]) => [`parse allowlist admits ${n}`, mutate(payload, `'^[A-Za-z0-9._`, `'^[${cls}A-Za-z0-9._`, 'parse-allow'), label]),
  ['private references admit a single dot segment', mutate(payload, privFrom, privTo(ONLY_DOT2), 'p-dot'), C46.pDot],
  ['private references admit a dot-dot segment', mutate(payload, privFrom, privTo(ONLY_DOT1), 'p-dotdot'), C46.pDotDot],
  ['private references admit a double slash', mutate(payload, privFrom, privTo(NO_SLASH2, false), 'p-slash'), C46.pSlash],
  ['private references admit a trailing slash', mutate(payload, privFrom, privTo(NO_EMPTY), 'p-trail'), C46.pTrail],
  ['legacy URLs admit a single dot segment', mutate(payload, legFrom, legTo(ONLY_DOT2), 'l-dot'), C46.lDot],
  ['legacy URLs admit a dot-dot segment', mutate(payload, legFrom, legTo(ONLY_DOT1), 'l-dotdot'), C46.lDotDot],
  ['legacy URLs admit a double slash', mutate(payload, legFrom, legTo(NO_SLASH2, false), 'l-slash'), C46.lSlash],
  ['legacy URLs admit a trailing slash', mutate(payload, legFrom, legTo(NO_EMPTY), 'l-trail'), C46.lTrail],
  ['legacy URLs admit an encoded dot', mutate(payload, `'%(2e|2f|5c|00)'`, `'%(2f|5c|00)'`, 'l-e-dot'), C46.eDot],
  ['legacy URLs admit an encoded slash', mutate(payload, `'%(2e|2f|5c|00)'`, `'%(2e|5c|00)'`, 'l-e-slash'), C46.eSlash],
  ['legacy URLs admit an encoded backslash', mutate(payload, `'%(2e|2f|5c|00)'`, `'%(2e|2f|00)'`, 'l-e-bsl'), C46.eBsl],
  ['legacy URLs admit an encoded NUL', mutate(payload, `'%(2e|2f|5c|00)'`, `'%(2e|2f|5c)'`, 'l-e-nul'), C46.eNul],
  ['legacy encoded forms are matched case-sensitively', mutate(payload, `v_path !~* '%(2e|2f|5c|00)'`, `v_path !~ '%(2e|2f|5c|00)'`, 'l-e-case'), C46.eCase],
  ['an empty string is no longer empty', mutate(payload, `IF p_ref IS NULL OR p_ref = '' THEN`, `IF p_ref IS NULL THEN`, 'empty-str'), C46.emptyStr],
  ['NULL is no longer empty', mutate(payload, `IF p_ref IS NULL OR p_ref = '' THEN`, `IF p_ref = '' THEN`, 'empty-null'), C46.emptyNull],
]

// items 47 / 50: scope validation, prefix mapping, scope by table
const scopeUnknownOk = mutate(payload, `p_scope NOT IN ('movement', 'ias') OR `, '', 'scope-unknown-ok')
const scopeNullOk = mutate(payload, `p_scope IS NULL OR `, '', 'scope-null-ok')
const privMapSwapped = mutate(payload, `v_pfx := CASE p_scope WHEN 'ias' THEN 'ias/' ELSE 'guard-movements/' END;`, `v_pfx := CASE p_scope WHEN 'ias' THEN 'guard-movements/' ELSE 'ias/' END;`, 'priv-map-swapped')
const legMapSwapped = mutate(payload, `v_lpfx := CASE p_scope WHEN 'ias' THEN 'discipline/ias_guard_explanation/' ELSE 'guard-movements/' END;`, `v_lpfx := CASE p_scope WHEN 'ias' THEN 'guard-movements/' ELSE 'discipline/ias_guard_explanation/' END;`, 'leg-map-swapped')
const iasTableMovementScope = mutate(payload, `v_scope := CASE WHEN TG_TABLE_NAME = 'ias_records' THEN 'ias' ELSE 'movement' END;`, `v_scope := 'movement';`, 'ias-table-movement-scope')
const movementTableIasScope = mutate(payload, `v_scope := CASE WHEN TG_TABLE_NAME = 'ias_records' THEN 'ias' ELSE 'movement' END;`, `v_scope := 'ias';`, 'movement-table-ias-scope')

// item 49: the trigger judges only NEW values
const judgeUnchangedScalar = mutate(payload, `IF jsonb_typeof(v_n) = 'string' AND v_n IS DISTINCT FROM v_o THEN`, `IF jsonb_typeof(v_n) = 'string' THEN`, 'judge-unchanged-scalar')
const judgeKeptElements = mutate(payload, `WHERE e IS NOT NULL AND NOT coalesce(jsonb_typeof(v_o) = 'array' AND v_o ? e, false);`, `WHERE e IS NOT NULL;`, 'judge-kept-elements')

// item 51: the parent guard
const parentAnyUpdate = mutate(payload, `IF NEW.parent_movement_id IS DISTINCT FROM OLD.parent_movement_id THEN`, `IF true THEN`, 'parent-any-update')
const parentServiceRefused = mutate(payload, `IF v_role IN ('', 'service_role') THEN`, `IF v_role IN ('') THEN`, 'parent-service-refused')
const parentPsqlRefused = mutate(payload, `IF v_role IN ('', 'service_role') THEN`, `IF v_role IN ('service_role') THEN`, 'parent-psql-refused')

// items 53 / 54: the CAS
const casOldNullOk = mutate(payload, `IF p_old IS NULL OR p_new IS NULL OR (SELECT`, `IF p_new IS NULL OR (SELECT`, 'cas-old-null-ok')
const casNewNotParsed = mutate(payload, `OR (SELECT pr.kind FROM public.movement_ref_parse(p_new) pr) <> 'private' THEN`, `THEN`, 'cas-new-not-parsed')
const casArrayNoMembership = mutate(payload, `WHERE id = $2 AND $3 = ANY (%I)'`, `WHERE id = $2'`, 'cas-array-no-membership')
const casArrayAppends = mutate(payload, `array_replace(%I, $3, $1)`, `array_append(%I, $1)`, 'cas-array-appends')
const casArrayViaScalar = mutate(payload, `IF v_kind = 'scalar' THEN\n    EXECUTE format('UPDATE`, `IF true THEN\n    EXECUTE format('UPDATE`, 'cas-array-via-scalar')
const casScalarViaArray = mutate(payload, `IF v_kind = 'scalar' THEN\n    EXECUTE format('UPDATE`, `IF false THEN\n    EXECUTE format('UPDATE`, 'cas-scalar-via-array')
const casNoIasPrefix = mutate(payload, `THEN p_new LIKE 'movement-documents/ias/%' OR `, `THEN `, 'cas-no-ias-prefix')
const casNoDisciplinePrefix = mutate(payload, ` OR left(p_new, length('movement-documents/discipline/ias_guard_explanation/')) = 'movement-documents/discipline/ias_guard_explanation/'`, '', 'cas-no-discipline-prefix')
// ==== #2193 NEW MUTATIONS END

export default {
  fixture,
  payload,
  arms: [
    {
      name: 'pre-fix: without the migration a session saves a reference to somebody else\'s attachment (today\'s hole)',
      payload: '',
      check: preFixChecks,
      expect: 'pass',
    },
    { name: 'bucket policies: own uid segment only, exact depth, admin-tier/supervisor only, active only; no SELECT/UPDATE/DELETE; one policy; bucket private 10 MB', check: policyChecks, expect: 'pass' },
    { name: 'forged references: foreign / moved / unknown / lookalike keys, legacy foreign URL, bare key, array element, admin denied; own, unchanged, cleared, service role pass', check: forgeChecks, expect: 'pass' },
    { name: 'shared parse fixture: movement_ref_parse == lib/movements/attachment-ref.fixture.json', check: parseChecks, expect: 'pass' },
    { name: 'legacy candidates: every existing raw/decoded candidate must be the caller\'s; IAS legacy namespace; query / fragment / space / traversal refused', check: legacyCandidateChecks, expect: 'pass' },
    { name: 'helper movement_document_ref_owned_by: same rules as the trigger, scopes, switch, service_role only', check: helperChecks, expect: 'pass' },
    { name: 'legacy switch true: own legacy URL accepted on movements and 3rd-day, foreign refused', check: legacyOnChecks, expect: 'pass' },
    { name: 'legacy switch false or missing: legacy URL refused (also in arrays), private still ok, unchanged legacy values still editable', check: legacyOffChecks, expect: 'pass' },
    { name: 'parent binding: supervisor / SA / admin / guard cannot re-parent (migrated attachment too); same parent and other columns fine; service role and psql repair', check: parentChecks, expect: 'pass' },
    { name: 'orphans: private raw-only + legacy raw/decoded; literal %41 through copy -> CAS -> orphan query -> claim; service role only', check: orphanChecks, expect: 'pass' },
    { name: 'CAS: scalar, array element, 3rd-day, IAS, conflict -> false, allowlist errors, retired target EW410, audit row, updated_at / edited_by unchanged', check: casChecks, expect: 'pass' },
    { name: 'CAS allowlist == the registry columns of the three tables (22), no other registry column', check: casParityChecks, expect: 'pass' },
    { name: 'catalog: trigger coverage and arguments == registry, attributes, grants, setting seeded', check: catalogChecks, expect: 'pass' },
    { name: 'idempotent: the migration applies twice', payload: payload + '\n' + payload, check: catalogChecks, expect: 'pass' },
    // ===== controls: each must go red ===================================================================================================
    { name: 'CONTROL no ownership check on a private key', payload: noOwnerCheck, check: forgeChecks, expectError: 'not refused' },
    { name: 'CONTROL ownerless (moved) objects count as the caller\'s', payload: nullOwnerOk, check: forgeChecks, expectError: 'not refused' },
    { name: 'CONTROL legacy URLs ignore the switch', payload: legacyIgnoresSwitch, check: legacyOffChecks, expectError: 'not refused' },
    { name: 'CONTROL legacy: an ownerless decoded candidate is skipped by bool_and (no NULL-safe owner test)', payload: legacyNullOwnerSkipped, check: legacyCandidateChecks, expectError: 'not refused' },
    { name: 'CONTROL legacy URL of someone else\'s object accepted', payload: legacyAnyOwner, check: forgeChecks, expectError: 'not refused' },
    { name: 'CONTROL legacy: ANY candidate owned is enough (own a%41 vouches for foreign aA)', payload: legacyAnyCandidate, check: legacyCandidateChecks, expectError: 'not refused' },
    { name: 'CONTROL the trigger acts for every role (service role refused too)', payload: allRoles, check: forgeChecks, expectError: 'not one you uploaded' },
    { name: 'CONTROL no namespace per column', payload: noNamespace, check: forgeChecks, expectError: 'not refused' },
    { name: 'CONTROL the parse accepts anything', payload: parseAnything, check: parseChecks, expectError: 'parse fixture' },
    { name: 'CONTROL trigger not attached to ias_records', payload: noIasTrigger, check: forgeChecks, expectError: 'trg_movement_attachment_ref must be on the three tables' },
    { name: 'CONTROL no parent-binding trigger', payload: noParentTrigger, check: parentChecks, expectError: 'not refused' },
    { name: 'CONTROL admins may re-parent', payload: parentAdminsPass, check: parentChecks, expectError: 'not refused' },
    { name: 'CONTROL supervisors and SAs may re-parent', payload: parentSupervisorsPass, check: parentChecks, expectError: 'not refused' },
    { name: 'CONTROL policy ignores the uid segment', payload: policyAnyUid, check: policyChecks, expectError: 'not refused' },
    { name: 'CONTROL policy admits any role', payload: policyAnyRole, check: policyChecks, expectError: 'not refused' },
    { name: 'CONTROL policy admits any depth', payload: policyAnyDepth, check: policyChecks, expectError: 'not refused' },
    { name: 'CONTROL a SELECT policy on the bucket', inject: `CREATE POLICY md_select ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'movement-documents');`, check: policyChecks, expectError: 'SELECT must see nothing' },
    { name: 'CONTROL orphan matching decodes private references too', payload: decodedPrivate, check: orphanChecks, expectError: 'orphan list before the rewrite' },
    { name: 'CONTROL orphan listing ignores legacy references', payload: orphanIgnoresLegacy, check: orphanChecks, expectError: 'orphan list before the rewrite' },
    { name: 'CONTROL CAS without an allowlist', payload: casNoAllowlist, check: casChecks, expectError: 'not refused' },
    { name: 'CONTROL CAS allowlist loses a column', payload: casDropsColumn, check: casParityChecks, expectError: 'cas allowlist is missing' },
    { name: 'CONTROL CAS without a namespace', payload: casNoNamespace, check: casChecks, expectError: 'not refused' },
    { name: 'CONTROL CAS does not compare the old value', payload: casNoCompare, check: casChecks, expectError: 'cas results' },
    { name: 'CONTROL CAS reopened to authenticated', inject: 'GRANT EXECUTE ON FUNCTION public.movement_attachment_cas(text, uuid, text, text, text) TO authenticated;', check: catalogChecks, expectError: 'movement functions open to a session role' },
    { name: 'CONTROL orphan function reopened to authenticated', inject: 'GRANT EXECUTE ON FUNCTION public.get_orphan_movement_document_paths(integer) TO authenticated;', check: orphanChecks, expectError: 'orphan function: service_role only' },
    // ===== #2193 (PR B) ===============================================================================================================
    // -- item 45: bucket settings (the MIME allowlist had no assertion at all)
    { name: '#2193 item 45: bucket private, 10 MB, exact MIME allowlist', check: bucketChecks, expect: 'pass' },
    { name: '#2193 item 45: re-apply over a stale public / small / html-only bucket row restores the settings', setup: staleBucket, check: bucketChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 45 bucket public', inject: `UPDATE storage.buckets SET public = true WHERE id = 'movement-documents';`, check: bucketChecks, expectError: '#2193 item 45 the bucket is private' },
    { name: 'CONTROL #2193 item 45 bucket size limit raised', inject: `UPDATE storage.buckets SET file_size_limit = 52428800 WHERE id = 'movement-documents';`, check: bucketChecks, expectError: '#2193 item 45 the bucket size limit is 10 MB' },
    { name: 'CONTROL #2193 item 45 MIME allowlist removed (any type)', inject: `UPDATE storage.buckets SET allowed_mime_types = NULL WHERE id = 'movement-documents';`, check: bucketChecks, expectError: '#2193 item 45 the MIME allowlist' },
    { name: 'CONTROL #2193 item 45 MIME allowlist admits text/html', payload: mimeExtra, check: bucketChecks, expectError: '#2193 item 45 the MIME allowlist' },
    { name: 'CONTROL #2193 item 45 MIME allowlist loses application/pdf', payload: mimeMissing, check: bucketChecks, expectError: '#2193 item 45 the MIME allowlist' },
    { name: 'CONTROL #2193 item 45 re-apply keeps a stale MIME list', setup: staleBucket, payload: staleMimeKept, check: bucketChecks, expectError: '#2193 item 45 the MIME allowlist' },
    { name: 'CONTROL #2193 item 45 re-apply keeps a stale size limit (the postcondition names it)', setup: staleBucket, payload: staleSizeKept, check: bucketChecks, expectError: 'movement-documents must exist, private, 10 MB' },
    { name: 'CONTROL #2193 item 45 re-apply keeps a stale public flag (the postcondition names it)', setup: staleBucket, payload: stalePublicKept, check: bucketChecks, expectError: 'movement-documents must exist, private, 10 MB' },
    // -- item 48: a legacy URL naming no existing object
    { name: '#2193 item 48: a legacy URL naming no existing object is refused (helper and trigger)', check: ghostChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 48 legacy: zero existing objects pass (count(o.name) > 0 dropped)', payload: legacyCountDropped, check: ghostChecks, expectError: '#2193 item 48 helper: a legacy URL naming no existing object is refused' },
    // -- item 52: orphan listing rules
    { name: '#2193 item 52: orphans - bucket, size present, 8-day grace, order (size desc, name), limit floor / default', check: orphanRuleChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 52 orphan list spans every bucket', payload: orphanAnyBucket, check: orphanRuleChecks, expectError: '#2193 item 52 only the movement-documents bucket is listed' },
    { name: 'CONTROL #2193 item 52 orphan list includes objects without a size', payload: orphanNoSize, check: orphanRuleChecks, expectError: '#2193 item 52 an object without a size is not listed' },
    { name: 'CONTROL #2193 item 52 grace period shortened to a day', payload: orphanGraceShort, check: orphanRuleChecks, expectError: '#2193 item 52 an object younger than the grace period is not listed' },
    { name: 'CONTROL #2193 item 52 grace period stretched to 20 days', payload: orphanGraceLong, check: orphanRuleChecks, expectError: '#2193 item 52 an object older than the grace period is listed' },
    { name: 'CONTROL #2193 item 52 order ascending', payload: orphanAscending, check: orphanRuleChecks, expectError: '#2193 item 52 order: the largest object (numeric size) comes first' },
    { name: 'CONTROL #2193 item 52 order compares the size as text', payload: orphanTextOrder, check: orphanRuleChecks, expectError: '#2193 item 52 order: the largest object (numeric size) comes first' },
    { name: 'CONTROL #2193 item 52 order reverses the name tiebreak', payload: orphanReversedTiebreak, check: orphanRuleChecks, expectError: '#2193 item 52 order: equal sizes are ordered by name' },
    { name: 'CONTROL #2193 item 52 no LIMIT', payload: orphanNoLimit, check: orphanRuleChecks, expectError: '#2193 item 52 limit: a limit of 2 returns 2 rows' },
    { name: 'CONTROL #2193 item 52 limit floor of one row dropped', payload: orphanLimitFloor, check: orphanRuleChecks, expectError: '#2193 item 52 limit: zero or negative is floored to one row' },
    { name: 'CONTROL #2193 item 52 NULL limit default shrunk', payload: orphanLimitDefault, check: orphanRuleChecks, expectError: '#2193 item 52 limit: NULL falls back to the 5000 default' },
    // -- item 56: the seed must not overwrite an owner's later value
    { name: '#2193 item 56: an owner false survives a re-apply of the migration', payload: payload + '\n' + setFalse + '\n' + payload, check: keepFalseChecks, expect: 'pass' },
    { name: '#2193 item 56: a pre-existing false is not overwritten by the first apply', setup: `INSERT INTO public.app_settings (key, value) VALUES ('movement.legacy_public_refs', 'false');`, check: keepFalseChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 56 the seed overwrites on re-apply', payload: seedOverwrites + '\n' + setFalse + '\n' + seedOverwrites, check: keepFalseChecks, expectError: '#2193 item 56 an owner false survives a re-apply of the migration' },
    { name: 'CONTROL #2193 item 56 the seed overwrites a pre-existing false', setup: `INSERT INTO public.app_settings (key, value) VALUES ('movement.legacy_public_refs', 'false');`, payload: seedOverwrites, check: keepFalseChecks, expectError: '#2193 item 56 an owner false survives a re-apply of the migration' },
    // -- item 55: every movement function reopened one by one (catalogChecks asserts all six closed to anon / authenticated)
    ...GRANT_TARGETS.flatMap(([fn, sig]) => ['authenticated', 'anon', 'PUBLIC'].map((to) => (
      { name: `CONTROL #2193 item 55 ${fn} reopened to ${to}`, inject: `GRANT EXECUTE ON FUNCTION public.${sig} TO ${to};`, check: catalogChecks, expectError: 'movement functions open to a session role' }))),
    // -- items 43 / 44: policy conjuncts
    { name: '#2193 items 43 / 44: policy - active, bucket, both prefixes, ias uid and depth', check: policyRuleChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 43 policy admits an inactive user', payload: policyNoActive, check: policyRuleChecks, expectError: '#2193 item 43 an inactive supervisor is denied' },
    { name: 'CONTROL #2193 item 44 policy applies to every bucket', payload: policyAnyBucket, check: policyRuleChecks, expectError: '#2193 item 44 the policy is bound to the movement-documents bucket' },
    { name: 'CONTROL #2193 item 44 policy ignores the guard-movements prefix', payload: policyAnyGmPrefix, check: policyRuleChecks, expectError: '#2193 item 44 the guard-movements prefix is required' },
    { name: 'CONTROL #2193 item 44 policy ignores the ias prefix', payload: policyAnyIasPrefix, check: policyRuleChecks, expectError: '#2193 item 44 the ias prefix is required' },
    { name: 'CONTROL #2193 item 44 ias branch ignores the uid segment', payload: policyIasAnyUid, check: policyRuleChecks, expectError: '#2193 item 44 ias branch - only the own uid segment' },
    { name: 'CONTROL #2193 item 44 ias branch admits any depth', payload: policyIasAnyDepth, check: policyRuleChecks, expectError: '#2193 item 44 ias branch - exactly two folders' },
    // -- item 46: movement_ref_parse rules one at a time
    { name: '#2193 item 46: movement_ref_parse - allowlist, dot / double-slash / trailing-slash segments (private and legacy), encoded forms, empty', check: parseRuleChecks, expect: 'pass' },
    ...parseControls.map(([n, p, label]) => ({ name: `CONTROL #2193 item 46 ${n}`, payload: p, check: parseRuleChecks, expectError: `#2193 item 46 ${label}` })),
    // -- items 47 / 50: scope validation, prefix mapping, scope by table
    { name: '#2193 item 47: ref_owned_by - scope validation and the scope to prefix mapping (private and legacy)', check: scopeChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 47 an unknown scope is accepted', payload: scopeUnknownOk, check: scopeChecks, expectError: '#2193 item 47 an unknown scope is refused' },
    { name: 'CONTROL #2193 item 47 a NULL scope is accepted', payload: scopeNullOk, check: scopeChecks, expectError: '#2193 item 47 a NULL scope is refused' },
    { name: 'CONTROL #2193 item 47 the private prefix mapping is swapped', payload: privMapSwapped, check: scopeChecks, expectError: '#2193 item 47 private - the movement scope maps to guard-movements' },
    { name: 'CONTROL #2193 item 47 the legacy prefix mapping is swapped', payload: legMapSwapped, check: scopeChecks, expectError: '#2193 item 47 legacy - the movement scope maps to guard-movements' },
    { name: '#2193 item 50: the trigger scopes ias_records to ias and the other tables to movement', check: scopeTableChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 50 ias_records judged in the movement scope', payload: iasTableMovementScope, check: scopeTableChecks, expectError: '#2193 item 50 ias_records is judged in the ias scope' },
    { name: 'CONTROL #2193 item 50 movement tables judged in the ias scope', payload: movementTableIasScope, check: scopeTableChecks, expectError: '#2193 item 50 the movement tables are judged in the movement scope' },
    // -- item 49: only NEW values are judged
    { name: '#2193 item 49: the trigger judges only new scalar values and new array elements', check: newOnlyChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 49 an unchanged scalar is judged again', payload: judgeUnchangedScalar, check: newOnlyChecks, expectError: '#2193 item 49 scalar - an unchanged foreign value is not judged again' },
    { name: 'CONTROL #2193 item 49 kept array elements are judged again', payload: judgeKeptElements, check: newOnlyChecks, expectError: '#2193 item 49 array - elements already in the old row are not judged again' },
    // -- item 51: the parent guard
    { name: '#2193 item 51: parent guard - same parent allowed, service_role and no claim pass', check: parentRuleChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 51 the guard refuses an update that keeps the parent', payload: parentAnyUpdate, check: parentRuleChecks, expectError: '#2193 item 51 an update that keeps the parent is accepted' },
    { name: 'CONTROL #2193 item 51 the guard refuses service_role', payload: parentServiceRefused, check: parentRuleChecks, expectError: '#2193 item 51 service_role may re-parent' },
    { name: 'CONTROL #2193 item 51 the guard refuses psql with no claim', payload: parentPsqlRefused, check: parentRuleChecks, expectError: '#2193 item 51 psql with no claim may re-parent' },
    // -- items 53 / 54: the CAS
    { name: '#2193 item 53: CAS - NULL old, new must parse as private, array membership and replace, scalar branch', check: casRuleChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 53 CAS accepts a NULL old value', payload: casOldNullOk, check: casRuleChecks, expectError: '#2193 item 53 a NULL old value is refused' },
    { name: 'CONTROL #2193 item 53 CAS does not require a private-parsing new value', payload: casNewNotParsed, check: casRuleChecks, expectError: '#2193 item 53 a new value with a dot segment is refused' },
    { name: 'CONTROL #2193 item 53 CAS array branch does not require the old element', payload: casArrayNoMembership, check: casRuleChecks, expectError: '#2193 item 53 array branch - an old element that is not in the array returns false' },
    { name: 'CONTROL #2193 item 53 CAS array branch appends instead of replacing', payload: casArrayAppends, check: casRuleChecks, expectError: '#2193 item 53 array branch - only the matching element is replaced' },
    { name: 'CONTROL #2193 item 53 CAS sends array columns through the scalar branch', payload: casArrayViaScalar, check: casRuleChecks, expectError: 'operator does not exist' },
    { name: 'CONTROL #2193 item 53 CAS sends scalar columns through the array branch', payload: casScalarViaArray, check: casRuleChecks, expectError: 'array_replace' },
    { name: '#2193 item 54: CAS accepts both IAS namespaces (ias/ and discipline/ias_guard_explanation/)', check: casIasChecks, expect: 'pass' },
    { name: 'CONTROL #2193 item 54 CAS drops the ias/ namespace of the IAS column', payload: casNoIasPrefix, check: casIasChecks, expectError: '#2193 item 54 the ias namespace is accepted for the IAS column' },
    { name: 'CONTROL #2193 item 54 CAS drops the moved discipline namespace of the IAS column', payload: casNoDisciplinePrefix, check: casIasChecks, expectError: '#2193 item 54 the moved discipline namespace is accepted for the IAS column' },
    // ==== #2193 NEW ARMS END
  ],
}
