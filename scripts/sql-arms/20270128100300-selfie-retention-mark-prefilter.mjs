// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270128100300_selfie_retention_mark_prefilter (#2297, follow-up of #1856 / #2295). selfie_retention_mark gets the scan pre-filter (the reference contains a percent sign OR its
// last path segment is the last segment of a name stamped on) before the storage_ref_candidates test of each of its three stamping UPDATEs. Proved on top of the fixture
// chain of 20261215100000-storage-claim-hardening.mjs (imported, never edited: everything up to #2295 is applied, so the body in place when this payload runs is the one
// production has, md5 652c99181bcf14a66477db28c1e0475a):
//   1. DIFFERENTIAL: the predecessor body (installed as public.zz_mark_old, its md5 asserted) and the new body run over the SAME rows, each inside a rolled-back
//      subtransaction (public.zz_run), and must produce the same stamped rows in all three tables, the same ledger end state and the same return value, for the
//      everything-sweep (run id NULL) and for one run id. The fixture covers every reference form (raw, space, URL-encoded slash, literal percent, bare key, non-public
//      URL), thumbnail pairs both ways, the #1934 lost-original case (also URL-encoded), an original with its own ledger row, an existing legacy stamp, and near-misses
//      that must NOT stamp (query string, fragment, other bucket, movement-documents prefix, other folder, longer last segment, trailing slash). The same arm checks
//      the result against the fixture's own expectation, so "old and new both stamp nothing" cannot pass.
//   2. CONTROLS: a wrong-segment filter (all three UPDATEs, then each UPDATE alone), the percent arm removed, and the segment list built from the unexpanded names (a
//      pair-crossing reference loses its row) each go red on the differential. A control that swaps the IN-subselect for the array-membership form leaves the stamps
//      identical (it is a speed regression, not a behaviour one), so the migration's postcondition is what refuses it: proved by a control on that message.
//   3. the predecessor guard (a foreign selfie_retention_mark, a foreign storage_ref_candidates: the function the proof rests on), a re-apply is a no-op, attributes
//      and grants (VOLATILE SECURITY DEFINER, exact search_path, service_role only, authenticated refused).
import fs from 'node:fs'
import chain from './20261215100000-storage-claim-hardening.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20270128100300_selfie_retention_mark_prefilter.sql', 'utf8')
const CHAIN = chain.payload   // everything up to #2295: the predecessor body of selfie_retention_mark is in place
const noPost = (s) => s.slice(0, s.indexOf('-- ---- 2. postcondition'))   // controls change the function text, so the migration's own postcondition must not fire first
const LIVE_MD5 = '652c99181bcf14a66477db28c1e0475a'

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const D = 'guard-soundoffs/d/'
const tn = (name) => `${name}.thumb.jpg`
const RUN_A = '00000000-0000-0000-0000-00000000aaaa'
const RUN_B = '00000000-0000-0000-0000-00000000bbbb'
const RUNARG = `'${RUN_A}'::uuid`   // spliced INTO a text argument below, so quoted once more at the call site
const OLDAGE = "now() - interval '1461 days'"
const TABLES = ['g', 's', 'd']   // guard_soundoffs, sa_soundoffs, deployment_soundoffs
const TBL = { g: 'guard_soundoffs', s: 'sa_soundoffs', d: 'deployment_soundoffs' }

// ---- the fixture: every row is registered with the key it must (or must not) be stamped under --------------------------------------------------------------------
const rowSql = (t, ref) => t === 'd'
  ? `INSERT INTO public.deployment_soundoffs (photo_url, sounded_off_at, created_at) VALUES (${q(ref)}, ${OLDAGE}, ${OLDAGE});`
  : `INSERT INTO public.${TBL[t]} (photo_url, submitted_at) VALUES (${q(ref)}, ${OLDAGE});`
const FORMS = {
  raw: { name: (i) => `${D}raw-${i}.jpg`, ref: (n) => BASE + n },
  space: { name: (i) => `${D}sp ace-${i}.jpg`, ref: (n) => BASE + encodeURI(n) },
  slash: { name: (i) => `${D}sl/ash-${i}.jpg`, ref: (n) => BASE + n.replace('/ash', '%2Fash') },   // an encoded slash: the decoded name gains a '/', only the percent arm sees it
  pct: { name: (i) => `${D}p%41-${i}.jpg`, ref: (n) => BASE + n.replace('%', '%25') },              // a literal percent sign in the name
  bare: { name: (i) => `${D}bare-${i}.jpg`, ref: (n) => n },
  nonpublic: { name: (i) => `${D}np-${i}.jpg`, ref: (n) => `http://127.0.0.1:54321/storage/v1/object/photos/${n}` },
}
const rows = []      // { t, ref, stamped, run }  (run = the ledger run that decides it)
const ledger = []    // { name, state, run }
const objects = []   // storage.objects names that exist
const legacy = []    // { t, ref }: already stamped (reason NULL), must stay as they are
const addRow = (t, ref, stamped, run) => rows.push({ t, ref, stamped, run })
const addLedger = (name, state, run) => ledger.push({ name, state, run })

for (const t of TABLES) {
  // A. a retired ORIGINAL in every reference form: the row naming it, and the row naming its thumbnail, are stamped
  for (const [f, F] of Object.entries(FORMS)) {
    const run = f === 'pct' ? RUN_B : RUN_A
    const name = F.name(`a${t}`)
    addLedger(name, 'removed', run)
    addRow(t, F.ref(name), true, run)
    addRow(t, F.ref(tn(name)), true, run)
  }
  // B. a retired THUMBNAIL whose original is still in storage: only the row naming the thumbnail is stamped
  { const k = `${D}b-${t}.jpg`; objects.push(k); addLedger(tn(k), 'removed', RUN_A); addRow(t, BASE + k, false, RUN_A); addRow(t, BASE + tn(k), true, RUN_A) }
  // C. #1934: a retired thumbnail whose original is GONE (no object, no ledger row): rows naming the original are stamped too, also URL-encoded
  { const k = `${D}c-${t}.jpg`; addLedger(tn(k), 'removed', RUN_A); addRow(t, BASE + k, true, RUN_A); addRow(t, BASE + tn(k), true, RUN_A)
    const e = `${D}c sp-${t}.jpg`; addLedger(tn(e), 'removed', RUN_B); addRow(t, BASE + encodeURI(e), true, RUN_B) }
  // D. a retired thumbnail whose original has its own (claimed) ledger row: the original's row decides, the row naming it is NOT stamped
  { const k = `${D}d-${t}.jpg`; addLedger(tn(k), 'removed', RUN_A); addLedger(k, 'claimed', RUN_A); addRow(t, BASE + k, false, RUN_A); addRow(t, BASE + tn(k), true, RUN_A) }
  // E. near-misses of a retired original X: none of these names X
  { const x = `${D}e-${t}.jpg`; addLedger(x, 'removed', RUN_A)
    addRow(t, BASE + x + '?t=1', false, RUN_A)                                  // a query string stays in the name
    addRow(t, BASE + x + '#f', false, RUN_A)                                    // so does a fragment
    addRow(t, `http://127.0.0.1:54321/storage/v1/object/public/videos/${x}`, false, RUN_A)   // same name, other bucket
    addRow(t, `movement-documents/${x}`, false, RUN_A)                          // the movement-documents prefix: another bucket
    addRow(t, BASE + `${D}zz/e-${t}.jpg`, false, RUN_A)                          // same last segment, other folder
    addRow(t, BASE + `${D}ae-${t}.jpg`, false, RUN_A)                            // a longer last segment ending in X's
    addRow(t, BASE + x + '/', false, RUN_A) }                                    // a trailing slash
  // F. an object with no ledger row: its row is never stamped
  { const k = `${D}f-${t}.jpg`; objects.push(k); addRow(t, BASE + k, false, RUN_A) }
  // G. a row that already carries a (legacy) stamp stays as it is
  { const k = `${D}g-${t}.jpg`; addLedger(k, 'removed', RUN_A); legacy.push({ t, ref: BASE + k }) }
  // H. filler the filter has to drop
  for (let i = 0; i < 25; i++) addRow(t, BASE + `${D}filler/${t}-${i}.jpg`, false, RUN_A)
}
const keyOf = (r) => `${r.t}|${r.ref}|retention`
const setup = `
${objects.map((n) => `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ('photos', ${q(n)}, '{"size": 1000}'::jsonb, ${OLDAGE}, ${OLDAGE});`).join('\n')}
${rows.map((r) => rowSql(r.t, r.ref)).join('\n')}
${legacy.map((l) => rowSql(l.t, l.ref)).join('\n')}
${legacy.map((l) => `UPDATE public.${TBL[l.t]} SET photo_lost_at = '2026-10-09T00:00:00Z' WHERE photo_url = ${q(l.ref)};`).join('\n')}
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (NULL, ${OLDAGE});
-- the ledger rows go in AFTER the sound-off rows (the barrier trigger would degrade a row inserted behind an existing ledger row)
${ledger.map((l) => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ('photos', ${q(l.name)}, 'retention', '${l.state}', '${l.run}', ${l.state === 'removed' ? 'now()' : 'NULL'});`).join('\n')}

-- zz_run: run one body over the current rows INSIDE a subtransaction that is rolled back, and keep what it did (stamped rows, legacy rows, ledger, return value)
CREATE TABLE public.zz_cap (tag text, kind text, val text);
CREATE TABLE public.zz_expect (tag text, val text);
CREATE FUNCTION public.zz_run(p_tag text, p_fn text, p_arg text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE
  j jsonb;
  v_rows text[];
  v_leg text[];
  v_led text[];
BEGIN
  BEGIN
    EXECUTE format('SELECT %s(%s)', p_fn, p_arg) INTO j;
    SELECT coalesce(array_agg(x), ARRAY[]::text[]) INTO v_rows FROM (
      SELECT 'g|' || photo_url || '|' || photo_lost_reason AS x FROM public.guard_soundoffs WHERE photo_lost_reason = 'retention'
      UNION ALL SELECT 's|' || photo_url || '|' || photo_lost_reason FROM public.sa_soundoffs WHERE photo_lost_reason = 'retention'
      UNION ALL SELECT 'd|' || photo_url || '|' || photo_lost_reason FROM public.deployment_soundoffs WHERE photo_lost_reason = 'retention') u;
    SELECT coalesce(array_agg(x), ARRAY[]::text[]) INTO v_leg FROM (
      SELECT 'g|' || photo_url || '|' || coalesce(photo_lost_reason, 'NULL') || '|' || photo_lost_at::text AS x FROM public.guard_soundoffs WHERE photo_lost_at IS NOT NULL AND photo_lost_reason IS DISTINCT FROM 'retention'
      UNION ALL SELECT 's|' || photo_url || '|' || coalesce(photo_lost_reason, 'NULL') || '|' || photo_lost_at::text FROM public.sa_soundoffs WHERE photo_lost_at IS NOT NULL AND photo_lost_reason IS DISTINCT FROM 'retention'
      UNION ALL SELECT 'd|' || photo_url || '|' || coalesce(photo_lost_reason, 'NULL') || '|' || photo_lost_at::text FROM public.deployment_soundoffs WHERE photo_lost_at IS NOT NULL AND photo_lost_reason IS DISTINCT FROM 'retention') u;
    SELECT coalesce(array_agg(name || '|' || state || '|' || (marked_at IS NOT NULL)::text), ARRAY[]::text[]) INTO v_led FROM public.storage_retirements;
    RAISE EXCEPTION 'zz_rollback' USING ERRCODE = 'ZZ001';
  EXCEPTION WHEN SQLSTATE 'ZZ001' THEN NULL;
  END;
  INSERT INTO public.zz_cap SELECT p_tag, 'row', unnest(v_rows);
  INSERT INTO public.zz_cap SELECT p_tag, 'legacy', unnest(v_leg);
  INSERT INTO public.zz_cap SELECT p_tag, 'ledger', unnest(v_led);
  INSERT INTO public.zz_cap VALUES (p_tag, 'result', j::text);
END $f$;
-- what each run must stamp: every row registered stamped = true (everything-sweep), those decided by RUN_A alone (one run id)
INSERT INTO public.zz_expect VALUES
  ${[...rows.filter((r) => r.stamped).map((r) => `('all', ${q(keyOf(r))})`), ...rows.filter((r) => r.stamped && r.run === RUN_A).map((r) => `('run', ${q(keyOf(r))})`)].join(',\n  ')};
`

// the predecessor copy and its runs sit INSIDE the payload, between the chain and the migration (statement order is fixture, setup, payload)
const oldCopy = `
DO $c$ BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.selfie_retention_mark(uuid)'::regprocedure) <> '${LIVE_MD5}' THEN
    RAISE EXCEPTION 'differential: the body in place before the migration is not production''s live body';
  END IF;
  EXECUTE replace(pg_get_functiondef('public.selfie_retention_mark(uuid)'::regprocedure), 'public.selfie_retention_mark', 'public.zz_mark_old');
END $c$;
SELECT public.zz_run('old_all', 'public.zz_mark_old', 'NULL');
SELECT public.zz_run('old_run', 'public.zz_mark_old', ${q(RUNARG)});
`
const withOld = (mig) => `${CHAIN}\n${oldCopy}\n${mig}`

const sameCap = (a, b) => `NOT EXISTS (SELECT kind, val FROM public.zz_cap WHERE tag = '${a}' EXCEPT SELECT kind, val FROM public.zz_cap WHERE tag = '${b}')
  AND NOT EXISTS (SELECT kind, val FROM public.zz_cap WHERE tag = '${b}' EXCEPT SELECT kind, val FROM public.zz_cap WHERE tag = '${a}')`
const stampedSet = (tag) => `(SELECT val FROM public.zz_cap WHERE tag = '${tag}' AND kind = 'row')`
const diffChecks = `
SELECT public.zz_run('new_all', 'public.selfie_retention_mark', 'NULL');
SELECT public.zz_run('new_run', 'public.selfie_retention_mark', ${q(RUNARG)});
${assert(`(SELECT count(*) FROM public.zz_cap WHERE tag = 'old_all' AND kind = 'row') > 30 AND (SELECT count(*) FROM public.zz_cap WHERE tag = 'old_run' AND kind = 'row') > 20 AND (SELECT count(*) FROM public.zz_cap WHERE tag = 'old_all' AND kind = 'ledger') > 30`, 'differential: the predecessor capture is empty (the arm would compare nothing)')}
${assert(`NOT EXISTS (SELECT val FROM public.zz_expect WHERE tag = 'all' EXCEPT ${stampedSet('old_all')}) AND NOT EXISTS (${stampedSet('old_all')} EXCEPT SELECT val FROM public.zz_expect WHERE tag = 'all')`, 'differential: the predecessor everything-sweep is not what the fixture expects (a row it should stamp is missing or one it must not stamp is there)')}
${assert(`NOT EXISTS (SELECT val FROM public.zz_expect WHERE tag = 'run' EXCEPT ${stampedSet('old_run')}) AND NOT EXISTS (${stampedSet('old_run')} EXCEPT SELECT val FROM public.zz_expect WHERE tag = 'run')`, 'differential: the predecessor single-run sweep is not what the fixture expects')}
${assert(sameCap('old_all', 'new_all'), 'differential: the new body and the predecessor differ on the everything-sweep (stamped rows, legacy rows, ledger or return value)')}
${assert(sameCap('old_run', 'new_run'), 'differential: the new body and the predecessor differ on the single-run sweep (stamped rows, legacy rows, ledger or return value)')}
${assert(`NOT EXISTS (SELECT val FROM public.zz_expect WHERE tag = 'all' EXCEPT ${stampedSet('new_all')}) AND NOT EXISTS (${stampedSet('new_all')} EXCEPT SELECT val FROM public.zz_expect WHERE tag = 'all')`, 'differential: the new everything-sweep is not what the fixture expects')}
${assert(`(SELECT count(*) FROM public.zz_cap WHERE tag = 'new_all' AND kind = 'legacy') = ${legacy.length + 1} AND (SELECT count(*) FROM public.zz_cap WHERE tag = 'new_all' AND kind = 'legacy' AND val LIKE '%|NULL|2026-10-09%') = ${legacy.length + 1}`, 'differential: an existing legacy stamp was changed or lost (the fixture world carries one of its own, hence + 1)')}
`

// ---- controls ------------------------------------------------------------------------------------------------------------------------------------------------
const PRED_TEXT = `AND (position('%' IN t.photo_url) > 0 OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))`
const mutateAt = (src, from, to, nth, label) => {
  const parts = src.split(from)
  if (parts.length !== 4) throw new Error(`control ${label}: expected 3 occurrences of the filter, found ${parts.length - 1}`)
  return parts.reduce((acc, p, i) => (i === 0 ? p : acc + (nth === 'all' || nth === i ? to : from) + p), '')
}
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return parts.join(to)
}
const M0 = noPost(MIG)
const WRONG = PRED_TEXT.replace("'/', -1)", "'/', 1)")
const NOPCT = `AND (split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))`
const mWrongAll = mutateAt(M0, PRED_TEXT, WRONG, 'all', 'wrong-all')
const mWrongNth = [1, 2, 3].map((n) => mutateAt(M0, PRED_TEXT, WRONG, n, `wrong-${n}`))
const mNoPct = mutateAt(M0, PRED_TEXT, NOPCT, 'all', 'no-percent')
const mUnexpanded = mutate(M0, `INTO v_segs FROM unnest(v_omatch) AS m`, `INTO v_segs FROM unnest(v_orig || v_thumb) AS m`, 'unexpanded')
const mAnyForm = mutateAt(MIG, PRED_TEXT, `AND (position('%' IN t.photo_url) > 0 OR split_part(t.photo_url, '/', -1) = ANY (v_segs))`, 'all', 'any-form')

// ---- guard, attributes ---------------------------------------------------------------------------------------------------------------------------------------
const foreignMark = `CREATE OR REPLACE FUNCTION public.selfie_retention_mark(p_run_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT '{"retirements": 0, "soundoffs": 0}'::jsonb $f$;`
const foreignCandidates = `CREATE OR REPLACE FUNCTION public.storage_ref_candidates(p_ref text, p_default_bucket text) RETURNS TABLE(bucket_id text, name text) LANGUAGE sql IMMUTABLE STRICT SET search_path TO 'pg_catalog', 'pg_temp'
AS $f$ SELECT p_default_bucket, lower(p_ref) $f$;`
const attrChecks = `
${assert(`(SELECT count(*) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace) = 1`, 'attributes: selfie_retention_mark must have exactly one overload')}
${assert(`(SELECT provolatile = 'v' AND prosecdef AND proconfig = ARRAY['search_path=public, pg_temp'] AND prorettype = 'jsonb'::regtype AND pronargs = 1 AND proargtypes::text = '2950' FROM pg_proc WHERE oid = 'public.selfie_retention_mark(uuid)'::regprocedure)`, 'attributes: selfie_retention_mark is VOLATILE SECURITY DEFINER with exactly search_path public, pg_temp, jsonb, one uuid argument')}
${assert(`has_function_privilege('service_role', 'public.selfie_retention_mark(uuid)', 'EXECUTE') AND NOT has_function_privilege('anon', 'public.selfie_retention_mark(uuid)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.selfie_retention_mark(uuid)', 'EXECUTE')`, 'attributes: selfie_retention_mark must stay service_role only')}
${assert(`NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = 'public.selfie_retention_mark(uuid)'::regprocedure AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole))`, 'attributes: selfie_retention_mark must be EXECUTE-able by nobody but its owner and service_role')}
${asAuth(11)}
DO $x$ BEGIN PERFORM public.selfie_retention_mark(NULL); RAISE EXCEPTION 'not refused: authenticated mark'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END $x$;
${asPostgres}
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := public.selfie_retention_mark(NULL); IF j IS NULL OR NOT (j ? 'retirements') OR NOT (j ? 'soundoffs') THEN RAISE EXCEPTION 'attributes: the return shape changed: %', j; END IF; END $x$;
${asPostgres}
`

export default {
  fixture: chain.fixture,
  payload: `${CHAIN}\n${MIG}`,
  arms: [
    { name: '#2297 differential: the new body stamps exactly the rows the predecessor stamps (every reference form, thumbnail pairs, the #1934 lost original, near-misses), ledger and return value included, for the sweep and for one run id', setup, payload: withOld(MIG), check: diffChecks, expect: 'pass' },
    { name: 'attributes and grants: VOLATILE SECURITY DEFINER, exact search_path, service_role only, authenticated refused, return shape unchanged', check: attrChecks, expect: 'pass' },
    { name: 'predecessor guard: a foreign selfie_retention_mark makes the migration raise and change nothing', payload: `${CHAIN}\n${foreignMark}\n${MIG}`, check: '', expectError: 'guard_selfie_mark_prefilter: selfie_retention_mark is not the body of 20261211100000' },
    { name: 'predecessor guard: a foreign storage_ref_candidates (the function the pre-filter proof rests on) makes the migration raise and change nothing', payload: `${CHAIN}\n${foreignCandidates}\n${MIG}`, check: '', expectError: 'guard_selfie_mark_prefilter: storage_ref_candidates is not the body the scan pre-filter was proved for' },
    { name: 're-apply is a no-op (the guard accepts this file\'s own body) and the differential still holds', setup, payload: withOld(`${MIG}\n${MIG}`), check: diffChecks, expect: 'pass' },

    // ===== CONTROLS: each must go RED ==========================================================================================================
    { name: 'CONTROL wrong segment (the FIRST path segment) in all three UPDATEs: stamped rows are lost', setup, payload: withOld(mWrongAll), check: diffChecks, expectError: 'differential:' },
    ...mWrongNth.map((m, i) => ({ name: `CONTROL wrong segment in the ${['guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs'][i]} UPDATE alone: that table loses its stamped rows`, setup, payload: withOld(m), check: diffChecks, expectError: 'differential:' })),
    { name: 'CONTROL the percent arm removed: an encoded slash and an encoded lost original are no longer stamped', setup, payload: withOld(mNoPct), check: diffChecks, expectError: 'differential:' },
    { name: 'CONTROL v_segs built from the unexpanded names (no thumbnail names, no lost originals): a pair-crossing reference loses its row', setup, payload: withOld(mUnexpanded), check: diffChecks, expectError: 'differential:' },
    { name: 'postcondition: an extra role that already holds EXECUTE (kept by CREATE OR REPLACE) makes the migration raise (R1-B2)', payload: `${CHAIN}\nCREATE ROLE zz_selfie_mark_reporter NOLOGIN;\nGRANT EXECUTE ON FUNCTION public.selfie_retention_mark(uuid) TO zz_selfie_mark_reporter;\n${MIG}`, check: '', expectError: 'is not EXECUTE-able by service_role only' },
    { name: 'CONTROL the array-membership form (= ANY (v_segs)) is refused by the migration\'s own postcondition (it stamps the same rows, only slower, so the differential cannot see it)', payload: `${CHAIN}\n${mAnyForm}`, check: '', expectError: 'does not carry the scan pre-filter in its IN-subselect form' },
  ],
}
