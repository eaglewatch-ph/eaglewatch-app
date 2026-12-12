// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261211100000_storage_refs_thumb_protection (#1870 + #1934, follow-ups of PR #1533). Two rule changes to existing functions, proved on top of the
// fixture of 20261019122200-selfie-retention.mjs (part R and the retention migration are applied, so the OLD bodies are in place when this payload runs):
//   1. storage_refs_among: a registry row naming ONLY <k>.thumb.jpg now also protects <k>. An ORPHAN claim over [k, k.thumb.jpg] claims neither; an
//      original asked about alone is protected too; an unreferenced pair is still claimed (no over-protection); a reference naming only <k> still
//      protects the pair.
//   2. selfie_retention_mark: a retired thumbnail whose ORIGINAL is absent from storage.objects and has no storage_retirements row also stamps rows
//      naming that original ('retention'). Not stamped: the original is still in storage (no ledger row) or has a ledger row of its own (claimed, object
//      already gone): that row decides. A row already carrying a stamp keeps it.
//   3. the predecessor guard refuses a foreign body, a re-apply is a no-op, the grants stay service_role only.
//   4. the RESTORE runbook (docs/runbooks/2026-12-11-storage-refs-thumb-protection-restore.sql, read as written, not retyped): run after the migration it puts
//      both functions back to EXACTLY what the previous migrations left (a snapshot taken between them: pg_get_functiondef, ACL, md5(prosrc) equal to the
//      predecessor md5s the migration's guard names), re-applying the migration afterwards succeeds and the new rules hold again (round trip), the runbook
//      refuses a foreign body, and a second run is a no-op. It is also run the way its header promises, by plain `psql -f` (a child psql in the
//      container, default settings: autocommit, NO ON_ERROR_STOP, no --single-transaction): over a foreign body the guard raises and NOTHING is replaced.
// CONTROLS: the same plain-psql run of the runbook with its BEGIN / COMMIT cut out must replace both bodies (so that arm does bite); the previous migrations alone (no fix) must go red on every new check; each edit broken on its own (hit on the thumbnail protects nothing,
// the original not looked up under its thumbnail, no stamping of the lost original, stamping although the original is in storage, stamping although it
// has its own ledger row) must go red. The old arms (20261019121900 / 20261019122200) build their fixture from their OWN migration text and keep proving
// the old rules, including the old #1934 outcome; they are not frozen and need no change.
import fs from 'node:fs'
import old from './20261019122200-selfie-retention.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20261211100000_storage_refs_thumb_protection.sql', 'utf8')
const RESTORE = fs.readFileSync('docs/runbooks/2026-12-11-storage-refs-thumb-protection-restore.sql', 'utf8')
const OLD_MIG = old.payload   // 20261019122200 (part R is in the fixture)
const noPost = (s) => s.slice(0, s.indexOf('-- ---- 3. postcondition'))   // controls change function text, so their own postcondition must not fire first

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`
const url = (name) => `http://127.0.0.1:54321/storage/v1/object/public/photos/${encodeURI(name)}`
const tn = (name) => `${name}.thumb.jpg`
const RUN = '00000000-0000-0000-0000-00000000cccc'
const OLDAGE = "now() - interval '1461 days'"
const obj = (name) => `('photos', ${q(name)}, '{"size": 1000}'::jsonb, ${OLDAGE}, ${OLDAGE})`
const sameSet = (expr, names) => `(SELECT coalesce(array_agg(n ORDER BY n COLLATE "C"), ARRAY[]::text[]) FROM unnest(${expr}) n) = ${arr([...names].sort())}`
const refs = (names) => `coalesce((SELECT array_agg(n ORDER BY n COLLATE "C") FROM public.storage_refs_among('photos', ${arr(names)}) n), ARRAY[]::text[])`
const claimOrph = (names) => `public.storage_retire_claim('photos', ${arr(names)}, 'orphan', '${RUN}')`
const rowsLost = (name) => `(SELECT count(*) FROM public.guard_soundoffs WHERE photo_url = ${q(url(name))} AND photo_lost_at IS NOT NULL AND photo_lost_reason = 'retention')`
const gRow = (name) => `INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(url(name))}, ${OLDAGE});`

// ---- 1. storage_refs_among --------------------------------------------------------------------------------------------------------
const K = { thumbOnly: 'incidents/u1/t-only.jpg', origOnly: 'incidents/u1/o-only.jpg', none: 'incidents/u1/none.jpg' }
const refsSetup = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES
  ${Object.values(K).flatMap((k) => [obj(k), obj(tn(k))]).join(',\n  ')};
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(tn(K.thumbOnly)))});
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(K.origOnly))});
`
const refsChecks = `
${asService}
${assert(`${refs([K.thumbOnly, tn(K.thumbOnly)])} = ${arr([K.thumbOnly, tn(K.thumbOnly)].sort())}`, 'storage_refs_among: a row naming only the thumbnail must report the original AND the thumbnail')}
${assert(`${refs([K.thumbOnly])} = ${arr([K.thumbOnly])}`, 'storage_refs_among: an original asked about alone is protected by a row naming only its thumbnail')}
${assert(`${refs([tn(K.thumbOnly)])} = ${arr([tn(K.thumbOnly)])}`, 'storage_refs_among: the thumbnail asked about alone is reported')}
${assert(`${refs([K.origOnly, tn(K.origOnly)])} = ${arr([K.origOnly, tn(K.origOnly)].sort())}`, 'storage_refs_among: a row naming only the original still protects the pair')}
${assert(`${refs([K.none, tn(K.none)])} = ARRAY[]::text[]`, 'storage_refs_among: an unreferenced pair is not reported (no over-protection)')}
DO $x$ DECLARE r text[]; BEGIN
  r := ${claimOrph([K.thumbOnly, tn(K.thumbOnly)])};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'orphan claim: claimed % of a pair whose registry row names only the thumbnail', r; END IF;
  r := ${claimOrph([K.thumbOnly])};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'orphan claim: claimed the original alone, its thumbnail is referenced: %', r; END IF;
  r := ${claimOrph([K.origOnly, tn(K.origOnly)])};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'orphan claim: claimed % of a referenced pair', r; END IF;
  r := ${claimOrph([K.none, tn(K.none)])};
  IF NOT (${sameSet('r', [K.none, tn(K.none)])}) THEN RAISE EXCEPTION 'orphan claim: an unreferenced pair must still be claimed, got %', r; END IF;
END $x$;
${asPostgres}
`

// ---- 2. selfie_retention_mark ------------------------------------------------------------------------------------------------------
// Three retired thumbnails (ledger rows 'removed', inserted by hand AFTER the sound-off rows, as the barrier trigger would otherwise degrade new rows):
//   P  original absent from storage, no ledger row           -> rows naming the original AND the thumbnail are stamped
//   N1 original still in storage, no ledger row of its own   -> only the row naming the thumbnail is stamped
//   N2 original absent from storage but claimed in the ledger -> only the row naming the thumbnail is stamped (the original's own row decides)
const M = { p: 'guard-soundoffs/u/m-lost.jpg', n1: 'guard-soundoffs/u/m-present.jpg', n2: 'guard-soundoffs/u/m-claimed.jpg' }
const ledger = (name, state) => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ('photos', ${q(name)}, 'retention', '${state}', '${RUN}', ${state === 'removed' ? 'now()' : 'NULL'});`
const markSetup = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${obj(M.n1)};
${[M.p, M.n1, M.n2].map((k) => `${gRow(k)}\n${gRow(tn(k))}`).join('\n')}
${ledger(tn(M.p), 'removed')}
${ledger(tn(M.n1), 'removed')}
${ledger(tn(M.n2), 'removed')}
${ledger(M.n2, 'claimed')}
`
const markChecks = `
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := public.selfie_retention_mark(NULL);
  IF (j->>'retirements')::int <> 3 OR (j->>'soundoffs')::int <> 4 THEN RAISE EXCEPTION 'mark: expected 3 retirements and 4 stamped rows, got %', j; END IF; END $x$;
${asPostgres}
${assert(`${rowsLost(M.p)} = 1 AND ${rowsLost(tn(M.p))} = 1`, 'mark: a retired thumbnail whose original is gone stamps the row naming the ORIGINAL as well as the one naming the thumbnail')}
${assert(`${rowsLost(M.n1)} = 0 AND ${rowsLost(tn(M.n1))} = 1`, 'mark: the original is still in storage: the row naming it must stay unstamped')}
${assert(`${rowsLost(M.n2)} = 0 AND ${rowsLost(tn(M.n2))} = 1`, 'mark: the original has its own ledger row: the row naming it must stay unstamped')}
${assert(`(SELECT count(*) FROM public.storage_retirements WHERE state = 'marked') = 3 AND (SELECT state FROM public.storage_retirements WHERE name = ${q(M.n2)}) = 'claimed'`, 'mark: only the three thumbnail rows move to marked')}
-- idempotent, and an existing stamp is never overwritten
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := public.selfie_retention_mark(NULL);
  IF (j->>'retirements')::int <> 0 OR (j->>'soundoffs')::int <> 0 THEN RAISE EXCEPTION 'mark: a second run changed something: %', j; END IF; END $x$;
${asPostgres}
`
const legacyChecks = `
UPDATE public.guard_soundoffs SET photo_lost_at = '2026-10-09T00:00:00Z' WHERE photo_url = ${q(url(M.p))};
${asService} SELECT public.selfie_retention_mark(NULL); ${asPostgres}
${assert(`(SELECT photo_lost_reason FROM public.guard_soundoffs WHERE photo_url = ${q(url(M.p))}) IS NULL AND (SELECT photo_lost_at FROM public.guard_soundoffs WHERE photo_url = ${q(url(M.p))}) = '2026-10-09T00:00:00Z'`, 'mark: an existing stamp (a legacy loss without a reason) must keep its time and stay without a reason')}
${assert(`${rowsLost(tn(M.p))} = 1`, 'mark: the other row naming the thumbnail is still stamped')}
`

// ---- 3. guard, re-apply, grants ---------------------------------------------------------------------------------------------------
const grantChecks = `
${['storage_refs_among(text, text[])', 'selfie_retention_mark(uuid)'].map((f) => `
${assert(`has_function_privilege('service_role', 'public.${f}', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.${f}', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.${f}', 'EXECUTE')`, `${f} must stay service_role only`)}`).join('\n')}
${asAuth(11)}
DO $x$ BEGIN PERFORM public.selfie_retention_mark(NULL); RAISE EXCEPTION 'not refused'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END $x$;
${asPostgres}
`

// ---- text mutations for the controls ----------------------------------------------------------------------------------------------
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 70)}, found ${parts.length - 1}`)
  return parts.join(to)
}
const noHitRule = noPost(mutate(MIG, `OR (n NOT LIKE '%.thumb.jpg' AND n || '.thumb.jpg' = ANY (v_hit));`, `OR false;`, 'hit-rule'))
const noLookup = noPost(mutate(MIG, `UNION SELECT n || '.thumb.jpg' FROM unnest(p_names) AS n WHERE n NOT LIKE '%.thumb.jpg') s`, `) s`, 'lookup'))
const noLostOriginal = noPost(mutate(MIG, `        UNION SELECT left(t, -10) FROM unnest(v_thumb) AS t
         WHERE NOT EXISTS (SELECT 1 FROM storage.objects so WHERE so.bucket_id = 'photos' AND so.name = left(t, -10))
           AND NOT EXISTS (SELECT 1 FROM public.storage_retirements sr WHERE sr.bucket_id = 'photos' AND sr.name = left(t, -10))) q;`, `) q;`, 'lost-original'))
const ignoresStorage = noPost(mutate(MIG, `         WHERE NOT EXISTS (SELECT 1 FROM storage.objects so WHERE so.bucket_id = 'photos' AND so.name = left(t, -10))
           AND NOT EXISTS`, `         WHERE true
           AND NOT EXISTS`, 'ignores-storage'))
const ignoresLedger = noPost(mutate(MIG, `           AND NOT EXISTS (SELECT 1 FROM public.storage_retirements sr WHERE sr.bucket_id = 'photos' AND sr.name = left(t, -10))) q;`, `           AND true) q;`, 'ignores-ledger'))
const foreignBody = `CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[]) RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT n FROM unnest(p_names) n WHERE false $f$;`

// ---- 4. restore runbook ------------------------------------------------------------------------------------------------------------
// SNAP is taken after the previous migrations and BEFORE this one: the definition (pg_get_functiondef: body, language, volatility, SECURITY DEFINER,
// search_path), the owner, the ACL and md5(prosrc) of both functions. The restore must put exactly that back.
const PRED = { refs: '1763874eab73f39e2703817fa02b6790', mark: '27d0e272f33c6ac9376156bc55e58a70' }   // the md5s the migration's guard accepts as predecessors
const NEWMD5 = { refs: 'd797f9e932db8b872282339cde7b49c3', mark: '652c99181bcf14a66477db28c1e0475a' }
const FNS = [['storage_refs_among', 'public.storage_refs_among(text, text[])', 'refs'], ['selfie_retention_mark', 'public.selfie_retention_mark(uuid)', 'mark']]
const SNAP = `
CREATE TABLE public.zz_restore_snap AS
  SELECT p.proname::text AS fn, pg_get_functiondef(p.oid) AS def, md5(p.prosrc) AS md5, p.proconfig AS cfg, p.proacl::text AS acl, p.proowner::regrole::text AS owner
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('storage_refs_among', 'selfie_retention_mark');
`
const sameAsSnap = (fn, sig) => `(SELECT count(*) FROM public.zz_restore_snap s, pg_proc p
  WHERE s.fn = '${fn}' AND p.oid = '${sig}'::regprocedure AND s.def = pg_get_functiondef(p.oid) AND s.md5 = md5(p.prosrc) AND s.cfg = p.proconfig AND s.acl = p.proacl::text AND s.owner = p.proowner::regrole::text) = 1`
const restoredChecks = `
${assert(`(SELECT count(*) FROM public.zz_restore_snap) = 2`, 'restore: the snapshot of the previous bodies is missing')}
${FNS.map(([fn, sig, k]) => `
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = '${sig}'::regprocedure) = '${PRED[k]}'`, `restore: ${fn} is not the body the guard of this migration names as its predecessor (md5)`)}
${assert(sameAsSnap(fn, sig), `restore: ${fn} is not identical to what the previous migrations left (definition, md5, proconfig, ACL, owner)`)}
${assert(`has_function_privilege('service_role', '${sig}', 'EXECUTE') AND NOT has_function_privilege('anon', '${sig}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${sig}', 'EXECUTE')`, `restore: ${fn} must stay service_role only`)}`).join('')}
`
const newStateChecks = `
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.storage_refs_among(text, text[])'::regprocedure) = '${NEWMD5.refs}' AND (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.selfie_retention_mark(uuid)'::regprocedure) = '${NEWMD5.mark}'`, 'round trip: the migration did not put its own bodies back after the restore')}
${assert(`NOT (${sameAsSnap('storage_refs_among', 'public.storage_refs_among(text, text[])')}) AND NOT (${sameAsSnap('selfie_retention_mark', 'public.selfie_retention_mark(uuid)')})`, 'the snapshot must differ from the bodies of this migration (otherwise the restore proof compares nothing)')}
`
const noVerify = (s) => s.slice(0, s.indexOf('DO $verify_storage_refs_thumb_restore$'))   // controls change the restore's text, so its own postcondition must not fire first
const brokenRestore = noVerify(mutate(RESTORE, `WHERE n = ANY (v_hit) OR (n LIKE '%.thumb.jpg' AND left(n, -10) = ANY (v_hit));`, `WHERE n = ANY (v_hit);`, 'restore-body'))

// A plain `psql -f <runbook>` as the header promises (default settings: autocommit, ON_ERROR_STOP off, no --single-transaction). The arm session itself runs
// with ON_ERROR_STOP=1, which would hide a missing BEGIN / COMMIT (it stops at the first error), so the runbook is written to a file in the container and run by a
// CHILD psql (stdout / stderr into a file, read back into zz_child_out). FOREIGN is the world it runs over: the migration is applied, then storage_refs_among is
// replaced by a foreign body (the guard must refuse), then both functions are snapshotted (zz_restore_snap) so "nothing replaced" is a comparison with that snapshot.
const PLAIN_TAG = '$plain_restore_text$'
const plainPsql = (text) => {
  if (text.includes(PLAIN_TAG)) throw new Error('the dollar-quote tag of plainPsql occurs in the runbook text')
  return `
\\pset format unaligned
\\pset tuples_only on
\\o /tmp/zz-restore.sql
SELECT ${PLAIN_TAG}${text}${PLAIN_TAG};
\\o
\\pset tuples_only off
\\pset format aligned
\\! psql -U postgres -d arm -f /tmp/zz-restore.sql > /tmp/zz-restore.out 2>&1
\\set childout \`cat /tmp/zz-restore.out\`
CREATE TABLE public.zz_child_out AS SELECT :'childout'::text AS t;
`
}
const FOREIGN = OLD_MIG + '\n' + MIG + '\n' + foreignBody + SNAP
const nothingReplacedChecks = `
${assert(`(SELECT count(*) FROM public.zz_restore_snap) = 2`, 'plain psql: the snapshot of the foreign state is missing')}
${assert(`(SELECT t FROM public.zz_child_out) LIKE '%something else changed it%'`, 'plain psql: the child psql did not report the guard refusing the foreign body (did it run at all?)')}
${assert(`NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname IN ('storage_refs_among', 'selfie_retention_mark') AND pronamespace = 'public'::regnamespace AND md5(prosrc) IN ('${PRED.refs}', '${PRED.mark}'))`, 'plain psql: a function was replaced by a body of the previous migrations although the guard refused (the runbook is not atomic)')}
${FNS.map(([fn, sig]) => assert(sameAsSnap(fn, sig), `plain psql: ${fn} is not identical to the state before the refused run (definition, md5, proconfig, ACL, owner)`)).join('\n')}
`
const unwrappedRestore = mutate(mutate(RESTORE, '\nBEGIN;\n', '\n', 'unwrapped-begin'), '\nCOMMIT;\n', '\n', 'unwrapped-commit')

export default {
  fixture: old.fixture,
  payload: OLD_MIG + '\n' + MIG,
  arms: [
    { name: '#1870 a registry row naming only <k>.thumb.jpg protects <k>: the orphan claim of the pair claims neither, an original asked alone is protected, a pair named by its original still is, an unreferenced pair is still claimed', setup: refsSetup, check: refsChecks, expect: 'pass' },
    { name: '#1934 a retired thumbnail whose original is gone (not in storage, no ledger row) stamps rows naming the original; an original still in storage, or with its own ledger row, keeps its rows unstamped; idempotent', setup: markSetup, check: markChecks, expect: 'pass' },
    { name: '#1934 a stamp that already exists is never overwritten', setup: markSetup, check: legacyChecks, expect: 'pass' },
    { name: 'predecessor guard: a function body that is neither the previous migration\'s nor this file\'s is refused and nothing is replaced', payload: OLD_MIG + '\n' + foreignBody + '\n' + MIG, check: '', expectError: 'something else changed it' },
    { name: 're-apply is a no-op (the guard accepts this file\'s own bodies) and the new rules still hold', payload: OLD_MIG + '\n' + MIG + '\n' + MIG, setup: refsSetup, check: refsChecks, expect: 'pass' },
    { name: 'grants: both functions stay service_role only; authenticated is refused', check: grantChecks, expect: 'pass' },

    // ===== the restore runbook, executed as written ====================================================================================
    { name: 'restore runbook: after the migration it puts both functions back to the predecessor bodies (md5 the guard names, identical definition, proconfig, ACL, owner)', payload: OLD_MIG + SNAP + MIG, inject: RESTORE, check: restoredChecks, expect: 'pass' },
    { name: 'restore runbook: it also accepts the previous bodies (nothing to undo) and a second run is a no-op', payload: OLD_MIG + SNAP, inject: RESTORE + '\n' + RESTORE, check: restoredChecks, expect: 'pass' },
    { name: 'restore runbook round trip: restore, then re-applying the migration succeeds, its bodies are back and the new rules hold', payload: OLD_MIG + SNAP + MIG, setup: refsSetup, inject: RESTORE + '\n' + MIG, check: newStateChecks + refsChecks, expect: 'pass' },
    { name: 'restore runbook guard: a function body that is neither the previous migration\'s nor this file\'s is refused', payload: OLD_MIG + SNAP + MIG + '\n' + foreignBody, inject: RESTORE, check: '', expectError: 'something else changed it' },

    { name: 'restore runbook, plain psql -f (autocommit, no ON_ERROR_STOP): the guard refuses a foreign body and NOTHING is replaced (both bodies identical to before the run)', payload: FOREIGN, inject: plainPsql(RESTORE), check: nothingReplacedChecks, expect: 'pass' },

    // ===== CONTROLS: each must go RED ===================================================================================================
    { name: 'CONTROL restore not run: the migration\'s bodies are still in place, the restore checks must see it', payload: OLD_MIG + SNAP + MIG, check: restoredChecks, expectError: 'restore: storage_refs_among is not the body the guard of this migration names as its predecessor' },
    { name: 'CONTROL a restore whose storage_refs_among body is off (the thumbnail hit rule is back)', payload: OLD_MIG + SNAP + MIG, inject: brokenRestore, check: restoredChecks, expectError: 'restore: storage_refs_among is not the body the guard of this migration names as its predecessor' },
    { name: 'CONTROL the same plain psql run with the runbook\'s BEGIN / COMMIT cut out: the guard raises but the CREATE OR REPLACE statements still overwrite both bodies', payload: FOREIGN, inject: plainPsql(unwrappedRestore), check: nothingReplacedChecks, expectError: 'plain psql: a function was replaced by a body of the previous migrations' },
    { name: 'CONTROL a function reopened to authenticated after the restore', payload: OLD_MIG + SNAP + MIG, inject: RESTORE + '\nGRANT EXECUTE ON FUNCTION public.storage_refs_among(text, text[]) TO authenticated;', check: restoredChecks, expectError: 'restore: storage_refs_among is not identical to what the previous migrations left' },
    { name: 'CONTROL the previous migrations alone (no fix): the orphan claim deletes the original of a pair whose row names only the thumbnail', payload: OLD_MIG, setup: refsSetup, check: refsChecks, expectError: 'storage_refs_among: a row naming only the thumbnail' },
    { name: 'CONTROL the previous migrations alone (no fix): a row naming the lost original stays unstamped', payload: OLD_MIG, setup: markSetup, check: markChecks, expectError: 'mark: expected 3 retirements and 4 stamped rows' },
    { name: 'CONTROL a hit on the thumbnail protects nothing', payload: OLD_MIG + '\n' + noHitRule, setup: refsSetup, check: refsChecks, expectError: 'storage_refs_among: a row naming only the thumbnail' },
    { name: 'CONTROL the original is not looked up under its thumbnail name: an original asked about alone is unprotected', payload: OLD_MIG + '\n' + noLookup, setup: refsSetup, check: refsChecks, expectError: 'an original asked about alone is protected' },
    { name: 'CONTROL no stamping of the lost original', payload: OLD_MIG + '\n' + noLostOriginal, setup: markSetup, check: markChecks, expectError: 'mark: expected 3 retirements and 4 stamped rows' },
    { name: 'CONTROL stamping although the original is still in storage', payload: OLD_MIG + '\n' + ignoresStorage, setup: markSetup, check: markChecks, expectError: 'mark: expected 3 retirements and 4 stamped rows' },
    { name: 'CONTROL stamping although the original has its own ledger row', payload: OLD_MIG + '\n' + ignoresLedger, setup: markSetup, check: markChecks, expectError: 'mark: expected 3 retirements and 4 stamped rows' },
    { name: 'CONTROL function reopened to authenticated', inject: 'GRANT EXECUTE ON FUNCTION public.selfie_retention_mark(uuid) TO authenticated;', check: grantChecks, expectError: 'must stay service_role only' },
  ],
}
