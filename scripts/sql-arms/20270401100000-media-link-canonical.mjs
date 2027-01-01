// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270401100000_media_link_canonical: the SQL twin of parseMediaRef + mediaPath. lib/storage/media-ref.fixture.json is the shared source:
// the TypeScript test reads it on one side, the parity arm here on the other. A value the two read differently would be stored as one object
// and shown, or cleaned up, as another.
import fs from 'node:fs'
import { asService, asAuth, asPostgres, assert, slice } from './lib/kit.mjs'

const FILE = 'supabase/migrations/20270401100000_media_link_canonical.sql'
const MIG = fs.readFileSync(FILE, 'utf8')
const ROWS = JSON.parse(fs.readFileSync('lib/storage/media-ref.fixture.json', 'utf8'))
if (ROWS.length < 50) throw new Error(`fixture: expected the full shared fixture, got ${ROWS.length} rows`)

const parity = `
DO $parity$
DECLARE
  e jsonb;
  v_got text;
  v_want text;
  n integer := 0;
  v_read integer := 0;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements($fixture$${JSON.stringify(ROWS)}$fixture$::jsonb) AS t(x) LOOP
    v_want := CASE WHEN jsonb_typeof(e->'display') = 'array' THEN '/media/' || (e->'display'->>0) || '/' || (e->'display'->>1) END;
    v_got := public.media_link_canonical(e->>'value', e->>'default');
    IF v_got IS DISTINCT FROM v_want THEN RAISE EXCEPTION 'parity: row [%] returned % instead of %', e->>'name', v_got, v_want; END IF;
    IF v_got IS NOT NULL AND public.media_link_canonical(v_got, e->>'default') IS DISTINCT FROM v_got THEN
      RAISE EXCEPTION 'parity: the app link of row [%] is not read back as itself', e->>'name';
    END IF;
    n := n + 1;
    v_read := v_read + (v_got IS NOT NULL)::int;
  END LOOP;
  IF n <> ${ROWS.length} OR v_read = 0 OR v_read = n THEN RAISE EXCEPTION 'parity: compared % rows, % read', n, v_read; END IF;
  IF public.media_link_canonical(NULL, 'photos') IS NOT NULL THEN RAISE EXCEPTION 'parity: NULL must stay NULL'; END IF;
END $parity$;
`

const call = `public.media_link_canonical('a/b.jpg', 'photos') = '/media/photos/a/b.jpg'`
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const grants = `
${asAuth(1)}
${assert(call, 'grants: authenticated must be able to call it (the CCTV trigger runs as the caller)')}
${asService}
${assert(call, 'grants: service_role must be able to call it')}
${asAnon}
DO $x$ BEGIN PERFORM public.media_link_canonical('a/b.jpg', 'photos'); RAISE EXCEPTION 'not refused: anon'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END $x$;
${asPostgres}
`

const noPost = slice(FILE, MIG.split('\n')[0], '-- ---- 2. postcondition')
const mutate = (from, to, label) => {
  const parts = noPost.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return parts.join(to)
}
const foreign = `CREATE FUNCTION public.media_link_canonical(p_ref text, p_default_bucket text) RETURNS text LANGUAGE sql AS $f$ SELECT p_ref $f$;`

export default {
  fixture: 'GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;',
  payload: MIG,
  arms: [
    { name: 'parity: every shared fixture value gets the answer the TypeScript reader gives', check: parity, expect: 'pass' },
    { name: 'grants: authenticated and service_role can call it, anon cannot', check: grants, expect: 'pass' },
    { name: 're-apply is a no-op: the guard accepts this file own body', payload: `${MIG}\n${MIG}`, check: parity, expect: 'pass' },
    { name: 'predecessor guard: a foreign media_link_canonical makes the migration raise and change nothing', setup: foreign, check: '', expectError: 'guard_media_link_canonical: another media_link_canonical exists' },
    { name: 'CONTROL without the private document prefix rule', payload: mutate(`  ELSIF starts_with(p_ref, 'movement-documents/') THEN\n    RETURN NULL;\n`, '', 'documents'), check: parity, expectError: 'parity: row [private document reference]' },
    { name: 'CONTROL without the dot segment rule', payload: mutate(`\n     AND v_key !~ '(^|/)\\.\\.?(/|$)'`, '', 'dots'), check: parity, expectError: 'parity: row [' },
  ],
}
