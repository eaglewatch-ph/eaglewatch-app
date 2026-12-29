// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270314100000_media_link_cleanup + 20270314100100_media_access_log. Stored photo clean-up can no longer remove a photo that is still in use by a
// row that names it with the app link form /media/<bucket>/<key>. Proved on top of the fixture chain of 20270128100300-selfie-retention-mark-prefilter.mjs
// (imported, never edited: everything up to that file is applied) plus the live get_orphan_storage_paths of 20261019122000, so every body the
// migration's guard names is in place when the payload runs:
//   1. PARITY: storage_ref_candidates returns exactly the `sql` set of every row of lib/storage/media-ref.fixture.json (shared with the TypeScript reader).
//   2. CLAIM: aged objects named only by an app link (scalar, array, absolute, percent-encoded, two rows, a trashed row, the thumbnail only) cannot be
//      claimed, an aged true orphan can, the same key in photos and videos stays two objects, and the read-only pre-filter never lists a named object.
//      The photos objects a viewer opens behind the public prefix for a plain app link or a movement-documents/ value cannot be claimed either.
//   3. SHARED PHOTO: one public link and one app link; deleting either one of the two rows still refuses the claim, deleting both allows it.
//   4. BARRIER, two real sessions, both orders: writer first -> the claim skips the pair; claim first -> EW410, a sound-off keeps its time.
//   5. RETENTION: selfie_retention_eligible at a fixed cutoff and selfie_retention_mark read app links.
//   6. the predecessor guard, a re-apply (a switch turned off stays off), and media_access_log's grants and uniqueness.
//   7. QUERY / FRAGMENT: a link followed by ?... or #... keeps its photo (claim, pre-filter, retention eligible and mark).
//   8. A bare videos path also keeps the photos object of the same key.
//   9. A claim already open on an object that is now seen as referenced makes the migration refuse, changing nothing.
//  10. The videos bucket's read-only pre-filter.
//  11. BROWSER SPELLING: a link a browser tidies before asking for it (dot segments, backslash, tab, edge space, scheme), a bare value that climbs out
//      of the photos prefix it is shown behind, and a signed or render address keep their videos and selfies; a very long crafted value is read quickly.
//  12. Two real sessions: a save that waits for the migration is read with the new reader; a busy table makes the migration give up.
//  13. An open retention claim is judged by the retention rule: only one that is no longer due stops the migration.
// PREDECESSOR RED: the same rows on the old bodies (the chain without the migration) must fail each of 1 to 5, 7 and 8.
import fs from 'node:fs'
import chain from './20270128100300-selfie-retention-mark-prefilter.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20270314100000_media_link_cleanup.sql', 'utf8')
const LOG_MIG = fs.readFileSync('supabase/migrations/20270314100100_media_access_log.sql', 'utf8')
const THUMB_SRC = fs.readFileSync('supabase/migrations/20261019122000_photo_thumbnails.sql', 'utf8')
const ROWS = JSON.parse(fs.readFileSync('lib/storage/media-ref.fixture.json', 'utf8'))

const between = (src, from, to) => {
  const a = src.indexOf(from)
  const b = src.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`marker not found: ${from} .. ${to}`)
  return src.slice(a, b + to.length)
}
const ORPHAN_FN = between(THUMB_SRC, 'CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths', 'TO service_role;')
const PRED = `${chain.payload}\n${ORPHAN_FN}`   // the live bodies, without the migration under test
const NEW = `${PRED}\n${MIG}`

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`
const tn = (name) => `${name}.thumb.jpg`
const app = (name, bucket = 'photos') => `/media/${bucket}/${name}`
const pub = (name) => `http://127.0.0.1:54321/storage/v1/object/public/photos/${name}`
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const AGED = "now() - interval '30 days'"
const obj = (name, created = AGED, bucket = 'photos') => `(${q(bucket)}, ${q(name)}, '{"size": 1000}'::jsonb, ${created}, ${created})`
const insObjs = (...rows) => `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${rows.join(', ')};`
const claim = (names, bucket = 'photos') => `public.storage_retire_claim(${q(bucket)}, ${arr(names)}, 'orphan', '${RUN}')`
const claimStr = (names, bucket = 'photos') => `coalesce(array_to_string(${claim(names, bucket)}, ','), '')`
const sameSet = (expr, names) => `(SELECT coalesce(array_agg(n ORDER BY n COLLATE "C"), ARRAY[]::text[]) FROM unnest(${expr}) n) = ${arr([...names].sort())}`
// a claim as service_role that must return exactly `names` (the message must not hold a quote)
const claims = (names, want, msg, bucket = 'photos') => `${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${claim(names, bucket)}; IF NOT (${sameSet('r', want)}) THEN RAISE EXCEPTION '${msg}: %', r; END IF; END $x$;
${asPostgres}`

// ---- 1. parity with the shared fixture --------------------------------------------------------------------------------------------------------
if (ROWS.length < 50) throw new Error(`fixture: expected the full shared fixture, got ${ROWS.length} rows`)
const parityChecks = `
DO $parity$
DECLARE
  e jsonb;
  v_got jsonb;
  v_want jsonb;
  n integer := 0;
BEGIN
  FOR e IN SELECT x FROM jsonb_array_elements($fixture$${JSON.stringify(ROWS)}$fixture$::jsonb) AS t(x) LOOP
    SELECT coalesce(jsonb_agg(jsonb_build_array(c.bucket_id, c.name) ORDER BY c.bucket_id COLLATE "C", c.name COLLATE "C"), '[]'::jsonb) INTO v_got
      FROM (SELECT DISTINCT bucket_id, name FROM public.storage_ref_candidates(e->>'value', e->>'default')) c;
    SELECT coalesce(jsonb_agg(p ORDER BY (p->>0) COLLATE "C", (p->>1) COLLATE "C"), '[]'::jsonb) INTO v_want FROM jsonb_array_elements(e->'sql') AS p;
    IF v_got IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION 'fixture parity: row [%] returned % instead of %', e->>'name', v_got, v_want;
    END IF;
    n := n + 1;
  END LOOP;
  IF n <> ${ROWS.length} THEN RAISE EXCEPTION 'fixture parity: compared % rows of ${ROWS.length}', n; END IF;
END $parity$;
`

// ---- 2. claim and pre-filter ------------------------------------------------------------------------------------------------------------------
const A = (n) => `mlink/a/${n}.jpg`
const SPACED = 'mlink/a/my photo.jpg'
const CASES = [
  // [label, object names that exist, the statement that names one of them with an app link]
  ['scalar column', [A('scalar'), tn(A('scalar'))], `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(A('scalar')))});`],
  ['array column', [A('array')], `INSERT INTO public.guard_uirs (photo_urls) VALUES (${arr([app(A('array'))])});`],
  ['absolute app link', [A('absolute')], `INSERT INTO public.employees (photo_url) VALUES (${q(`https://app.example.test${app(A('absolute'))}`)});`],
  ['percent-encoded app link', [SPACED], `INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([app(encodeURI(SPACED))])});`],
  ['one photo on two rows', [A('shared')], `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(A('shared')))}); INSERT INTO public.ias_records (guard_explanation_url) VALUES (${q(app(A('shared')))});`],
  ['trashed row', [A('trashed')], `INSERT INTO public.guard_soundoffs (photo_url, deleted_at) VALUES (${q(app(A('trashed')))}, now());`],
  ['thumbnail only', [A('thumbonly'), tn(A('thumbonly'))], `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(tn(A('thumbonly'))))});`],
]
// names a viewer also opens for a plain stored value, behind the public prefix: here the value is the only reference to each photos object
const PASTED = A('pasted')
const DOC = `movement-documents/${A('paper')}`
const OPENED = [
  // [label, photos object names that exist, the statement that stores the value]
  ['plain app link', [app(PASTED), `media/photos/${PASTED}`], `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(PASTED))});`],
  ['movement-documents value', [DOC], `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(DOC)});`],
]
const ORPHAN = [A('orphan'), tn(A('orphan'))]
const BOTH_V = 'mlink/b/named-in-videos.jpg'    // a videos link stored in a photos column
const BOTH_P = 'mlink/b/named-in-photos.jpg'    // a photos link stored in the videos column
const claimSetup = `
${insObjs(...[...[...CASES, ...OPENED].flatMap(([, names]) => names), ...ORPHAN].map((n) => obj(n)), ...[BOTH_V, BOTH_P].flatMap((n) => [obj(n), obj(n, AGED, 'videos')]))}
${[...CASES, ...OPENED].map(([, , sql]) => sql).join('\n')}
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(BOTH_V, 'videos'))});
INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([app(BOTH_P, 'photos')])});
`
const claimChecks = `
${CASES.map(([label, names]) => claims(names, [], `claim: an object named only by an app link (${label}) was claimed`)).join('\n')}
${OPENED.flatMap(([label, names]) => names.map((n) => claims([n], [], `claim: a photos object a viewer opens for a ${label} was claimed`))).join('\n')}
${claims(ORPHAN, ORPHAN, 'claim: an aged true orphan and its thumbnail must still be claimed')}
${claims([BOTH_V], [], 'buckets: the videos object the link names was claimed', 'videos')}
${claims([BOTH_V], [BOTH_V], 'buckets: the photos object of the same key is not named and must be claimed')}
${claims([BOTH_P], [], 'buckets: the photos object the link names was claimed')}
${claims([BOTH_P], [BOTH_P], 'buckets: the videos object of the same key is not named and must be claimed', 'videos')}
`
// the pre-filter lists a thumbnail-only reference's ORIGINAL (nothing names it); the claim above is what protects it
const LISTED = [...ORPHAN, A('thumbonly'), BOTH_V]
const listed = `(SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.get_orphan_storage_paths() WHERE name LIKE 'mlink/%')`
const listChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${listed}; IF NOT (${sameSet('r', LISTED)}) THEN RAISE EXCEPTION 'pre-filter: it must never list an object an app link names, and must still list the orphans: %', r; END IF; END $x$;
${asPostgres}
`

// ---- 3. a shared photo, one public link and one app link ------------------------------------------------------------------------------------------
const C1 = ['mlink/c/public-first.jpg', tn('mlink/c/public-first.jpg')]
const C2 = ['mlink/c/app-first.jpg', tn('mlink/c/app-first.jpg')]
const sharedSetup = `
${insObjs(...[...C1, ...C2].map((n) => obj(n)))}
${[C1, C2].map(([o]) => `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(pub(o))});\nINSERT INTO public.employees (photo_url) VALUES (${q(app(o))});`).join('\n')}
`
const sharedChecks = `
${claims(C1, [], 'shared photo: claimed while two rows name it')}
DELETE FROM public.guard_uirs WHERE photo_url = ${q(pub(C1[0]))};
${claims(C1, [], 'shared photo: claimed while the app link row still names it')}
DELETE FROM public.employees WHERE photo_url = ${q(app(C1[0]))};
${claims(C1, C1, 'shared photo: with both rows gone the pair must be claimed')}
DELETE FROM public.employees WHERE photo_url = ${q(app(C2[0]))};
${claims(C2, [], 'shared photo: claimed while the public link row still names it')}
DELETE FROM public.guard_uirs WHERE photo_url = ${q(pub(C2[0]))};
${claims(C2, C2, 'shared photo: with both rows gone the second pair must be claimed')}
`

// ---- 4. two sessions (the shape of the helpers in 20261215100000-storage-claim-hardening.mjs) ------------------------------------------------------
const raceGate = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const raceWait = `RESET ROLE; DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race: s2 never finished';
END $w$;`
const waitForS2 = `RESET ROLE; DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1 on an advisory lock';
END $w$;`
const pair = (tag) => [`mlink/r/${tag}.jpg`, tn(`mlink/r/${tag}.jpg`)]
const outcome = (session, want, msg) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = ${q(want)}`, msg)
const led = (names) => `(SELECT count(*) FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ANY (${arr(names)}))`
const WF = pair('writer-first')
const writerFirst = {
  setup: insObjs(...WF.map((n) => obj(n))),
  race: {
    s1: `BEGIN; ${asAuth(1)} INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(WF[0]))}); ${raceWait} COMMIT;`,
    s2: `${raceGate} ${asService} INSERT INTO public.race_results SELECT 's2', ${claimStr(WF)}; ${asPostgres}`,
  },
  check: `${outcome('s2', '', 'writer first: the claim must not take a photo a writer is saving with an app link')}
${assert(`${led(WF)} = 0`, 'writer first: nothing may reach the ledger')}
${claims(WF, [], 'writer first: after the commit the pair must be protected')}`,
}
const claimFirst = (P, write, s2, rowCheck) => ({
  setup: insObjs(...P.map((n) => obj(n))),
  race: {
    s1: `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${claimStr(P)}; ${waitForS2} COMMIT;`,
    s2: `${raceGate} ${asAuth(1)}
      DO $x$ BEGIN ${write} PERFORM set_config('arm.err', 'NO ERROR', false);
      EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLSTATE, false); END $x$;
      RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
  },
  check: `${outcome('s1', [...P].join(','), 'claim first: the claim must have taken the pair')}
${outcome('s2', s2, `claim first: the writer outcome must be ${s2}`)}
${rowCheck}`,
})
const CF = pair('claim-first-doc')
const claimFirstDoc = claimFirst(CF, `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(CF[0]))});`, 'EW410',
  assert(`NOT EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_url = ${q(app(CF[0]))})`, 'claim first: the refused app link must not be saved'))
const CS = pair('claim-first-soundoff')
const WHEN = '2026-03-04T05:06:07Z'
const claimFirstSoundoff = claimFirst(CS, `INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(app(CS[0]))}, ${q(WHEN)});`, 'NO ERROR',
  assert(`EXISTS (SELECT 1 FROM public.guard_soundoffs WHERE photo_url = ${q(app(CS[0]))} AND submitted_at = ${q(WHEN)}::timestamptz AND photo_lost_at IS NOT NULL AND photo_lost_reason = 'retired_before_save')`,
    'claim first: the sound-off must keep its time and be marked retired_before_save'))

// ---- 5. retention at a fixed instant -----------------------------------------------------------------------------------------------------------
const CUTOFF = `'2026-01-01T00:00:00Z'::timestamptz`
const G = (n) => `guard-soundoffs/mlink/${n}.jpg`
const ELIG = [G('eligible'), tn(G('eligible'))]
const RECENT_APP = G('recent')
const FOREIGN_APP = G('foreign')
const RECENT_THUMB = [G('recent-thumb'), tn(G('recent-thumb'))]
const RECENT_ENC = G('recent enc')
const ALL_ELIG = [...ELIG, RECENT_APP, FOREIGN_APP, ...RECENT_THUMB, RECENT_ENC]
const eligibleSetup = `
${insObjs(...ALL_ELIG.map((n) => obj(n, "'2021-01-01T00:00:00Z'")))}
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(app(ELIG[0]))}, '2022-03-04T05:06:07Z');
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES ${[RECENT_APP, FOREIGN_APP, RECENT_THUMB[0], RECENT_ENC].map((n) => `(${q(pub(encodeURI(n)))}, '2021-01-01T00:00:00Z')`).join(', ')};
INSERT INTO public.sa_soundoffs (photo_url, submitted_at) VALUES (${q(app(RECENT_APP))}, '2026-06-01T00:00:00Z');
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(FOREIGN_APP))});
INSERT INTO public.deployment_soundoffs (photo_url, sounded_off_at, created_at) VALUES (${q(app(RECENT_THUMB[1]))}, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
INSERT INTO public.sa_soundoffs (photo_url, submitted_at) VALUES (${q(`https://app.example.test${app(encodeURI(RECENT_ENC))}`)}, '2026-06-01T00:00:00Z');
`
const eligibleChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  r := (SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.selfie_retention_eligible(${arr(ALL_ELIG)}, ${CUTOFF}));
  IF NOT (${sameSet('r', ELIG)}) THEN RAISE EXCEPTION 'retention eligible: a recent or a foreign app link must protect the pair, and only the old pair is eligible: %', r; END IF;
END $x$;
${assert(`(SELECT bool_and(newest_age = '2022-03-04T05:06:07Z'::timestamptz) FROM public.selfie_retention_eligible(${arr(ELIG)}, ${CUTOFF}))`, 'retention eligible: the age must come from the row that names the photo with an app link')}
${asPostgres}
`
const GONE = G('gone')
const GONE_ENC = G('gone enc')
const OTHER = G('other')
const STAMPED = [app(GONE), `https://app.example.test${app(tn(GONE))}`, app(encodeURI(GONE_ENC))]
const NOT_STAMPED = [app(GONE, 'videos'), app(OTHER)]
const markSetup = `
INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(STAMPED[0])}), (${q(NOT_STAMPED[0])}), (${q(NOT_STAMPED[1])});
INSERT INTO public.sa_soundoffs (photo_url) VALUES (${q(STAMPED[1])});
INSERT INTO public.deployment_soundoffs (photo_url) VALUES (${q(STAMPED[2])});
-- the ledger rows go in AFTER the sound-off rows (the barrier trigger would degrade a row inserted behind an existing ledger row)
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES
  ${[GONE, tn(GONE), GONE_ENC].map((n) => `('photos', ${q(n)}, 'retention', 'removed', '${RUN}', now())`).join(', ')};
`
const stampedRows = `(SELECT coalesce(array_agg(photo_url), ARRAY[]::text[]) FROM (
  SELECT photo_url FROM public.guard_soundoffs WHERE photo_lost_reason = 'retention'
  UNION ALL SELECT photo_url FROM public.sa_soundoffs WHERE photo_lost_reason = 'retention'
  UNION ALL SELECT photo_url FROM public.deployment_soundoffs WHERE photo_lost_reason = 'retention') u)`
const markChecks = `
${asService}
SELECT public.selfie_retention_mark('${RUN}'::uuid);
${asPostgres}
DO $x$ DECLARE r text[]; BEGIN r := ${stampedRows}; IF NOT (${sameSet('r', STAMPED)}) THEN RAISE EXCEPTION 'retention mark: exactly the rows naming a removed photo with an app link must be stamped: %', r; END IF; END $x$;
`

// ---- 7. a query or fragment is not part of the object the browser asks for ------------------------------------------------------------------------
const Q = (n) => `mlink/q/${n}.jpg`
const Q_SPACED = 'mlink/q/my photo.jpg'
const QCASES = [
  // [label, object names that exist, the statement that names one of them with a query or fragment]
  ['public link with a query', [Q('public-query'), tn(Q('public-query'))], `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(`${pub(Q('public-query'))}?v=1`)});`],
  ['public link with a fragment', [Q('public-frag'), tn(Q('public-frag'))], `INSERT INTO public.employees (photo_url) VALUES (${q(`${pub(Q('public-frag'))}#x`)});`],
  ['app link with a query', [Q('app-query'), tn(Q('app-query'))], `INSERT INTO public.guard_uirs (photo_urls) VALUES (${arr([`${app(Q('app-query'))}?v=1`])});`],
  ['bare key with a fragment', [Q('bare-frag'), tn(Q('bare-frag'))], `INSERT INTO public.ias_records (guard_explanation_url) VALUES (${q(`${Q('bare-frag')}#x`)});`],
  ['encoded app link with a query', [Q_SPACED], `INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([`${app(encodeURI(Q_SPACED))}?v=1`])});`],
]
const querySetup = `
${insObjs(...QCASES.flatMap(([, names]) => names).map((n) => obj(n)))}
${QCASES.map(([, , sql]) => sql).join('\n')}
`
const queryClaimChecks = QCASES.map(([label, names]) => claims(names, [], `query claim: a photo still named (${label}) was claimed`)).join('\n')
const queryListChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${listed}; IF cardinality(r) <> 0 THEN RAISE EXCEPTION 'query pre-filter: it listed an object a query or fragment link names: %', r; END IF; END $x$;
${asPostgres}
`
const QG = (n) => [G(`q-${n}`), tn(G(`q-${n}`))]
const Q_OLD = QG('old')           // named only with a query, long ago: the pair stays eligible and its age comes from that row
const Q_RECENT = QG('recent')     // a recent sound-off names it with a query
const Q_FOREIGN = QG('foreign')   // a report names it with a fragment
const queryEligibleSetup = `
${insObjs(...[...Q_OLD, ...Q_RECENT, ...Q_FOREIGN].map((n) => obj(n, "'2021-01-01T00:00:00Z'")))}
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(`${app(Q_OLD[0])}?v=1`)}, '2022-03-04T05:06:07Z');
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(pub(Q_RECENT[0]))}, '2021-01-01T00:00:00Z'), (${q(pub(Q_FOREIGN[0]))}, '2021-01-01T00:00:00Z');
INSERT INTO public.sa_soundoffs (photo_url, submitted_at) VALUES (${q(`${app(Q_RECENT[0])}?v=1`)}, '2026-06-01T00:00:00Z');
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(`${pub(Q_FOREIGN[0])}#x`)});
`
const queryEligibleChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  r := (SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.selfie_retention_eligible(${arr([...Q_OLD, ...Q_RECENT, ...Q_FOREIGN])}, ${CUTOFF}));
  IF NOT (${sameSet('r', Q_OLD)}) THEN RAISE EXCEPTION 'query retention: a recent or a foreign link with a query or fragment must protect the pair: %', r; END IF;
END $x$;
${assert(`(SELECT bool_and(newest_age = '2022-03-04T05:06:07Z'::timestamptz) FROM public.selfie_retention_eligible(${arr(Q_OLD)}, ${CUTOFF}))`, 'query retention: the age must come from the row that names the photo with a query')}
${asPostgres}
`
const QGONE = G('q-gone')
const Q_STAMPED = [`${app(QGONE)}?v=1`, `${pub(tn(QGONE))}#x`, `${QGONE}?v=2`]
const Q_NOT_STAMPED = `${app(G('q-other'))}?v=1`
const queryMarkSetup = `
INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(Q_STAMPED[0])}), (${q(Q_NOT_STAMPED)});
INSERT INTO public.sa_soundoffs (photo_url) VALUES (${q(Q_STAMPED[1])});
INSERT INTO public.deployment_soundoffs (photo_url) VALUES (${q(Q_STAMPED[2])});
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES
  ${[QGONE, tn(QGONE)].map((n) => `('photos', ${q(n)}, 'retention', 'removed', '${RUN}', now())`).join(', ')};
`
const queryMarkChecks = `
${asService}
SELECT public.selfie_retention_mark('${RUN}'::uuid);
${asPostgres}
DO $x$ DECLARE r text[]; BEGIN r := ${stampedRows}; IF NOT (${sameSet('r', Q_STAMPED)}) THEN RAISE EXCEPTION 'query retention mark: exactly the rows naming a removed photo with a query or fragment must be stamped: %', r; END IF; END $x$;
`

// ---- 8. a bare video path is shown from the photos bucket too -----------------------------------------------------------------------------------
const CLIP = 'mlink/v/clip.mp4'
const clipSetup = `
${insObjs(obj(CLIP), obj(CLIP, AGED, 'videos'))}
INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([CLIP])});
`
const clipChecks = `
${claims([CLIP], [], 'bare video: the photos object a surviving video path names was claimed')}
${claims([CLIP], [], 'bare video: the videos object a surviving video path names was claimed', 'videos')}
`
const clipLateSetup = insObjs(obj(CLIP))
const clipLateChecks = `
${claims([CLIP], [CLIP], 'bare video: an unnamed photos object must be claimed')}
${asAuth(1)}
DO $x$ BEGIN
  INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([CLIP])});
  RAISE EXCEPTION 'bare video barrier: a video path naming a claimed photos object was saved';
EXCEPTION WHEN SQLSTATE 'EW410' THEN NULL; END $x$;
${asPostgres}
`

// ---- 10. the videos bucket has its own read-only pre-filter -----------------------------------------------------------------------------------
const V = (n) => `incidents/video/u/${n}.mp4`
const VIDEO_NAMED = [V('public-live'), V('bare-trashed'), V('app-live')]
const videoSetup = `
ALTER TABLE public.sa_critical_incidents ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
${insObjs(...[...VIDEO_NAMED, V('unnamed')].map((n) => obj(n, AGED, 'videos')), obj(V('young'), 'now()', 'videos'), obj(V('photo-object')))}
INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([`http://127.0.0.1:54321/storage/v1/object/public/videos/${V('public-live')}`])});
INSERT INTO public.sa_critical_incidents (video_urls, deleted_at) VALUES (${arr([V('bare-trashed')])}, now());
INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([app(V('app-live'), 'videos')])});
`
const videoChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN r := (SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.get_orphan_video_paths()); IF NOT (${sameSet('r', [V('unnamed')])}) THEN RAISE EXCEPTION 'video pre-filter: only the old video no incident names may be listed: %', r; END IF; END $x$;
${assert(`(SELECT bool_and(size_bytes = 1000 AND folder = 'incidents') FROM public.get_orphan_video_paths(1))`, 'video pre-filter: size and folder')}
${asPostgres}
${claims(VIDEO_NAMED, [], 'video claim: a video an incident names was claimed', 'videos')}
${claims([V('unnamed')], [V('unnamed')], 'video claim: an old video no incident names must be claimable', 'videos')}
`
const videoDenied = (who, label) => `${who}
${refused('PERFORM * FROM public.get_orphan_video_paths(5);', '42501', `${label} video pre-filter`)}
${asPostgres}`

// ---- 9. claims taken before the migration ----------------------------------------------------------------------------------------------------------
// The migration as one transaction (as it is applied), inside a subtransaction, so that "nothing changed" can be read afterwards.
const tryMig = `DO $wrap$ BEGIN
  EXECUTE $migtext$${MIG}$migtext$;
  PERFORM set_config('arm.err', 'NO ERROR', false);
EXCEPTION WHEN raise_exception THEN PERFORM set_config('arm.err', SQLERRM, false);
END $wrap$;`
const heldClaim = (name) => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, claimed_at) VALUES ('photos', ${q(name)}, 'orphan', 'claimed', '${RUN}', now() - interval '1 day');`
const HELD = 'mlink/h/still-named.jpg'
const HELD_Q = 'mlink/h/named-with-query.jpg'
const FREE = 'mlink/h/unnamed.jpg'
const GONE_HELD = 'mlink/h/named-but-gone.jpg'
const heldNamed = `
${insObjs(obj(HELD), obj(HELD_Q), obj(FREE))}
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(HELD))});
INSERT INTO public.employees (photo_url) VALUES (${q(`${pub(HELD_Q)}?v=1`)});
${[HELD, HELD_Q, FREE].map(heldClaim).join('\n')}
`
const heldUnnamed = `
${insObjs(obj(FREE))}
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(GONE_HELD))});
${[FREE, GONE_HELD].map(heldClaim).join('\n')}
`
const srcMd5 = (fn) => `(SELECT md5(prosrc) FROM pg_proc WHERE proname = '${fn}' AND pronamespace = 'public'::regnamespace)`
const refusedUnchanged = `
${assert(`current_setting('arm.err') = '2 media_link_cleanup problem(s): claimed objects may no longer be removed'`, 'held claims: the migration must refuse, counting the two claimed objects that are still named')}
${assert(`${srcMd5('storage_ref_candidates')} = '77a06ad4f08bcb045e64285401a56540' AND ${srcMd5('get_orphan_storage_paths')} = 'a8adee8b5d9c563b6ee4a137ad9e2bed' AND ${srcMd5('storage_refs_among')} = 'f42ef9cc49ae6b42336d7867d17e25db' AND ${srcMd5('selfie_retention_eligible')} = '4f816b4c1a649690dcf460c8b5905502' AND ${srcMd5('selfie_retention_mark')} = 'f1905f4a17dfc5413a4c73987d936077'`, 'held claims: a refused migration must leave every function as it was')}
${assert(`NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE key = 'storage.orphan_cleanup')`, 'held claims: a refused migration must not add the switch row')}
`
const appliedOverClaims = `
${assert(`current_setting('arm.err') = 'NO ERROR'`, 'held claims: a claim on an unnamed or absent object must not stop the migration')}
${assert(`EXISTS (SELECT 1 FROM public.notification_registry WHERE key = 'storage.orphan_cleanup')`, 'held claims: the migration must have been applied')}
`

// ---- 11. a browser tidies an address before it asks for it -------------------------------------------------------------------------------------
const BV = (n) => `incidents/video/u/${n}.mp4`
const vpub = (rest) => `http://127.0.0.1:54321/storage/v1/object/public/videos/incidents/video/u/${rest}`
const FINDING = [['the reported link', BV('v'), 'https://demo.supabase.co/storage/v1/object/public/videos/incidents/video/u/./v.mp4']]
// [label, the object the browser asks for, the stored spelling]
const SPELLINGS = [
  ['dot segment', BV('dot'), vpub('./dot.mp4')],
  ['encoded dot segment', BV('pct-dot'), vpub('%2E/pct-dot.mp4')],
  ['parent segment', BV('parent'), vpub('x/../parent.mp4')],
  ['backslash', BV('backslash'), 'http://127.0.0.1:54321/storage/v1/object/public/videos/incidents/video/u\\backslash.mp4'],
  ['tab in the last segment', BV('tabbed'), vpub('tab\tbed.mp4')],
  ['trailing space', BV('space'), `${vpub('space.mp4')} `],
  ['scheme spelling', BV('scheme'), `HTTPS:/demo.supabase.co/storage/v1/object/public/videos/${BV('scheme')}`],
  // a value with no host is shown behind /storage/v1/object/public/photos/, so it can climb into another bucket
  ['relative parent segment', BV('climb'), `../videos/${BV('climb')}`],
  ['signed address', BV('signed'), `https://demo.supabase.co/storage/v1/object/sign/videos/${BV('signed')}?token=x`],
  ['render address', BV('render'), `https://demo.supabase.co/storage/v1/render/image/public/videos/${BV('render')}`],
  // the storage library drops leading slashes, and encodes a public address: there %2e stays a folder name and an edge space stays in the name
  ['leading slash', BV('lead'), `/${BV('lead')}`],
  ['encoded folder before a parent segment', BV('pct-climb'), `../videos/incidents/%2e/../video/u/pct-climb.mp4`],
  ['name ending in a space', `${BV('spaced')} `, `x/../${BV('spaced')} `],
  ['leading slash and dot segment', BV('lead-dot'), `/incidents/video/u/./lead-dot.mp4\n`],   // signed: the line break is dropped
]
const OTHER_VIDEO = BV('other')
const spellingSetup = (rows) => `
${insObjs(...[...rows.map(([, name]) => name), OTHER_VIDEO].map((n) => obj(n, AGED, 'videos')))}
${rows.map(([, , ref]) => `INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([ref])});`).join('\n')}
`
const spellingChecks = (rows) => `
${asService}
DO $x$ DECLARE bad text[] := ARRAY[]::text[]; BEGIN
${rows.map(([label, name]) => `  IF NOT EXISTS (SELECT 1 FROM public.storage_refs_among('videos', ${arr([name])})) THEN bad := bad || ${q(label)}::text; END IF;`).join('\n')}
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'browser spelling: the reference scan misses: %', array_to_string(bad, ', '); END IF;
  IF EXISTS (SELECT 1 FROM public.storage_refs_among('videos', ${arr([OTHER_VIDEO])})) THEN RAISE EXCEPTION 'browser spelling: a video nothing names is reported as referenced'; END IF;
END $x$;
DO $x$ DECLARE r text[]; BEGIN r := (SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.get_orphan_video_paths()); IF NOT (${sameSet('r', [OTHER_VIDEO])}) THEN RAISE EXCEPTION 'browser spelling: only the unnamed video may be listed: %', r; END IF; END $x$;
${asPostgres}
${claims(rows.map(([, name]) => name), [], 'browser spelling: a video the browser still asks for was claimed', 'videos')}
${claims([OTHER_VIDEO], [OTHER_VIDEO], 'browser spelling: an unnamed video must be claimable', 'videos')}
`
// one pass over the text: a long crafted value must not take work that grows with the square of its length
const longChecks = `
SET statement_timeout = '5s';
${[`repeat('./ ', 66667)`, `repeat('a/../', 40000)`, `'/' || repeat('./ ', 66667)`].map((v) => assert(`(SELECT count(*) FROM public.storage_ref_candidates(${v}, 'videos')) > 0`, 'browser spelling: a long value must still be read')).join('\n')}
RESET statement_timeout;
`
// the two retention scans skip on the last segment too
const BG = (n) => G(`b-${n}`)
const B_OLD = BG('old')
const B_RECENT = BG('recent')
const B_FOREIGN = BG('foreign')
const spelledRetentionSetup = `
${insObjs(...[B_OLD, B_RECENT, B_FOREIGN].map((n) => obj(n, "'2021-01-01T00:00:00Z'")))}
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(`${app(B_OLD)} `)}, '2022-03-04T05:06:07Z');
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(pub(B_RECENT))}, '2021-01-01T00:00:00Z'), (${q(pub(B_FOREIGN))}, '2021-01-01T00:00:00Z');
INSERT INTO public.sa_soundoffs (photo_url, submitted_at) VALUES (${q(`${app(B_RECENT)} `)}, '2026-06-01T00:00:00Z');
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(B_FOREIGN).replace('/b-', '\\b-'))});
`
const spelledRetentionChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  r := (SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM public.selfie_retention_eligible(${arr([B_OLD, B_RECENT, B_FOREIGN])}, ${CUTOFF}));
  IF NOT (${sameSet('r', [B_OLD])}) THEN RAISE EXCEPTION 'browser spelling retention: a recent or a foreign spelled link must protect the selfie: %', r; END IF;
END $x$;
${asPostgres}
`
const B_GONE = BG('gone')
const B_STAMPED = [`${app(B_GONE)} `]
const spelledMarkSetup = `
INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(B_STAMPED[0])});
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ('photos', ${q(B_GONE)}, 'retention', 'removed', '${RUN}', now());
`
const spelledMarkChecks = `
${asService}
SELECT public.selfie_retention_mark('${RUN}'::uuid);
${asPostgres}
DO $x$ DECLARE r text[]; BEGIN r := ${stampedRows}; IF NOT (${sameSet('r', B_STAMPED)}) THEN RAISE EXCEPTION 'browser spelling retention mark: the row naming the removed photo must be stamped: %', r; END IF; END $x$;
`

// ---- 12. writers while the migration runs, two real sessions ---------------------------------------------------------------------------------------
const T_HELD = 'mlink/t/held.jpg'
const T_LATE = `${pub(T_HELD)}?v=1`
// session 2 saves once first (the old reader is then cached in it), signals s1, and writes when the migration holds every slot
const lateWriter = {
  payload: `${PRED}\n${insObjs(obj(T_HELD))}\n${heldClaim(T_HELD)}`,
  race: {
    s1: `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND objid = 4242 AND granted) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s2 never warmed up';
END $g$;
BEGIN;
${MIG}
RESET ROLE; DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never waited for the migration';
END $w$;
COMMIT;`,
    s2: `${asAuth(1)}
INSERT INTO public.guard_uirs (photo_url) SELECT ${q(app('mlink/t/warm.jpg'))} FROM generate_series(1, 8);
SELECT pg_advisory_lock(4242);
RESET ROLE; DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF (SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND mode = 'ExclusiveLock' AND granted) >= 1024 THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never held every slot';
END $g$;
${asAuth(1)}
DO $x$ BEGIN INSERT INTO public.guard_uirs (photo_url) VALUES (${q(T_LATE)}); PERFORM set_config('arm.err', 'NO ERROR', false);
EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLSTATE, false); END $x$;
RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
  },
  check: `${outcome('s2', 'EW410', 'late writer: a save that waited for the migration must be read with the new reader and refused')}
${assert(`NOT EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_url = ${q(T_LATE)})`, 'late writer: the refused link must not be saved')}`,
}
// a writer holding one of the tables for longer than the retries: the migration gives up without waiting in its queue
const busyTable = {
  payload: PRED,
  race: {
    s1: `BEGIN; ${asAuth(1)} INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app('mlink/t/busy.jpg'))}); ${raceWait} COMMIT;`,
    s2: `${raceGate}
${tryMig}
INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
  },
  check: `${outcome('s2', '1 media_link_cleanup problem(s): the tables are busy, nothing changed, run it again', 'busy table: the migration must give up and say so')}
${assert(`${srcMd5('storage_ref_candidates')} = '77a06ad4f08bcb045e64285401a56540' AND ${srcMd5('storage_refs_among')} = 'f42ef9cc49ae6b42336d7867d17e25db'`, 'busy table: a refused migration must leave every function as it was')}
${assert(`NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE key = 'storage.orphan_cleanup')`, 'busy table: a refused migration must not add the switch row')}`,
}

// ---- 13. an open retention claim is judged by the retention rule ------------------------------------------------------------------------------------
// a selfie being retired is still named by its own sound-off, which is old enough; only one that is no longer due stops the migration
const R_OWN = G('held-own')
const R_FOREIGN = G('held-foreign')
const retentionClaim = (name) => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, claimed_at) VALUES ('photos', ${q(name)}, 'retention', 'claimed', '${RUN}', now() - interval '1 day');`
const heldSelfie = (name, extra = '') => `
${insObjs(obj(name, "'2021-01-01T00:00:00Z'"))}
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(pub(name))}, '2021-01-01T00:00:00Z');
${extra}
${retentionClaim(name)}
`
const HELD_REFUSAL = '1 media_link_cleanup problem(s): claimed objects may no longer be removed'
const heldForeignSelfie = `${heldSelfie(R_OWN)}\n${heldSelfie(R_FOREIGN, `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(app(R_FOREIGN))});`)}`

// ---- 6. switch, guard, access log ----------------------------------------------------------------------------------------------------------------
const SWITCH = `(SELECT enabled FROM public.notification_registry WHERE source = 'admin' AND key = 'storage.orphan_cleanup')`
const seededOn = `
${assert(`${SWITCH} IS TRUE`, 'the clean-up switch must be seeded ON')}
${assert(`(SELECT count(*) FROM public.notification_registry WHERE key = 'storage.orphan_cleanup') = 1`, 'exactly one clean-up switch row')}
`
const switchOff = `UPDATE public.notification_registry SET enabled = false WHERE source = 'admin' AND key = 'storage.orphan_cleanup';`
const staysOff = assert(`${SWITCH} IS FALSE`, 're-apply: a switch the owner turned off must stay off')
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return parts.join(to)
}
const switchOverwritten = mutate(MIG, 'ON CONFLICT (source, key) DO NOTHING;', 'ON CONFLICT (source, key) DO UPDATE SET enabled = EXCLUDED.enabled;', 'switch-overwrite')
const foreignCandidates = `CREATE OR REPLACE FUNCTION public.storage_ref_candidates(p_ref text, p_default_bucket text) RETURNS TABLE(bucket_id text, name text) LANGUAGE sql IMMUTABLE STRICT SET search_path TO 'pg_catalog', 'pg_temp'
AS $f$ SELECT p_default_bucket, lower(p_ref) $f$;`
const foreignOrphan = `CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000) RETURNS TABLE(name text, size_bytes bigint, created_at timestamptz, folder text) LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT NULL::text, NULL::bigint, NULL::timestamptz, NULL::text WHERE false $f$;`
const foreignRefs = `CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[]) RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT NULL::text WHERE false $f$;`

// Supabase's default privileges hand new tables and sequences to the API roles: the world the log migration must close.
const openDefaults = `
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`
const logRow = (req, bucket = 'photos') => `INSERT INTO public.media_access_log (request_id, user_id, bucket, object_name) VALUES ('${req}', '00000000-0000-0000-0000-000000000001', '${bucket}', 'mlink/a/scalar.jpg');`
const REQ = '00000000-0000-0000-0000-00000000f001'
const refused = (sql, code, label) => `DO $x$ BEGIN ${sql} RAISE EXCEPTION 'not refused: ${label}'; EXCEPTION WHEN SQLSTATE '${code}' THEN NULL; END $x$;`
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const sessionDenied = (who, label) => `${who}
${refused('PERFORM 1 FROM public.media_access_log;', '42501', `${label} read`)}
${refused(logRow('00000000-0000-0000-0000-00000000f002'), '42501', `${label} insert`)}
${refused('DELETE FROM public.media_access_log;', '42501', `${label} delete`)}`
const logChecks = `
${asService}
${logRow(REQ)}
${refused(logRow(REQ), '23505', 'the same request_id twice')}
${refused(logRow('00000000-0000-0000-0000-00000000f003', 'movement-documents'), '23514', 'a bucket that is not photos or videos')}
${refused('UPDATE public.media_access_log SET object_name = object_name;', '42501', 'service_role update')}
${assert(`(SELECT count(*) FROM public.media_access_log WHERE request_id = '${REQ}' AND at IS NOT NULL) = 1`, 'access log: one row for one request, readable by the service role')}
${sessionDenied(asAuth(1), 'authenticated')}
${sessionDenied(asAnon, 'anon')}
${asService}
DELETE FROM public.media_access_log WHERE request_id = '${REQ}';
${assert(`NOT EXISTS (SELECT 1 FROM public.media_access_log)`, 'access log: the service role must be able to prune')}
${asPostgres}
`
const logOpen = mutate(LOG_MIG, 'REVOKE ALL ON public.media_access_log FROM PUBLIC, anon, authenticated, service_role;', '', 'log-revoke')

// each widened pre-filter narrowed back to the percent sign alone (without the postcondition, which would refuse the changed body first)
const noPost = MIG.slice(0, MIG.indexOf('-- ---- 6. postcondition'))
const CLASS_FMT = String.raw`''[\x01-\x20%%?#\\]''`
const CLASS_ROW = String.raw`'[\x01-\x20%?#\\]'`
const narrowed = (ref, times, label) => {
  const parts = noPost.split(`${ref} ~ ${CLASS_ROW}`)
  if (parts.length !== times + 1) throw new Error(`control ${label}: expected ${times} occurrences, found ${parts.length - 1}`)
  return parts.join(`${ref} ~ '[%]'`)
}
const narrowFmt = (ref, arg, label, to = `''[%%]''`) => {
  const tail = ` OR split_part(${ref}, ''/'', -1) IN (SELECT unnest(${arg}))`
  return mutate(noPost, `${ref} ~ ${CLASS_FMT}${tail}`, `${ref} ~ ${to}${tail}`, label)
}

const PREDARM = (name, rest) => ({ name: `PREDECESSOR red: ${name}`, payload: PRED, ...rest })

export default {
  fixture: chain.fixture,
  payload: NEW,
  arms: [
    { name: 'parity: storage_ref_candidates returns exactly the shared fixture set for every stored form', check: parityChecks, expect: 'pass' },
    { name: 'claim: an aged object named only by an app link cannot be claimed, an aged true orphan can, photos and videos stay apart', setup: claimSetup, check: claimChecks, expect: 'pass' },
    { name: 'pre-filter: get_orphan_storage_paths never lists an object an app link names', setup: claimSetup, check: listChecks, expect: 'pass' },
    { name: 'shared photo: deleting one of two rows still refuses the claim, deleting both allows it', setup: sharedSetup, check: sharedChecks, expect: 'pass' },
    { name: 'barrier, writer first: the claim skips a pair a writer is saving with an app link', ...writerFirst, expect: 'pass' },
    { name: 'barrier, claim first: an app link to a claimed photo is refused EW410', ...claimFirstDoc, expect: 'pass' },
    { name: 'barrier, claim first: a sound-off keeps its time with retired_before_save', ...claimFirstSoundoff, expect: 'pass' },
    { name: 'retention eligible at a fixed cutoff: a recent or a foreign app link protects the pair', setup: eligibleSetup, check: eligibleChecks, expect: 'pass' },
    { name: 'retention mark: the rows naming a removed photo with an app link are stamped, no other', setup: markSetup, check: markChecks, expect: 'pass' },
    { name: 'the clean-up switch is seeded ON', check: seededOn, expect: 'pass' },
    { name: 'query or fragment: the claim keeps the photo and its thumbnail', setup: querySetup, check: queryClaimChecks, expect: 'pass' },
    { name: 'query or fragment: the pre-filter does not list the photo', setup: querySetup, check: queryListChecks, expect: 'pass' },
    { name: 'query or fragment: retention eligible keeps a recently or otherwise named pair', setup: queryEligibleSetup, check: queryEligibleChecks, expect: 'pass' },
    { name: 'query or fragment: retention mark stamps the rows', setup: queryMarkSetup, check: queryMarkChecks, expect: 'pass' },
    { name: 'bare video path: the claim keeps the object in photos and in videos', setup: clipSetup, check: clipChecks, expect: 'pass' },
    { name: 'bare video path: saving one that names a claimed photos object is refused EW410', setup: clipLateSetup, check: clipLateChecks, expect: 'pass' },
    { name: 'videos: the pre-filter lists only an old video no incident names, and only that one can be claimed', setup: videoSetup, check: videoChecks, expect: 'pass' },
    { name: 'videos: anon and a signed-in role cannot run the video pre-filter', check: `${videoDenied(asAuth(1), 'authenticated')}\n${videoDenied(asAnon, 'anon')}`, expect: 'pass' },
    { name: 'held claims: a claimed object that is still named makes the migration refuse, nothing changed', payload: `${PRED}\n${heldNamed}\n${tryMig}`, check: refusedUnchanged, expect: 'pass' },
    { name: 'held claims: an unnamed or absent claimed object does not stop the migration', payload: `${PRED}\n${heldUnnamed}\n${tryMig}`, check: appliedOverClaims, expect: 'pass' },
    { name: 'browser spelling: the reported link keeps its video', setup: spellingSetup(FINDING), check: spellingChecks(FINDING), expect: 'pass' },
    { name: 'browser spelling: tidied spellings, a climbing bare value, signed and render addresses keep their videos', setup: spellingSetup(SPELLINGS), check: spellingChecks(SPELLINGS), expect: 'pass' },
    { name: 'browser spelling: a very long crafted value is read within the statement timeout', check: longChecks, expect: 'pass' },
    { name: 'browser spelling: retention eligible keeps a selfie a recent or a foreign row names that way', setup: spelledRetentionSetup, check: spelledRetentionChecks, expect: 'pass' },
    { name: 'browser spelling: retention mark stamps the row', setup: spelledMarkSetup, check: spelledMarkChecks, expect: 'pass' },
    { name: 'late writer: a save that waits for the migration is read with the new reader and refused EW410', ...lateWriter, expect: 'pass' },
    { name: 'busy table: the migration raises and changes nothing', ...busyTable, expect: 'pass' },
    { name: 'held retention claim: a selfie only its own old sound-off names does not stop the migration', payload: `${PRED}\n${heldSelfie(R_OWN)}\n${tryMig}`, check: appliedOverClaims, expect: 'pass' },
    { name: 'held retention claim: a selfie another table names stops it, counting that one only', payload: `${PRED}\n${heldForeignSelfie}\n${tryMig}`, check: assert(`current_setting('arm.err') = '${HELD_REFUSAL}'`, 'held retention claim: exactly the selfie that is no longer due must be counted'), expect: 'pass' },
    { name: 're-apply is a no-op: the guard accepts this file own bodies and a switch turned off stays off', payload: `${NEW}\n${switchOff}\n${MIG}`, check: `${staysOff}\n${parityChecks}`, expect: 'pass' },
    { name: 'predecessor guard: a foreign storage_ref_candidates makes the migration raise and change nothing', payload: `${PRED}\n${foreignCandidates}\n${MIG}`, check: '', expectError: 'guard_media_link_cleanup: storage_ref_candidates is not the body' },
    { name: 'predecessor guard: a foreign get_orphan_storage_paths is refused', payload: `${PRED}\n${foreignOrphan}\n${MIG}`, check: '', expectError: 'guard_media_link_cleanup: get_orphan_storage_paths is not the body' },
    { name: 'predecessor guard: a foreign storage_refs_among (a body the claim leans on) is refused', payload: `${PRED}\n${foreignRefs}\n${MIG}`, check: '', expectError: 'guard_media_link_cleanup: storage_refs_among is not the body' },

    { name: 'access log: a signed-in role and anon can do nothing, the service role appends once per request and prunes', payload: `${NEW}\n${openDefaults}\n${LOG_MIG}`, check: logChecks, expect: 'pass' },
    { name: 'access log: a re-apply is a no-op', payload: `${NEW}\n${openDefaults}\n${LOG_MIG}\n${LOG_MIG}`, check: logChecks, expect: 'pass' },

    // ===== CONTROLS: each must go RED ===========================================================================================================
    PREDARM('parity', { check: parityChecks, expectError: 'fixture parity:' }),
    PREDARM('an app-linked object is claimed', { setup: claimSetup, check: claimChecks, expectError: 'claim: an object named only by an app link' }),
    PREDARM('the pre-filter lists app-linked objects', { setup: claimSetup, check: listChecks, expectError: 'pre-filter: it must never list' }),
    PREDARM('a shared photo is claimed once its public row is deleted', { setup: sharedSetup, check: sharedChecks, expectError: 'shared photo: claimed while the app link row still names it' }),
    PREDARM('writer first: the claim takes a photo being saved with an app link', { ...writerFirst, expectError: 'writer first: the claim must not take' }),
    // on the old bodies the writer never waits for the claim, so the two sessions cannot interleave as the fixed code makes them
    PREDARM('claim first: the writer is not stopped', { ...claimFirstDoc, expectError: 'race did not happen', alsoExpect: ['claim first:'] }),
    PREDARM('retention eligible ignores app links', { setup: eligibleSetup, check: eligibleChecks, expectError: 'retention eligible:' }),
    PREDARM('retention mark stamps nothing behind an app link', { setup: markSetup, check: markChecks, expectError: 'retention mark:' }),
    PREDARM('a photo named with a query or fragment is claimed', { setup: querySetup, check: queryClaimChecks, expectError: 'query claim:' }),
    PREDARM('the pre-filter lists a photo named with a query or fragment', { setup: querySetup, check: queryListChecks, expectError: 'query pre-filter:' }),
    PREDARM('retention eligible ignores a query or fragment', { setup: queryEligibleSetup, check: queryEligibleChecks, expectError: 'query retention:' }),
    PREDARM('retention mark ignores a query or fragment', { setup: queryMarkSetup, check: queryMarkChecks, expectError: 'query retention mark:' }),
    PREDARM('the photos object of a bare video path is claimed', { setup: clipSetup, check: clipChecks, expectError: 'bare video:' }),
    PREDARM('there is no video pre-filter', { setup: videoSetup, check: videoChecks, expectError: 'get_orphan_video_paths() does not exist' }),
    { name: 'CONTROL the reference scan without the ? and # condition never reads the row', payload: `${PRED}\n${narrowFmt('s.ref', '$3', 'among')}`, setup: querySetup, check: queryClaimChecks, expectError: 'query claim:' },
    { name: 'CONTROL the retention foreign scan without the ? and # condition', payload: `${PRED}\n${narrowFmt('s.ref', '$2', 'foreign')}`, setup: queryEligibleSetup, check: queryEligibleChecks, expectError: 'query retention:' },
    { name: 'CONTROL the retention age scan without the ? and # condition', payload: `${PRED}\n${narrowed('u.photo_url', 1, 'ages')}`, setup: queryEligibleSetup, check: queryEligibleChecks, expectError: 'query retention:' },
    { name: 'CONTROL the retention mark without the ? and # condition', payload: `${PRED}\n${narrowed('t.photo_url', 3, 'mark')}`, setup: queryMarkSetup, check: queryMarkChecks, expectError: 'query retention mark:' },
    { name: 'CONTROL the reference scan that skips a backslash, a tab or an edge space never reads the row', payload: `${PRED}\n${narrowFmt('s.ref', '$3', 'among-spelled', `''[%%?#]''`)}`, setup: spellingSetup(SPELLINGS), check: spellingChecks(SPELLINGS), expectError: 'browser spelling: the reference scan misses: backslash, tab in the last segment, trailing space' },
    { name: 'CONTROL a switch row that is overwritten on re-apply turns a switched-off job back on', payload: `${NEW}\n${switchOff}\n${switchOverwritten}`, check: staysOff, expectError: 're-apply: a switch the owner turned off must stay off' },
    { name: 'CONTROL the log migration without its REVOKE is refused by its own postcondition under the default privileges', payload: `${NEW}\n${openDefaults}\n${logOpen}`, check: '', expectError: 'holds a privilege on media_access_log' },
  ],
}
