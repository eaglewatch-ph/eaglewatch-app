// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270401100300_reference_check_same_object: enforce_storage_ref_not_retired treats a link rewritten to another form of the same object as
// no new reference, and checks a value with an app link form for the one object it opens. Proved on the fixture of
// 20261019121900-storage-retirements.mjs (imported, never edited): every non-control arm of that spec runs again on the new body
// (its benchmark is replaced by one that compares the two bodies).
import fs from 'node:fs'
import base from './20261019121900-storage-retirements.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const BASE_MIG = fs.readFileSync('supabase/migrations/20261019121900_storage_retirements.sql', 'utf8')
const CANON = fs.readFileSync('supabase/migrations/20270401100000_media_link_canonical.sql', 'utf8')
const MIG = fs.readFileSync('supabase/migrations/20270401100300_reference_check_same_object.sql', 'utf8')
const ROWS = JSON.parse(fs.readFileSync('lib/storage/media-ref.fixture.json', 'utf8'))
// The reader of stored values as it is live (20270314100000 reads the app link too): the marker trigger and the claim side use it.
const LIVE = fs.readFileSync('supabase/migrations/20270314100000_media_link_cleanup.sql', 'utf8')
const CAND_HEAD = 'CREATE OR REPLACE FUNCTION public.storage_ref_candidates('
const candAt = LIVE.indexOf(CAND_HEAD)
if (candAt < 0) throw new Error('fixture: the live storage_ref_candidates text moved')
const CANDIDATES = `${LIVE.slice(candAt, LIVE.indexOf('$function$;', candAt))}$function$;
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_ref_candidates') = '4e193cb5dd1ecddefa85d1a9f64429c6'`, 'fixture: not the live storage_ref_candidates')}`
const PRED = `${BASE_MIG}\n${CANDIDATES}\n${CANON}`
const NEW = `${PRED}\n${MIG}`

const HOST = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const pub = (k) => q(HOST + k)
const app = (k) => q(`/media/photos/${k}`)
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const retire = (name, purpose = 'orphan') => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ('photos', ${q(name)}, ${q(purpose)}, 'removed', '${RUN}', now());`
const refused = (sql, label) => `DO $x$ BEGIN ${sql} RAISE EXCEPTION 'not refused: ${label}'; EXCEPTION WHEN SQLSTATE 'EW410' THEN NULL; END $x$;`

// ---- an upsert over a legacy row, with only the alternate spelling in the ledger -----------------------------------------------------
const upsert = (as, n) => {
  const k = `same/upsert-${n}.jpg`
  return `
${asPostgres}
INSERT INTO public.dar_entries (id, photo_urls) VALUES (${900 + n}, ARRAY[${pub(k)}]);
${retire(`/media/photos/${k}`)}
${as}
INSERT INTO public.dar_entries (id, photo_urls) VALUES (${900 + n}, ARRAY[${app(k)}])
  ON CONFLICT (id) DO UPDATE SET photo_urls = EXCLUDED.photo_urls;
${assert(`(SELECT photo_urls[1] FROM public.dar_entries WHERE id = ${900 + n}) = ${app(k)}`, 'upsert: the replay over an intact photo must be saved')}
${asPostgres}
`
}
const upsertChecks = `${upsert(asAuth(1), 1)}\n${upsert(asService, 2)}`

// ---- a really retired object is still refused or stamped ---------------------------------------------------------------------------
const gone = 'same/gone.jpg'
const retiredChecks = `
INSERT INTO public.guard_uirs (id, photo_url, photo_urls) VALUES (910, ${pub('same/kept.jpg')}, ARRAY[${pub('same/kept.jpg')}]);
INSERT INTO public.guard_soundoffs (id, photo_url) VALUES (910, ${pub('same/kept-s.jpg')});
${retire(gone)}
${asAuth(1)}
${refused(`INSERT INTO public.guard_uirs (photo_url) VALUES (${app(gone)});`, 'new row')}
${refused(`UPDATE public.guard_uirs SET photo_url = ${app(gone)} WHERE id = 910;`, 'another object in a scalar')}
${refused(`UPDATE public.guard_uirs SET photo_urls = ARRAY[${app('same/kept.jpg')}, ${app(gone)}] WHERE id = 910;`, 'another object in an array')}
UPDATE public.guard_uirs SET photo_urls = ARRAY[${app('same/kept.jpg')}] WHERE id = 910;
UPDATE public.guard_soundoffs SET photo_url = ${app(gone)} WHERE id = 910;
${asPostgres}
${assert(`(SELECT photo_lost_reason FROM public.guard_soundoffs WHERE id = 910) = 'retired_before_save'`, 'retired: a sound-off moved to a retired object must be stamped')}
`

// ---- the same object, written another way, leaves the markers alone ----------------------------------------------------------------
const marker = (id, want, label) => assert(`(SELECT (photo_lost_at, photo_lost_reason) IS NOT DISTINCT FROM (${want}) FROM public.guard_soundoffs WHERE id = ${id})`, label)
const WHEN = `'2026-02-03T04:05:06Z'::timestamptz`
const markerChecks = `
INSERT INTO public.guard_soundoffs (id, photo_url) VALUES (920, ${pub('same/alt.jpg')}), (921, ${pub('same/aged.jpg')});
${retire('/media/photos/same/alt.jpg')}
${asService}
UPDATE public.guard_soundoffs SET photo_url = ${app('same/alt.jpg')} WHERE id = 920;
${asPostgres}
${marker(920, `NULL::timestamptz, NULL::text`, 'same object: an alternate name in the ledger must not stamp an intact photo')}
-- convert, then retention, then restore: retention's date and reason stay
UPDATE public.guard_soundoffs SET photo_url = ${app('same/aged.jpg')} WHERE id = 921;
${retire('same/aged.jpg', 'retention')}
UPDATE public.guard_soundoffs SET photo_lost_at = ${WHEN}, photo_lost_reason = 'retention' WHERE id = 921;
${asService}
UPDATE public.guard_soundoffs SET photo_url = ${pub('same/aged.jpg')} WHERE id = 921;
${asPostgres}
${marker(921, `${WHEN}, 'retention'`, 'same object: restoring the old form must keep the retention date and reason')}
`
// a table that refuses (EW410), with a ledger row for the very object it already holds
const documentChecks = `
INSERT INTO public.guard_uirs (id, photo_url, photo_urls) VALUES (930, ${pub('same/doc.jpg')}, ARRAY[${pub('same/doc.jpg')}]);
${retire('same/doc.jpg')}
${asAuth(1)}
UPDATE public.guard_uirs SET photo_url = ${app('same/doc.jpg')}, photo_urls = ARRAY[${app('same/doc.jpg')}] WHERE id = 930;
UPDATE public.guard_uirs SET photo_url = ${pub('same/doc.jpg')}, photo_urls = ARRAY[${pub('same/doc.jpg')}] WHERE id = 930;
${asPostgres}
`

// ---- the whole shared fixture, old body against new -------------------------------------------------------------------------------
const HEAD = 'CREATE OR REPLACE FUNCTION public.enforce_storage_ref_not_retired()'
const from = BASE_MIG.indexOf(HEAD)
const OLD_FN = `${BASE_MIG.slice(from, BASE_MIG.indexOf('$function$;', from)).replace(HEAD, 'CREATE OR REPLACE FUNCTION public.zz_barrier_old()')}$function$;`
const differential = `
${OLD_FN}
CREATE TABLE public.zz_old (id bigserial PRIMARY KEY, v text);
CREATE TABLE public.zz_new (id bigserial PRIMARY KEY, v text);
CREATE TRIGGER a_old BEFORE INSERT OR UPDATE OF v ON public.zz_old FOR EACH ROW EXECUTE FUNCTION public.zz_barrier_old('v', 'scalar', 'photos');
CREATE TRIGGER a_new BEFORE INSERT OR UPDATE OF v ON public.zz_new FOR EACH ROW EXECUTE FUNCTION public.enforce_storage_ref_not_retired('v', 'scalar', 'photos');
CREATE FUNCTION public.zz_try(p_tbl text, p_old text, p_new text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE v_id bigint;
BEGIN
  BEGIN
    IF p_old IS NULL THEN
      EXECUTE format('INSERT INTO public.%I (v) VALUES ($1)', p_tbl) USING p_new;
    ELSE
      -- the old value is planted with no check, then changed with it
      EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER USER', p_tbl);
      EXECUTE format('INSERT INTO public.%I (v) VALUES ($1) RETURNING id', p_tbl) INTO v_id USING p_old;
      EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER USER', p_tbl);
      EXECUTE format('UPDATE public.%I SET v = $1 WHERE id = $2', p_tbl) USING p_new, v_id;
    END IF;
  EXCEPTION WHEN SQLSTATE 'EW410' THEN RETURN 'refused';
  END;
  RETURN 'saved';
END $f$;
DO $diff$
DECLARE
  e jsonb;
  c jsonb;
  v text;
  v_old text;
  v_link text;
  a text;
  b text;
  v_same boolean;
  v_alt boolean;
  n_same integer := 0;
  n_alt integer := 0;
  n integer := 0;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements($fixture$${JSON.stringify(ROWS)}$fixture$::jsonb) AS t(x) LOOP
    v := e->>'value';
    v_link := public.media_link_canonical(v, 'photos');
    FOR c IN SELECT x FROM jsonb_array_elements(e->'sql') AS t(x) LOOP
      INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at)
        VALUES (c->>0, c->>1, 'orphan', 'removed', '${RUN}', now()) ON CONFLICT DO NOTHING;
      FOREACH v_old IN ARRAY ARRAY[NULL, coalesce(${q(HOST)} || substr(v_link, length('/media/photos/') + 1), v), 'same/unrelated.jpg'] LOOP
        CONTINUE WHEN v_old = v;
        a := public.zz_try('zz_old', v_old, v);
        b := public.zz_try('zz_new', v_old, v);
        n := n + 1;
        IF a IS DISTINCT FROM b THEN
          v_same := coalesce(public.media_link_canonical(v_old, 'photos') = v_link, false);
          v_alt := coalesce(v_link <> '/media/' || (c->>0) || '/' || (c->>1), false);
          IF NOT (a = 'refused' AND b = 'saved' AND (v_same OR v_alt)) THEN
            RAISE EXCEPTION 'differential: row [%], retired %, old %: % became %', e->>'name', c, v_old, a, b;
          END IF;
          n_same := n_same + v_same::int;
          n_alt := n_alt + (v_alt AND NOT v_same)::int;
        END IF;
      END LOOP;
      DELETE FROM public.storage_retirements WHERE bucket_id = c->>0 AND name = c->>1;
    END LOOP;
  END LOOP;
  IF n = 0 OR n_same = 0 OR n_alt = 0 THEN RAISE EXCEPTION 'differential: nothing compared (% runs, % same object, % alternate name)', n, n_same, n_alt; END IF;
END $diff$;
`

const noPost = MIG.slice(0, MIG.indexOf('-- ---- 2. postcondition'))
const mutate = (fromText, to, label) => {
  const parts = noPost.split(fromText)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${fromText.slice(0, 80)}, found ${parts.length - 1}`)
  return `${PRED}\n${parts.join(to)}`
}
const SAME = 'IF NOT coalesce(v_link = public.media_link_canonical(v_old ->> v_col, v_bkt), false) THEN'
const noShortcut = mutate(SAME, 'IF true THEN', 'shortcut')
const noOneObject = mutate('unnest(v_refs, v_bks, v_links) AS u(ref, bk, link)', '(SELECT r.ref, r.bk, NULL::text AS link FROM unnest(v_refs, v_bks) AS r(ref, bk)) AS u', 'one-object')
const tooLoose = mutate(SAME, `IF NOT coalesce(TG_OP = 'UPDATE' AND v_link IS NOT NULL, false) THEN`, 'loose')

const pairwise = mutate('m.link = ANY (v_olds)', '(SELECT bool_or(public.media_link_canonical(o, v_bkt) = m.link) FROM jsonb_array_elements_text(v_o) AS o CROSS JOIN generate_series(1, 5))', 'pairwise')

// ---- speed, against the body it replaces ------------------------------------------------------------------------------------------
// Both bodies run on the same server, in turns, and the fastest of four rounds counts: a slow machine slows both, a slower body only one.
// (The earlier spec's fixed 2 ms per row measured the machine: 0.6 ms on one, 2.2 ms on another, for the same code.)
// The too-slow control only has to cross the ratio, so it runs fewer rounds and updates fewer rows, to stay far under the session limit.
const MAX_RATIO = 3
const speed = (rounds, rows) => `
${OLD_FN}
CREATE TABLE public.zz_speed_old (id integer PRIMARY KEY, v text, vs text[]);
CREATE TABLE public.zz_speed_new (id integer PRIMARY KEY, v text, vs text[]);
CREATE TRIGGER a_old BEFORE INSERT OR UPDATE OF v, vs ON public.zz_speed_old FOR EACH ROW EXECUTE FUNCTION public.zz_barrier_old('v', 'scalar', 'photos', 'vs', 'array', 'photos');
CREATE TRIGGER a_new BEFORE INSERT OR UPDATE OF v, vs ON public.zz_speed_new FOR EACH ROW EXECUTE FUNCTION public.enforce_storage_ref_not_retired('v', 'scalar', 'photos', 'vs', 'array', 'photos');
RESET client_min_messages;
DO $speed$
DECLARE
  t text;
  t0 timestamptz;
  r integer;
  ins jsonb := '{}';
  upd jsonb := '{}';
  ms numeric;
  ins_ratio numeric;
  upd_ratio numeric;
BEGIN
  FOR r IN 0..${rounds} LOOP   -- round 0 warms both bodies up and is not counted
    FOREACH t IN ARRAY ARRAY['zz_speed_old', 'zz_speed_new'] LOOP
      t0 := clock_timestamp();
      EXECUTE format('INSERT INTO public.%I (id, v) SELECT g, $1 || g FROM generate_series(1, 2000) g', t) USING ${q(`${HOST}speed/`)} || r || '-';
      ms := extract(epoch FROM clock_timestamp() - t0) * 1000;
      IF r > 0 THEN ins := ins || jsonb_build_object(t, least(ms, (ins ->> t)::numeric)); END IF;
      EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER USER', t);
      EXECUTE format('UPDATE public.%I SET vs = (SELECT array_agg($1 || id || ''-a'' || e) FROM generate_series(1, 10) e) WHERE id <= ${rows}', t) USING ${q(`${HOST}speed/`)} || r || '-';
      EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER USER', t);
      t0 := clock_timestamp();
      EXECUTE format('UPDATE public.%I SET vs = (SELECT array_agg($1 || id || ''-b'' || e) FROM generate_series(1, 10) e) WHERE id <= ${rows}', t) USING ${q(`${HOST}speed/`)} || r || '-';
      ms := extract(epoch FROM clock_timestamp() - t0) * 1000;
      IF r > 0 THEN upd := upd || jsonb_build_object(t, least(ms, (upd ->> t)::numeric)); END IF;
      EXECUTE format('TRUNCATE public.%I', t);
    END LOOP;
  END LOOP;
  ins_ratio := round((ins ->> 'zz_speed_new')::numeric / (ins ->> 'zz_speed_old')::numeric, 2);
  upd_ratio := round((upd ->> 'zz_speed_new')::numeric / (upd ->> 'zz_speed_old')::numeric, 2);
  RAISE NOTICE 'SPEED old and new body, ms: 2000 inserts %, ${rows} updates of a 10-link array %; ratios % and %', ins, upd, ins_ratio, upd_ratio;
  IF ins_ratio IS NULL OR upd_ratio IS NULL OR ins_ratio >= ${MAX_RATIO} OR upd_ratio >= ${MAX_RATIO} THEN
    RAISE EXCEPTION 'speed: the new body takes ${MAX_RATIO} times as long as the old one or more (insert %, array update %)', ins_ratio, upd_ratio;
  END IF;
END $speed$;
`

// every arm of the earlier spec that is not a control, on that spec's own chain with the new body on top (its own payload, when it has one,
// gets the new migration on top). Its benchmark is replaced by the speed arm above.
const ON_BASE = `${BASE_MIG}\n${CANON}\n${MIG}`
const again = base.arms
  .filter((a) => !/CONTROL|^pre-fix|^benchmark: /.test(a.name))
  .map((a) => ({ ...a, payload: a.payload === undefined ? ON_BASE : `${a.payload}\n${CANON}\n${MIG}` }))

export default {
  ...base,
  payload: NEW,
  arms: [
    ...again,
    { name: 'same object: a replayed upsert over a legacy row is saved although the alternate name is retired (authenticated, service_role)', check: upsertChecks, expect: 'pass' },
    { name: 'retired: a new row, a changed scalar and a new array element are still refused; a sound-off is still stamped', check: retiredChecks, expect: 'pass' },
    { name: 'same object: sound-off markers are untouched, and retention date and reason survive convert and restore', check: markerChecks, expect: 'pass' },
    { name: 'same object: a row of a refusing table with a ledger row converts and restores', check: documentChecks, expect: 'pass' },
    { name: 'differential: over the shared fixture the new body differs only for the same object or a retired alternate name', check: differential, expect: 'pass' },
    { name: `speed: the new body takes less than ${MAX_RATIO} times as long as the old one, for an insert and for a 10-link array update`, setup: 'SET client_min_messages = warning;', check: speed(4, 500), expect: 'pass' },
    { name: 'CONTROL a body that reads every old link again, five times, for each new one is too slow', payload: pairwise, setup: 'SET client_min_messages = warning;', check: speed(2, 50), expectError: 'speed: the new body takes' },
    { name: 're-apply is a no-op: the guard accepts this file own body', payload: `${NEW}\n${MIG}`, check: upsertChecks, expect: 'pass' },
    { name: 'predecessor guard: a changed function makes the migration raise and change nothing', payload: `${PRED}\nCREATE OR REPLACE FUNCTION public.enforce_storage_ref_not_retired() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$ BEGIN RETURN NEW; END $f$;\n${MIG}`, check: '', expectError: 'guard_reference_same_object: enforce_storage_ref_not_retired is not the body' },
    { name: 'CONTROL without the same-object shortcut a restore stamps an intact row', payload: noShortcut, check: markerChecks, expectError: 'same object: ' },
    { name: 'CONTROL without the one-object rule the replayed upsert is refused', payload: noOneObject, check: upsertChecks, expectError: 'storage_ref_retired' },
    { name: 'CONTROL a shortcut that skips any changed link lets a retired object in', payload: tooLoose, check: retiredChecks, expectError: 'not refused: another object in a scalar' },
  ],
}
