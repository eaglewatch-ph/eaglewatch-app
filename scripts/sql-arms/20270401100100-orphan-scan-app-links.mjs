// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270401100100_orphan_scan_app_links: get_orphan_storage_paths gets a cheap branch for the app link /media/photos/<key>. It is the
// pre-filter of a job that deletes files, so a photo in use that starts being listed is the bad direction. Proved on top of the fixture chain
// of 20270320100100-orphan-photo-scan-cheaper.mjs (imported, never edited), whose every-form and every-column checks run again on this body.
// The one intended difference: an object whose own NAME starts with "/media/photos/" (the storage API writes no name with a leading slash)
// was kept by the old body because the whole link was also in its list. storage_retire_claim is unchanged and still counts that name.
import fs from 'node:fs'
import prev from './20270320100100-orphan-photo-scan-cheaper.mjs'
import { assert } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20270401100100_orphan_scan_app_links.sql', 'utf8')
const PREV_MIG = fs.readFileSync('supabase/migrations/20270320100100_orphan_photo_scan_cheaper.sql', 'utf8')
const ROWS = JSON.parse(fs.readFileSync('lib/storage/media-ref.fixture.json', 'utf8'))
const PRED = prev.payload
const NEW = `${PRED}\n${MIG}`
const HEAD = 'CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths('
const start = PREV_MIG.indexOf(HEAD)
const end = PREV_MIG.indexOf('$function$;', start)
if (start < 0 || end < 0) throw new Error('the previous get_orphan_storage_paths text was not found')
const PREV_COPY = `${PREV_MIG.slice(start, end).replace(HEAD, 'CREATE OR REPLACE FUNCTION public.zz_orphan_prev(')}$function$;
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE proname = 'zz_orphan_prev') = 'ca23ddc0e9996a3da5687e38f1488f92'`, 'equality: the copy is not the previous body')}`

const HOST = 'https://demo.supabase.co'
const decoded = (s) => { try { return decodeURIComponent(s) } catch { return s } }
const namesOf = (row) => {
  const stripped = row.value.replace(/^https?:\/\/[^/]+\/storage\/v1\/object\/(public\/)?photos\//, '')
  const bare = stripped.replace(/^(https?:\/\/[^/]+)?\/media\/photos\//, '')
  const forms = [row.value, stripped, bare, bare.split('?')[0].split('#')[0]]
  return [...forms, ...forms.map(decoded), ...row.sql.map(([, name]) => name), row.display?.[1]]
}
const NAMES = [...new Set(ROWS.flatMap(namesOf))]
  .filter((n) => n && !n.includes('\u0000') && n.length < 1000 && !n.startsWith('/media/photos/'))
// every fixture value in its own form, and, for a photos object, also as the app link and the public link of that object
const VALUES = [...new Set(ROWS.flatMap((r) => r.display?.[0] === 'photos'
  ? [r.value, `/media/photos/${r.display[1]}`, `${HOST}/storage/v1/object/public/photos/${r.display[1]}`]
  : [r.value]))]

const equality = `
${PREV_COPY}
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES
${NAMES.map((n) => `('photos', '${n.replace(/'/g, "''")}', '{"size": 1000}'::jsonb, now() - interval '30 days', now())`).join(',\n')}
ON CONFLICT (bucket_id, name) DO NOTHING;
DO $eq$
DECLARE
  v_value text;
  v_col text;
  v_id bigint;
  v_base integer;
  v_kept integer := 0;
  v_diff text[];
BEGIN
  v_base := (SELECT count(*) FROM public.get_orphan_storage_paths(100000));
  FOR v_value IN SELECT x FROM jsonb_array_elements_text($fixture$${JSON.stringify(VALUES)}$fixture$::jsonb) AS t(x) LOOP
    FOREACH v_col IN ARRAY ARRAY['scalar', 'array'] LOOP
      IF v_col = 'scalar' THEN
        INSERT INTO public.guard_uirs (photo_url) VALUES (v_value) RETURNING id INTO v_id;
      ELSE
        INSERT INTO public.guard_uirs (photo_urls) VALUES (ARRAY[v_value]) RETURNING id INTO v_id;
      END IF;
      v_diff := (SELECT coalesce(array_agg(d.side || d.name), ARRAY[]::text[]) FROM (
          SELECT 'only previous: ' AS side, x.name FROM (SELECT * FROM public.zz_orphan_prev(100000) EXCEPT ALL SELECT * FROM public.get_orphan_storage_paths(100000)) x
          UNION ALL
          SELECT 'only new: ', y.name FROM (SELECT * FROM public.get_orphan_storage_paths(100000) EXCEPT ALL SELECT * FROM public.zz_orphan_prev(100000)) y) d);
      IF cardinality(v_diff) > 0 THEN RAISE EXCEPTION 'equality: value [%] in a % column differs: %', v_value, v_col, v_diff; END IF;
      v_kept := v_kept + ((SELECT count(*) FROM public.get_orphan_storage_paths(100000)) < v_base)::int;
      DELETE FROM public.guard_uirs WHERE id = v_id;
    END LOOP;
  END LOOP;
  IF v_base = 0 OR v_kept < ${ROWS.length} THEN
    RAISE EXCEPTION 'equality: the fixture pass compared nothing worth comparing (% listed at the start, % values kept an object)', v_base, v_kept;
  END IF;
END $eq$;
`

const reused = (prefix) => {
  const arm = prev.arms.find((a) => a.name.startsWith(prefix))
  if (!arm) throw new Error(`no arm of the previous spec starts with: ${prefix}`)
  return { ...arm, payload: NEW }
}
const noPost = MIG.slice(0, MIG.indexOf('-- ---- 2. postcondition'))
const mutate = (from, to, label) => {
  const parts = noPost.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return `${PRED}\n${parts.join(to)}`
}
const foreign = `CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000) RETURNS TABLE(name text, size_bytes bigint, created_at timestamptz, folder text) LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT NULL::text, NULL::bigint, NULL::timestamptz, NULL::text WHERE false $f$;`
const BRANCH = `substr(ref, length('/media/photos/') + 1)`

export default {
  fixture: prev.fixture,
  payload: NEW,
  arms: [
    { name: 'equality: each fixture value, also as app link and public link, lists the same rows as the previous body', check: equality, expect: 'pass' },
    reused('equality: every reference form together'),
    reused('columns: each of the 46 columns'),
    reused('grants: service_role can call it'),
    { name: 're-apply is a no-op: the guard accepts this file own body', payload: `${NEW}\n${MIG}`, check: equality, expect: 'pass' },
    { name: 'predecessor guard: a foreign get_orphan_storage_paths makes the migration raise and change nothing', payload: `${PRED}\n${foreign}\n${MIG}`, check: '', expectError: 'guard_orphan_scan_app_links: get_orphan_storage_paths is not the body' },
    { name: 'CONTROL the app link branch cuts one character too many (every app link photo would be listed)', payload: mutate(BRANCH, `substr(ref, length('/media/photos/') + 2)`, 'branch'), check: equality, expectError: 'equality: value [' },
  ],
}
