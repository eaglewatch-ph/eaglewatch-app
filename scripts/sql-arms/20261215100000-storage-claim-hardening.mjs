// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261215100000_storage_claim_hardening (#2197 + #1856 + #2253, plus the #2193 controls of the functions it rewrites). Four SECURITY DEFINER functions of the
// storage retirement protocol are replaced, each by its CURRENT body with only the marked edits, and proved on top of the fixture chain of
// 20261211100000-storage-refs-thumb-protection.mjs (imported, never edited: part R, the retention migration and #2194 are applied, so the four PREDECESSOR bodies
// are in place when this payload runs):
//   1. PAIR-ATOMIC claim (#2197), both purposes: a name is claimed only when the call holds BOTH lock slots of its pair and an original only together with its
//      existing thumbnail (any row of that name, with or without metadata.size). Real two-session arms (slot busy, writer mid-save in both orders), an orphan
//      original with a young thumbnail, a thumbnail row without a size.
//   2. SCAN PRE-FILTER (#1856) in three places: proved by a DIFFERENTIAL arm (old body vs new body on one adversarial fixture: every reference form in a scalar and
//      an array arm, every age source, pair-crossing batches, near-misses), with a CONTROL pair (wrong segment / no percent pass) for EACH of the three sites.
//   3. STALE CLAIMS (#2253): objects that are gone come first, then claimed_at, bucket_id, name, and the limit applies after that ordering.
//   4. attributes (the claim carries statement_timeout 5s), the predecessor guard (a foreign body in any one function changes nothing; a foreign storage_ref_candidates, the function the pre-filter's proof rests on, is refused too), a re-apply is a no-op.
//   5. #2193 items on the NEW bodies: 16 (100-name cap), 17 + 63 (purpose / NULL / retention bucket), 18, 19, 20, 22, 57, 59, 62.
//   6. the RESTORE runbook (docs/runbooks/2026-12-15-storage-claim-hardening-restore.sql, read as written) and its refusals.
// PREDECESSOR-RED LIST: the migration absent (the four predecessor bodies alone) must be red on exactly the behaviour-changing checks, run as the arms named
// "PREDECESSOR red: ...": the three "pair: ... slot busy" arms, "pair: orphan original with a young thumbnail", "pair: thumbnail row without size", the writer-first
// COMMIT and ROLLBACK arms, "stale: absent first" and "claim attributes". The differential arm and the unchanged-behaviour arms are green on the predecessor by
// design; the differential arm is proved by the two wrong-filter controls of every site.
import fs from 'node:fs'
import thumb from './20261211100000-storage-refs-thumb-protection.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = fs.readFileSync('supabase/migrations/20261215100000_storage_claim_hardening.sql', 'utf8')
const PRED = thumb.payload   // part R + retention + #2194: the four predecessor bodies
const noPost = (s) => s.slice(0, s.indexOf('-- ---- 5. postcondition'))   // controls change function text, so their own postcondition must not fire first

const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`
const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const url = (name) => BASE + encodeURI(name)
const tn = (name) => `${name}.thumb.jpg`
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const RUN2 = '00000000-0000-0000-0000-00000000bbbb'
const AGED = "now() - interval '30 days'"
const YOUNG = "now() - interval '1 day'"
const Y4 = "now() - interval '1461 days'"
const obj = (name, created = AGED, bucket = 'photos', meta = '{"size": 1000}') => `(${q(bucket)}, ${q(name)}, ${q(meta)}::jsonb, ${created}, ${created})`
const insObjs = (...rows) => `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${rows.join(', ')};`
const gRow = (name, age = Y4) => `INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(url(name))}, ${age});`
const sRow = (name, age = Y4) => `INSERT INTO public.sa_soundoffs (photo_url, submitted_at) VALUES (${q(url(name))}, ${age});`
const dRow = (name, age = Y4) => `INSERT INTO public.deployment_soundoffs (photo_url, sounded_off_at, created_at) VALUES (${q(url(name))}, ${age}, ${age});`
const claimO = (names, run = RUN, bucket = 'photos') => `public.storage_retire_claim(${q(bucket)}, ${arr(names)}, 'orphan', '${run}')`
const claimR = (names, run = RUN) => `public.storage_retire_claim('photos', ${arr(names)}, 'retention', '${run}')`
const claimStr = (call) => `coalesce(array_to_string(${call}, ','), '')`
const sameSet = (expr, names) => `(SELECT coalesce(array_agg(n ORDER BY n COLLATE "C"), ARRAY[]::text[]) FROM unnest(${expr}) n) = ${arr([...names].sort())}`
// a claim as service_role that must return exactly `names` (the message must not hold a quote)
const claims = (call, names, msg) => `${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${call}; IF NOT (${sameSet('r', names)}) THEN RAISE EXCEPTION '${msg}: %', r; END IF; END $x$;
${asPostgres}`
const refuses = (sql, code, label) => `DO $x$ BEGIN ${sql} RAISE EXCEPTION 'not refused: ${label}'; EXCEPTION WHEN SQLSTATE '${code}' THEN NULL; END $x$;`
const led = (names) => `(SELECT count(*) FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ANY (${arr(names)}))`
const slotOf = (n, bucket = 'photos') => `public.storage_ref_lock_slot('${bucket}', ${q(n)})`
const stateOf = (name) => `(SELECT state FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ${q(name)})`

// ---- two-session helpers (the shape of writerFirst / claimFirst in 20261019121900 and holdSlotRace in 20261019122200) ---------------------
const raceGate = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
// s1 stays open until s2 has FINISHED (a try-lock claim finishes at once; one that waited would not, and s1 reports it)
const raceWait = `RESET ROLE; DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race: s2 never finished';
END $w$;`
// s1 stays open until s2 (the writer) is seen BLOCKED on an advisory lock s1 holds
const waitForS2 = `RESET ROLE; DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))
               AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1 on an advisory lock';
END $w$;`
// s1 holds the SHARED slot lock of `held` (like a writer) until s2 (a claim) has finished
const holdRace = (held, call) => ({
  s1: `BEGIN; RESET ROLE; SELECT pg_advisory_xact_lock_shared(public.storage_ref_lock_ns(), ${slotOf(held)}); ${raceWait} COMMIT;`,
  s2: `${raceGate} ${asService} INSERT INTO public.race_results SELECT 's2', ${claimStr(call)}; ${asPostgres}`,
})
const s2Outcome = (want, msg) => assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = ${q(want)}`, msg)
const s1Outcome = (want, msg) => assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = ${q(want)}`, msg)

// ---- 1. pair-atomic claim ------------------------------------------------------------------------------------------------------------
const pair = (tag) => ({ o: `hard/${tag}.jpg`, t: tn(`hard/${tag}.jpg`) })
const FREE = 'hard/unrelated-slot.jpg'
const slotsDistinct = (P, extra = []) => assert(`${slotOf(P.o)} <> ${slotOf(P.t)}${extra.map((x) => ` AND ${slotOf(x)} NOT IN (${slotOf(P.o)}, ${slotOf(P.t)})`).join('')}`, 'slot busy fixture: the pair (and the unrelated name) must hash to different slots (pick other names)')

const BT = pair('busy-thumb')                                  // thumbnail slot busy, orphan
const busyThumbSetup = insObjs(obj(BT.o), obj(BT.t))
const busyThumbRace = holdRace(BT.t, claimO([BT.o, BT.t]))
const busyThumbChecks = `${slotsDistinct(BT)}
${s2Outcome('', 'pair busy thumbnail slot: neither name may be claimed')}
${assert(`${led([BT.o, BT.t])} = 0`, 'pair busy thumbnail slot: nothing of the pair may reach the ledger')}
${claims(claimO([BT.o, BT.t]), [BT.o, BT.t], 'pair busy thumbnail slot: after the writer ended the pair must be claimed together')}`

const BO = pair('busy-orig')                                   // original slot busy, stranded thumbnail (the original is absent)
const busyOrigSetup = insObjs(obj(BO.t))
const busyOrigRace = holdRace(BO.o, claimO([BO.t]))
const busyOrigChecks = `${slotsDistinct(BO)}
${s2Outcome('', 'pair busy original slot: the stranded thumbnail must not be claimed')}
${assert(`${led([BO.o, BO.t])} = 0`, 'pair busy original slot: nothing may reach the ledger')}
${claims(claimO([BO.t]), [BO.t], 'pair busy original slot: after the writer ended the thumbnail must be claimed')}`

const PL = pair('partner-locked')                              // the caller sends ONE name; its partner's slot is busy
const partnerSetup = insObjs(obj(PL.o))
const partnerRace = holdRace(PL.t, claimO([PL.o]))
const partnerChecks = `${slotsDistinct(PL)}
${s2Outcome('', 'pair partner slot: a name must not be claimed while the slot of its partner name is busy')}
${assert(`${led([PL.o])} = 0`, 'pair partner slot: nothing may reach the ledger')}
${claims(claimO([PL.o]), [PL.o], 'pair partner slot: after the writer ended the original must be claimed')}`

const FR = pair('free-slot')                                   // an unrelated slot busy: the busy-slot arms above are not vacuous
const freeSetup = insObjs(obj(FR.o), obj(FR.t))
const freeRace = holdRace(FREE, claimO([FR.o, FR.t]))
const freeChecks = `${slotsDistinct(FR, [FREE])}
${s2Outcome([FR.o, FR.t].join(','), 'free slot: the pair must be claimed together')}
${assert(`${led([FR.o, FR.t])} = 2`, 'free slot: both ledger rows must exist')}`

const FS = pair('free-single')                                 // ONE name sent, partner slot free, an unrelated slot busy: claimed (proves the partner slot is locked, not just required)
const freeSingleSetup = insObjs(obj(FS.o))
const freeSingleRace = holdRace(FREE, claimO([FS.o]))
const freeSingleChecks = `${slotsDistinct(FS, [FREE])}
${s2Outcome(FS.o, 'free single: a name whose partner slot is free must be claimed')}
${assert(`${led([FS.o])} = 1`, 'free single: the ledger row must exist')}`

const YG = pair('young-thumb')                                 // orphan original with a thumbnail younger than 8 days
const youngSetup = insObjs(obj(YG.o), obj(YG.t, YOUNG))
const youngChecks = `${claims(claimO([YG.o, YG.t]), [], 'pair young thumbnail: the pair must not be claimed while the thumbnail is inside the grace')}
${claims(claimO([YG.o]), [], 'pair young thumbnail: the original must not be claimed alone')}
${assert(`${led([YG.o, YG.t])} = 0`, 'pair young thumbnail: nothing may reach the ledger')}
UPDATE storage.objects SET created_at = ${AGED}, updated_at = ${AGED} WHERE bucket_id = 'photos' AND name = ${q(YG.t)};
${claims(claimO([YG.o, YG.t]), [YG.o, YG.t], 'pair young thumbnail: once the thumbnail is past the grace both must be claimed together')}`

const SZO = pair('size-orphan')                                // thumbnail row without metadata.size, both purposes
const SZR = { o: 'guard-soundoffs/h/size-ret.jpg', t: tn('guard-soundoffs/h/size-ret.jpg') }
const sizelessSetup = `${insObjs(obj(SZO.o), obj(SZO.t, AGED, 'photos', '{}'), obj(SZR.o, Y4), obj(SZR.t, Y4, 'photos', '{}'))}
${gRow(SZR.o)}`
const sizelessChecks = `${claims(claimO([SZO.o, SZO.t]), [], 'pair thumbnail without size: the orphan pair must not be claimed')}
${claims(claimR([SZR.o, SZR.t]), [], 'pair thumbnail without size: the retention pair must not be claimed')}
${assert(`${led([SZO.o, SZO.t, SZR.o, SZR.t])} = 0`, 'pair thumbnail without size: nothing may reach the ledger')}
DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ANY (${arr([SZO.t, SZR.t])});
${claims(claimO([SZO.o]), [SZO.o], 'pair thumbnail without size: with the thumbnail row gone the orphan original must be claimed')}
${claims(claimR([SZR.o]), [SZR.o], 'pair thumbnail without size: with the thumbnail row gone the retention original must be claimed')}`

// retention is unchanged: the pair goes together, a busy thumbnail slot delays both
const RP = { o: 'guard-soundoffs/h/ret-pair.jpg', t: tn('guard-soundoffs/h/ret-pair.jpg') }
const RB = { o: 'guard-soundoffs/h/ret-busy.jpg', t: tn('guard-soundoffs/h/ret-busy.jpg') }
const retPairSetup = `${insObjs(obj(RP.o, Y4), obj(RP.t, Y4), obj(RB.o, Y4), obj(RB.t, Y4))}
${gRow(RP.o)}
${gRow(RB.o)}`
const retPairChecks = `${claims(claimR([RP.o, RP.t]), [RP.o, RP.t], 'retention pair: the original and its thumbnail must be claimed together')}`
const retBusyRace = holdRace(RB.t, claimR([RB.o, RB.t]))
const retBusyChecks = `${slotsDistinct(RB)}
${s2Outcome('', 'retention pair with a busy thumbnail slot: neither name may be claimed')}
${assert(`${led([RB.o, RB.t])} = 0`, 'retention pair with a busy thumbnail slot: nothing may reach the ledger')}`

// writers: a writer mid-save names only the THUMBNAIL while the claim asks for the pair
const W1 = pair('writer-commit'), W2 = pair('writer-rollback'), W3 = pair('claim-first-doc'), W4 = pair('claim-first-soundoff'), W5 = pair('claim-first-array')
const wSetup = (P) => insObjs(obj(P.o), obj(P.t))
const wInsUir = (name) => `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(name))});`
const writerFirst = (P, endWith) => ({
  s1: `BEGIN; ${asAuth(1)} ${wInsUir(P.t)} ${raceWait} ${endWith};`,
  s2: `${raceGate} ${asService} INSERT INTO public.race_results SELECT 's2', ${claimStr(claimO([P.o, P.t]))}; ${asPostgres}`,
})
const writerCommitChecks = (P) => `${s2Outcome('', 'writer first: the claim must not take the original while a writer holds the thumbnail')}
${assert(`${led([P.o, P.t])} = 0`, 'writer first: nothing may reach the ledger')}
${assert(`EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_url = ${q(url(P.t))})`, 'writer first: the writer reference must be saved')}
${claims(claimO([P.o, P.t]), [], 'writer first: after the commit the pair must be protected')}
${assert(`${led([P.o, P.t])} = 0`, 'writer first: still nothing in the ledger after the commit')}`
const writerRollbackChecks = (P) => `${s2Outcome('', 'writer first rollback: the claim must not take the original while a writer holds the thumbnail')}
${assert(`NOT EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_url = ${q(url(P.t))})`, 'writer first rollback: a rolled-back reference must not exist')}
${claims(claimO([P.o, P.t]), [P.o, P.t], 'writer first rollback: the next claim must take the pair')}`
const claimFirst = (P, writeSql, who) => ({
  s1: `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${claimStr(claimO([P.o, P.t]))}; ${waitForS2} COMMIT;`,
  s2: `${raceGate} ${who}
    DO $x$ BEGIN ${writeSql} PERFORM set_config('arm.err', 'NO ERROR', false);
    EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLSTATE, false); END $x$;
    RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
})
const claimFirstChecks = (P, s2) => `${s1Outcome([P.o, P.t].join(','), 'claim first: the claim must have taken the pair')}
${assert(`${led([P.o, P.t])} = 2`, 'claim first: both names must be recorded')}
${s2Outcome(s2, `claim first: the writer outcome must be ${s2}`)}`

// ---- 2. stale claims: objects that are gone first -----------------------------------------------------------------------------------
const staleLed = (rows) => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, claimed_at, removed_at) VALUES
  ${rows.map(([b, n, p, st, ago]) => `(${q(b)}, ${q(n)}, ${q(p)}, ${q(st)}, '${RUN}', now() - interval '${ago}', ${st === 'removed' ? "now() - interval '1 minute'" : 'NULL'})`).join(',\n  ')};`
const staleOf = (purpose, args = `${q('photos')}, '10 minutes', 100`) => `(SELECT array_agg(t.name ORDER BY t.ord) FROM public.storage_retire_stale_claims(${q(purpose)}, ${args}) WITH ORDINALITY AS t(bucket_id, name, ord))`
const staleSetup = (purpose, tag) => `${insObjs(obj(`stale/${tag}-l1.jpg`), obj(`stale/${tag}-l2.jpg`), obj(`stale/${tag}-l3.jpg`))}
${staleLed([['photos', `stale/${tag}-l1.jpg`, purpose, 'claimed', '5 hours'], ['photos', `stale/${tag}-l2.jpg`, purpose, 'claimed', '4 hours'], ['photos', `stale/${tag}-l3.jpg`, purpose, 'claimed', '3 hours'],
                  ['photos', `stale/${tag}-gone.jpg`, purpose, 'claimed', '2 hours']])}`
const staleChecks = (purpose, tag) => `${assert(`${staleOf(purpose, `'photos', '10 minutes', 2`)} = ${arr([`stale/${tag}-gone.jpg`, `stale/${tag}-l1.jpg`])}`, `stale absent first: with the limit 2 the gone object must come first, then the oldest live one (${purpose})`)}
${assert(`${staleOf(purpose, `'photos', '10 minutes', 1`)} = ${arr([`stale/${tag}-gone.jpg`])}`, `stale absent first: with the limit 1 exactly the gone object must come back (${purpose})`)}`
const staleAbsentSetup = `${staleSetup('retention', 'ret')}\n${staleSetup('orphan', 'orph')}`
const staleAbsentChecks = `${staleChecks('retention', 'ret')}\n${staleChecks('orphan', 'orph')}`

const SF = (n) => `stale/f-${n}.jpg`
const staleFilterSetup = `${insObjs(obj(SF('l1')), obj(SF('la')), obj(SF('rem')), obj(SF('lz'), AGED, 'movement-documents'))}
${staleLed([
  ['photos', SF('a0'), 'retention', 'claimed', '6 hours'], ['movement-documents', SF('az'), 'retention', 'claimed', '3 hours'], ['photos', SF('aa'), 'retention', 'claimed', '3 hours'],
  ['photos', SF('l1'), 'retention', 'claimed', '5 hours'], ['movement-documents', SF('lz'), 'retention', 'claimed', '4 hours'], ['photos', SF('la'), 'retention', 'claimed', '4 hours'],
  ['photos', SF('orph'), 'orphan', 'claimed', '7 hours'], ['photos', SF('rem'), 'retention', 'removed', '8 hours'], ['photos', SF('young'), 'retention', 'claimed', '5 minutes'],
])}`
const sk = (b, n) => `${b}:${SF(n)}`
const asKeys = `(SELECT array_agg(t.bucket_id || ':' || t.name ORDER BY t.ord) FROM public.storage_retire_stale_claims(%ARGS%) WITH ORDINALITY AS t(bucket_id, name, ord))`
const keysOf = (args) => asKeys.replace('%ARGS%', args)
const staleFilterChecks = `${assert(`${keysOf(`'retention', NULL, '10 minutes', 100`)} = ${arr([sk('photos', 'a0'), sk('movement-documents', 'az'), sk('photos', 'aa'), sk('photos', 'l1'), sk('movement-documents', 'lz'), sk('photos', 'la')])}`, 'stale filters: order inside each group must be claimed_at, bucket_id, name (gone objects first); the removed row, the orphan row and the 5-minute-old claim are not returned')}
${assert(`${keysOf(`'retention', 'photos', '10 minutes', 100`)} = ${arr([sk('photos', 'a0'), sk('photos', 'aa'), sk('photos', 'l1'), sk('photos', 'la')])}`, 'stale filters: the bucket filter must leave out the movement-documents claims')}
${assert(`${keysOf(`'orphan', NULL, '10 minutes', 100`)} = ${arr([sk('photos', 'orph')])}`, 'stale filters: the purpose filter must return only orphan claims for orphan')}
${assert(`${keysOf(`'retention', 'photos', '1 minute', 100`)} = ${arr([sk('photos', 'a0'), sk('photos', 'aa'), sk('photos', 'young'), sk('photos', 'l1'), sk('photos', 'la')])}`, 'stale filters: p_min_age 1 minute must also return the 5-minute-old claim (gone object, the newest of its group sorts last)')}
${assert(`cardinality(${staleOf('retention', `'photos', '10 minutes', 0`)}) = 1 AND cardinality(${staleOf('retention', `'photos', '10 minutes', -5`)}) = 1`, 'stale filters: the limit floors at 1')}
${assert(`cardinality(${staleOf('retention', `'photos', '10 minutes', NULL`)}) = 4`, 'stale filters: a NULL limit falls back to 500')}`

// ---- 3. attributes -----------------------------------------------------------------------------------------------------------------------
const FN = {
  claim: 'public.storage_retire_claim(text,text[],text,uuid)',
  elig: 'public.selfie_retention_eligible(text[],timestamptz)',
  refs: 'public.storage_refs_among(text,text[])',
  stale: 'public.storage_retire_stale_claims(text,text,interval,integer)',
}
const attrChecks = `
${assert(`(SELECT provolatile = 'v' AND prosecdef AND proconfig = ARRAY['search_path=public, pg_temp', 'statement_timeout=5s'] FROM pg_proc WHERE oid = '${FN.claim}'::regprocedure)`, 'claim attributes: storage_retire_claim must be VOLATILE SECURITY DEFINER with proconfig search_path and statement_timeout=5s')}
${['elig', 'refs', 'stale'].map((k) => assert(`(SELECT provolatile = 's' AND prosecdef AND proconfig = ARRAY['search_path=public, pg_temp'] FROM pg_proc WHERE oid = '${FN[k]}'::regprocedure)`, `claim attributes: ${k} must be STABLE SECURITY DEFINER with exactly search_path`)).join('\n')}
${Object.values(FN).map((f) => assert(`has_function_privilege('service_role', '${f}', 'EXECUTE') AND NOT has_function_privilege('anon', '${f}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${f}', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = '${f}'::regprocedure AND x.grantee = 0)`, `claim attributes: ${f} must be EXECUTE-able by service_role only`)).join('\n')}
${['storage_retire_claim', 'selfie_retention_eligible', 'storage_refs_among', 'storage_retire_stale_claims'].map((n) => assert(`(SELECT count(*) FROM pg_proc WHERE proname = '${n}' AND pronamespace = 'public'::regnamespace) = 1`, `claim attributes: ${n} must have one overload`)).join('\n')}
${asAuth(11)}
${refuses(`PERFORM ${claimO([BT.o])};`, '42501', 'authenticated claim')}
${asPostgres}
`

// ---- 4. the pre-filter differential ------------------------------------------------------------------------------------------------
const D = 'guard-soundoffs/d/'
const TWIN = `${D}twin.jpg`
const DECOY = BASE + 'other/decoy.jpg'
const RECENT_ROW = "now() - interval '1 day'"
const OLD_ROW = "now() - interval '1400 days'"
const FORMS = {
  raw: { name: (i) => `${D}raw-${i}.jpg`, ref: (n) => BASE + n },
  space: { name: (i) => `${D}sp ace-${i}.jpg`, ref: (n) => BASE + encodeURI(n) },
  slash: { name: (i) => `${D}sl/ash-${i}.jpg`, ref: (n) => BASE + n.replace('/ash', '%2Fash') },       // an encoded slash: the decoded name gains a '/'
  pct: { name: (i) => `${D}p%41-${i}.jpg`, ref: (n) => BASE + n.replace('%', '%25') },                  // a literal percent sign in the name
  bare: { name: (i) => `${D}bare-${i}.jpg`, ref: (n) => n },
  nonpublic: { name: (i) => `${D}np-${i}.jpg`, ref: (n) => `http://127.0.0.1:54321/storage/v1/object/photos/${n}` },
  trail: { name: (i) => `${D}tr-${i}/`, ref: (n) => BASE + n },                                         // a name ending in '/'
}
const cases = []
const addCase = (c) => cases.push({ id: cases.length + 1, objects: [c.name], ...c })
const empRow = (ref) => `INSERT INTO public.employees (photo_url) VALUES (${q(ref)});`
const darRow = (ref) => `INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([ref, DECOY])});`
for (const [f, F] of Object.entries(FORMS)) {
  for (const [kind, ins] of [['s', empRow], ['a', darRow]]) {
    const name = F.name(`f${kind}`)
    addCase({ name, rows: ins(F.ref(name)), elig: 'absent', refs: 'present', label: `foreign ${f} ${kind === 's' ? 'scalar' : 'array'}` })
  }
}
// near-misses: the reference does NOT name the object (same result before and after, and the object stays unprotected)
{
  const n1 = `${D}query-s.jpg`; addCase({ name: n1, rows: empRow(BASE + n1 + '?t=1'), elig: 'present', refs: 'absent', label: 'query string' })
  const n2 = `${D}mdnear.jpg`; addCase({ name: n2, rows: empRow(`movement-documents/${n2}`), elig: 'present', refs: 'absent', label: 'movement-documents prefix, other bucket' })
  const n3 = `${D}near.jpg`; addCase({ name: n3, rows: empRow(BASE + 'guard-soundoffs/zz/near.jpg'), elig: 'present', refs: 'absent', label: 'same last segment, other folder' })
  const n4 = `${D}ob.jpg`; addCase({ name: n4, rows: empRow(`http://127.0.0.1:54321/storage/v1/object/public/videos/${n4}`), elig: 'present', refs: 'absent', label: 'same name, other bucket' })
  const n5 = `${D}b.jpg`; addCase({ name: n5, rows: empRow(BASE + `${D}ab.jpg`), elig: 'present', refs: 'absent', label: 'a name that is a suffix of another last segment' })
}
// the three age sources: a RECENT row protects the object, an OLD row leaves it eligible with that row's age
const AGE_SRC = [['g', 'guard_soundoffs'], ['s', 'sa_soundoffs'], ['d', 'deployment_soundoffs']]
for (const [t, tbl] of AGE_SRC) {
  for (const f of ['raw', 'space', 'slash', 'bare', 'nonpublic']) {
    const F = FORMS[f]; const name = F.name(`a${t}`)
    const refIns = tbl === 'deployment_soundoffs'
      ? `INSERT INTO public.deployment_soundoffs (photo_url, sounded_off_at, created_at) VALUES (${q(F.ref(name))}, ${RECENT_ROW}, ${RECENT_ROW});`
      : `INSERT INTO public.${tbl} (photo_url, submitted_at) VALUES (${q(F.ref(name))}, ${RECENT_ROW});`
    addCase({ name, rows: refIns, elig: 'absent', refs: 'present', label: `recent ${tbl} ${f}` })
  }
  const name = FORMS.space.name(`o${t}`); const ref = FORMS.space.ref(name)
  const oldIns = tbl === 'deployment_soundoffs'
    ? `INSERT INTO public.deployment_soundoffs (photo_url, sounded_off_at, created_at) VALUES (${q(ref)}, ${OLD_ROW}, ${OLD_ROW});`
    : `INSERT INTO public.${tbl} (photo_url, submitted_at) VALUES (${q(ref)}, ${OLD_ROW});`
  const ageSql = tbl === 'deployment_soundoffs' ? `(SELECT GREATEST(sounded_off_at, created_at) FROM public.deployment_soundoffs WHERE photo_url = ${q(ref)})` : `(SELECT submitted_at FROM public.${tbl} WHERE photo_url = ${q(ref)})`
  addCase({ name, rows: oldIns, elig: 'present', refs: 'present', ageSql, label: `old ${tbl} space` })
}
// pair-crossing: the original asked about alone while the only reference names its thumbnail, and the reverse
{
  const a = `${D}pc1f.jpg`; addCase({ name: a, rows: darRow(BASE + tn(a)), elig: 'absent', refs: 'present', label: 'original alone, foreign row names the thumbnail' })
  const b = `${D}pc1a.jpg`; addCase({ name: b, rows: `INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(BASE + tn(b))}, ${RECENT_ROW});`, elig: 'absent', refs: 'present', label: 'original alone, recent sound-off names the thumbnail' })
  const c = tn(`${D}pc2f.jpg`); addCase({ name: c, objects: [c], rows: empRow(BASE + `${D}pc2f.jpg`), elig: 'absent', refs: 'present', label: 'thumbnail alone, foreign row names the original' })
  const d = tn(`${D}pc2a.jpg`); addCase({ name: d, objects: [d], rows: `INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (${q(BASE + `${D}pc2a.jpg`)}, ${RECENT_ROW});`, elig: 'absent', refs: 'present', label: 'thumbnail alone, recent sound-off names the original' })
}
cases.forEach((c, i) => { if (c.id !== i + 1) throw new Error('case ids') })
const MDN = ['md/doc-a.pdf', 'md/doc-b.pdf', 'md/doc-c.pdf']
const allObjects = [...new Set([...cases.flatMap((c) => c.objects), TWIN])]
const diffSetup = `
${insObjs(...allObjects.map((n) => obj(n, Y4)))}
${cases.map((c) => c.rows).join('\n')}
INSERT INTO public.guard_movement_reports (ml_birth_cert_url) VALUES (${q(`movement-documents/${MDN[0]}`)});
INSERT INTO public.guard_movement_reports (photo_urls) VALUES (${arr([`movement-documents/${MDN[1]}`, BASE + 'other/decoy.jpg'])});
CREATE TABLE public.zz_batches (id int, bucket text, names text[]);
INSERT INTO public.zz_batches VALUES
  ${cases.map((c) => `(${c.id}, 'photos', ${arr([c.name, TWIN])})`).join(',\n  ')},
  (1000, 'photos', ${arr([...cases.map((c) => c.name), TWIN])}),
  (1001, 'photos', ${arr([...cases.map((c) => c.name)].reverse())}),
  (2000, 'movement-documents', ${arr(MDN)});
CREATE TABLE public.zz_expect (fn text, batch int, name text, present boolean);
INSERT INTO public.zz_expect VALUES
  ${[
    ...cases.flatMap((c) => [`('refs', ${c.id}, ${q(c.name)}, ${c.refs === 'present'})`, `('refs', ${c.id}, ${q(TWIN)}, false)`, `('elig', ${c.id}, ${q(c.name)}, ${c.elig === 'present'})`, `('elig', ${c.id}, ${q(TWIN)}, true)`]),
    `('refs', 2000, ${q(MDN[0])}, true)`, `('refs', 2000, ${q(MDN[1])}, true)`, `('refs', 2000, ${q(MDN[2])}, false)`,
  ].join(',\n  ')};
`
const capture = (tbl) => `
CREATE TABLE public.${tbl} (fn text, batch int, name text, age timestamptz);
INSERT INTO public.${tbl} SELECT 'refs', b.id, x, NULL::timestamptz FROM public.zz_batches b CROSS JOIN LATERAL public.storage_refs_among(b.bucket, b.names) AS x;
INSERT INTO public.${tbl} SELECT 'elig', b.id, e.name, e.newest_age FROM public.zz_batches b CROSS JOIN LATERAL public.selfie_retention_eligible(b.names, public.selfie_retention_cutoff(now(), 3)) e WHERE b.bucket = 'photos';
`
// the predecessor capture sits INSIDE the payload, between the predecessor chain and the migration (statement order is fixture, setup, payload)
const withCapture = (mig) => `${PRED}\n${capture('zz_diff_old')}\n${mig}`
const expectsMet = (tbl, msg) => assert(`NOT EXISTS (SELECT 1 FROM public.zz_expect e WHERE EXISTS (SELECT 1 FROM public.${tbl} d WHERE d.fn = e.fn AND d.batch = e.batch AND d.name = e.name) IS DISTINCT FROM e.present)`, msg)
const agesMet = (tbl, msg) => cases.filter((c) => c.ageSql).map((c) => assert(`(SELECT d.age FROM public.${tbl} d WHERE d.fn = 'elig' AND d.batch = ${c.id} AND d.name = ${q(c.name)}) = ${c.ageSql}`, msg)).join('\n')
const diffChecks = `
${capture('zz_diff_new')}
${assert(`(SELECT count(*) FROM public.zz_diff_old WHERE fn = 'refs') > 40 AND (SELECT count(*) FROM public.zz_diff_old WHERE fn = 'elig') > 40`, 'differential: the predecessor capture is empty (the arm would compare nothing)')}
${expectsMet('zz_diff_old', 'differential: the predecessor capture is not what the fixture expects (a protected object returned, an unprotected one missing, or the twin lost)')}
${agesMet('zz_diff_old', 'differential: the predecessor age of an old-row object is not that row')}
${assert(`NOT EXISTS (SELECT fn, batch, name, age FROM public.zz_diff_old EXCEPT SELECT fn, batch, name, age FROM public.zz_diff_new) AND NOT EXISTS (SELECT fn, batch, name, age FROM public.zz_diff_new EXCEPT SELECT fn, batch, name, age FROM public.zz_diff_old)`, 'differential: the new bodies and the predecessor differ')}
${expectsMet('zz_diff_new', 'differential: the new bodies do not match the fixture expectations')}
${agesMet('zz_diff_new', 'differential: the new age of an old-row object is not that row')}
`

// ---- 5. #2193 items on the new bodies ---------------------------------------------------------------------------------------------
const cap101 = Array.from({ length: 101 }, (_, i) => `cap/n${i}.jpg`)
const capChecks = `${asService}
${refuses(`PERFORM ${claimO(cap101)};`, '54000', 'item 16 cap')}
DO $x$ BEGIN PERFORM ${claimO(cap101.slice(0, 100))}; END $x$;
${asPostgres}`
const argChecks = `${asService}
${refuses(`PERFORM public.storage_retire_claim('photos', ${arr(['x'])}, 'bogus', '${RUN}');`, '0A000', 'item 17 purpose bogus')}
${refuses(`PERFORM public.storage_retire_claim('photos', ${arr(['x'])}, NULL, '${RUN}');`, '0A000', 'item 17 purpose NULL')}
${refuses(`PERFORM public.storage_retire_claim(NULL, ${arr(['x'])}, 'orphan', '${RUN}');`, '22023', 'item 17 NULL bucket')}
${refuses(`PERFORM public.storage_retire_claim('photos', ${arr(['x'])}, 'orphan', NULL);`, '22023', 'item 17 NULL run id')}
${refuses(`PERFORM public.storage_retire_claim('movement-documents', ${arr(['x'])}, 'retention', '${RUN}');`, '22023', 'item 63 retention bucket')}
${asPostgres}`
const I18 = { ok: 'hard/i18-ok.jpg', nosize: 'hard/i18-nosize.jpg', absent: 'hard/i18-absent.jpg', other: 'hard/i18-other.jpg' }
const i18Setup = insObjs(obj(I18.ok), obj(I18.nosize, AGED, 'photos', '{}'), obj(I18.other, AGED, 'movement-documents'))
const i18Checks = claims(claimO(Object.values(I18)), [I18.ok], 'item 18: only the object with a size, in the bucket asked, may be claimed')
const I19 = { c: 'hard/i19-claimed.jpg', a: 'hard/i19-notrecreated.jpg', b: 'hard/i19-recreated.jpg' }
const i19Setup = `${insObjs(obj(I19.c), obj(I19.a), obj(I19.b, "now() - interval '10 days'"))}
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, claimed_at, removed_at) VALUES
  ('photos', ${q(I19.a)}, 'orphan', 'removed', '${RUN}', now() - interval '21 days', now() - interval '20 days'),
  ('photos', ${q(I19.b)}, 'orphan', 'removed', '${RUN}', now() - interval '21 days', now() - interval '20 days');`
const i19Checks = `${claims(claimO([I19.c], RUN), [I19.c], 'item 19: the first claim must succeed')}
${claims(claimO([I19.c], RUN2), [], 'item 19: a name that is already claimed must not be claimed twice')}
${assert(`(SELECT run_id FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ${q(I19.c)}) = '${RUN}' AND ${stateOf(I19.c)} = 'claimed'`, 'item 19: the run id stays with the first claim')}
${claims(claimO([I19.a, I19.b], RUN2), [I19.b], 'item 19: only the object re-created after removed_at may be claimed again')}
${assert(`(SELECT run_id FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ${q(I19.b)}) = '${RUN2}' AND ${stateOf(I19.b)} = 'claimed' AND ${stateOf(I19.a)} = 'removed'`, 'item 19: the re-created object takes the new run id; the other stays removed')}`
const I20 = { po: 'hard/i20-pair.jpg', pt: tn('hard/i20-pair.jpg'), ta: tn('hard/i20-absent.jpg'), ob: 'hard/i20-present.jpg', tb: tn('hard/i20-present.jpg') }
const i20Setup = insObjs(obj(I20.po), obj(I20.pt), obj(I20.ta), obj(I20.ob), obj(I20.tb))
const i20Checks = `${claims(claimO([I20.po, I20.pt, I20.ta]), [I20.po, I20.pt, I20.ta], 'item 20: a thumbnail is claimed with its original in the call, and alone when its original is absent')}
${claims(claimO([I20.tb]), [], 'item 20: a thumbnail whose original is in storage but not in the call must not be claimed')}`
const I57 = { out: 'hard/i57-outside.jpg', in: 'guard-soundoffs/h/i57-inside.jpg' }
const i57Setup = `${insObjs(obj(I57.out, Y4), obj(I57.in, Y4))}\n${gRow(I57.in)}`
const i57Checks = `${claims(claimR([I57.out, I57.in]), [I57.in], 'item 57: an object outside the retention folders must not be claimed by retention')}
${assert(`NOT EXISTS (SELECT 1 FROM public.selfie_retention_eligible(${arr([I57.out])}, public.selfie_retention_cutoff(now(), 3)))`, 'item 57: selfie_retention_eligible must not return an object outside the retention folders')}`
const I59 = { g: 'guard-soundoffs/h/i59-g.jpg', s: 'sa-soundoffs/h/i59-s.jpg', d: 'deployment-soundoffs/h/i59-d.jpg', ok: 'guard-soundoffs/h/i59-ok.jpg' }
const i59Setup = `${insObjs(...Object.values(I59).map((n) => obj(n, Y4)))}
${gRow(I59.g, YOUNG)}
${sRow(I59.s, YOUNG)}
${dRow(I59.d, YOUNG)}
${gRow(I59.ok)}`
const i59Checks = claims(claimR(Object.values(I59)), [I59.ok], 'item 59: a recent row of ANY of the three sound-off tables must protect its object (age path)')
const I62 = { o: 'guard-soundoffs/h/i62.jpg', t: tn('guard-soundoffs/h/i62.jpg') }
const i62Setup = `${insObjs(obj(I62.o, Y4), obj(I62.t, Y4))}\n${gRow(I62.o)}`
const i62Checks = `
CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[]) RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ BEGIN RAISE EXCEPTION 'refs_among must not run for retention'; END $f$;
${claims(claimR([I62.o, I62.t]), [I62.o, I62.t], 'item 62: the retention claim must claim the pair without evaluating the orphan reference rule')}`

// ---- foreign bodies for the guard ------------------------------------------------------------------------------------------------
const foreign = {
  storage_retire_claim: `CREATE OR REPLACE FUNCTION public.storage_retire_claim(p_bucket text, p_names text[], p_purpose text, p_run_id uuid) RETURNS text[] LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT ARRAY[]::text[] $f$;`,
  selfie_retention_eligible: `CREATE OR REPLACE FUNCTION public.selfie_retention_eligible(p_names text[], p_cutoff timestamptz) RETURNS TABLE(name text, newest_age timestamptz) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT NULL::text, NULL::timestamptz WHERE false $f$;`,
  storage_refs_among: `CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[]) RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT n FROM unnest(p_names) n WHERE false $f$;`,
  storage_retire_stale_claims: `CREATE OR REPLACE FUNCTION public.storage_retire_stale_claims(p_purpose text, p_bucket text DEFAULT NULL, p_min_age interval DEFAULT '10 minutes', p_limit integer DEFAULT 500) RETURNS TABLE(bucket_id text, name text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ SELECT NULL::text, NULL::text WHERE false $f$;`,
}

// The pre-filter's proof rests on storage_ref_candidates, which the migration only READS (a fifth guard row and a postcondition check): a body that maps a reference to
// a name some other way (here: lower-cased, with the default bucket) must make the migration raise before it touches anything.
const foreignCandidates = `CREATE OR REPLACE FUNCTION public.storage_ref_candidates(p_ref text, p_default_bucket text) RETURNS TABLE(bucket_id text, name text) LANGUAGE sql IMMUTABLE STRICT SET search_path TO 'pg_catalog', 'pg_temp'
AS $f$ SELECT p_default_bucket, lower(p_ref) $f$;`

// ---- text mutations for the controls -----------------------------------------------------------------------------------------------
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return parts.join(to)
}
const M0 = noPost(MIG)
const mut = (from, to, label) => mutate(M0, from, to, label)
const PARTNER_SLOT = `CASE WHEN n LIKE '%.thumb.jpg' THEN left(n, -10) ELSE n || '.thumb.jpg' END`
const mPartnerNotRequired = mut(`
                     AND public.storage_ref_lock_slot(p_bucket, ${PARTNER_SLOT}) = ANY (v_got));`, `);`, 'partner-not-required')
const mSlotsNotLocked = mut(`
          UNION
          SELECT public.storage_ref_lock_slot(p_bucket, ${PARTNER_SLOT}) FROM unnest(v_names) AS n) q;`, `) q;`, 'slots-not-locked')
const mPairRetentionOnly = mut(`       AND (NOT EXISTS (SELECT 1 FROM storage.objects ot WHERE`, `       AND (p_purpose <> 'retention' OR NOT EXISTS (SELECT 1 FROM storage.objects ot WHERE`, 'pair-retention-only')
const mSizeTest = mut(`AND ot.name = b.name || '.thumb.jpg')`, `AND ot.name = b.name || '.thumb.jpg' AND ot.metadata->>'size' IS NOT NULL)`, 'size-test')
const EXISTS_KEY = `(EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = r.bucket_id AND o.name = r.name)), r.claimed_at`
const mStaleNoKey = mut(EXISTS_KEY, `r.claimed_at`, 'stale-no-key')
const mStaleInverted = mut(EXISTS_KEY, `(NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = r.bucket_id AND o.name = r.name)), r.claimed_at`, 'stale-inverted')
const mStaleNoBucket = mut(`r.claimed_at, r.bucket_id, r.name`, `r.claimed_at, r.name`, 'stale-no-bucket')
// the three pre-filter sites (their texts differ by $3 / $2 / v_segs)
const SITE = {
  A: { seg: `split_part(s.ref, ''/'', -1) IN (SELECT unnest($3))`, wrong: `split_part(s.ref, ''/'', 1) IN (SELECT unnest($3))`, pct: `(position(''%%'' IN s.ref) > 0 OR split_part(s.ref, ''/'', -1) IN (SELECT unnest($3)))` },
  B: { seg: `split_part(s.ref, ''/'', -1) IN (SELECT unnest($2))`, wrong: `split_part(s.ref, ''/'', 1) IN (SELECT unnest($2))`, pct: `(position(''%%'' IN s.ref) > 0 OR split_part(s.ref, ''/'', -1) IN (SELECT unnest($2)))` },
  C: { seg: `split_part(u.photo_url, '/', -1) IN (SELECT unnest(v_segs))`, wrong: `split_part(u.photo_url, '/', 1) IN (SELECT unnest(v_segs))`, pct: `position('%' IN u.photo_url) > 0 OR split_part(u.photo_url, '/', -1) IN (SELECT unnest(v_segs))` },
}
const siteMut = {}
for (const [k, s] of Object.entries(SITE)) {
  siteMut[`${k}-wrong`] = mut(s.seg, s.wrong, `site-${k}-wrong`)
  siteMut[`${k}-nopct`] = mut(s.pct, s.pct.startsWith('(') ? `(${s.seg})` : s.seg, `site-${k}-nopct`)
}
const mSegsRefs = mut(`INTO v_segs FROM unnest(v_all) AS n;`, `INTO v_segs FROM unnest(p_names) AS n;`, 'segs-refs')
const mSegsElig = mut(`INTO v_segs FROM unnest(v_match) AS m;`, `INTO v_segs FROM unnest(v_names) AS m;`, 'segs-elig')
const mSwap = mut(`INTO v_part USING v_match, v_segs;`, `INTO v_part USING v_segs, v_match;`, 'swap-using')
const mCap = mut(`IF cardinality(v_names) > 100 THEN`, `IF cardinality(v_names) > 1000 THEN`, 'cap')
const mPurpose = mut(`IF p_purpose IS DISTINCT FROM 'orphan' AND p_purpose IS DISTINCT FROM 'retention' THEN`, `IF false THEN`, 'purpose')
const mNulls = mut(`IF p_bucket IS NULL OR p_run_id IS NULL THEN`, `IF false THEN`, 'nulls')
const mRetBucket = mut(`IF p_purpose = 'retention' AND p_bucket <> 'photos' THEN`, `IF false THEN`, 'ret-bucket')
const mNoSize = mut(`o.name = c.name AND o.metadata->>'size' IS NOT NULL`, `o.name = c.name`, 'no-size')
const mNoBucketJoin = mut(`JOIN storage.objects o ON o.bucket_id = p_bucket AND o.name = c.name`, `JOIN storage.objects o ON o.name = c.name`, 'no-bucket-join')
const REPLAIM = `       AND (sr.name IS NULL OR (sr.state IN ('removed', 'marked') AND o.created_at > sr.removed_at))`
const mReclaimBoth = mutate(mut(REPLAIM, `       AND true`, 'reclaim-1'), `      WHERE sr.state IN ('removed', 'marked')\n    RETURNING sr.name`, `    RETURNING sr.name`, 'reclaim-2')
const mReclaimNoTime = mut(REPLAIM, `       AND (sr.name IS NULL OR sr.state IN ('removed', 'marked'))`, 'reclaim-no-time')
const mReclaimNever = mut(REPLAIM, `       AND sr.name IS NULL`, 'reclaim-never')
const THUMB_RULE = `       AND (left(b.name, -10) IN (SELECT o.name FROM originals o)
            OR NOT EXISTS (SELECT 1 FROM storage.objects ob WHERE ob.bucket_id = p_bucket AND ob.name = left(b.name, -10)))`
const mThumbInCall = mut(`       AND (left(b.name, -10) IN (SELECT o.name FROM originals o)\n            OR NOT EXISTS`, `       AND (false\n            OR NOT EXISTS`, 'thumb-in-call')
const mThumbAbsent = mut(`            OR NOT EXISTS (SELECT 1 FROM storage.objects ob WHERE ob.bucket_id = p_bucket AND ob.name = left(b.name, -10)))`, `            OR false)`, 'thumb-absent')
const mThumbAny = mut(THUMB_RULE, `       AND true`, 'thumb-any')
const mFolderGate = mut(`WHERE n IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(public.retention_folders()) AS f WHERE left(n, length(f)) = f);`, `WHERE n IS NOT NULL;`, 'folder-gate')
const mAgeG = mut(`FROM public.guard_soundoffs g WHERE g.photo_url IS NOT NULL`, `FROM public.guard_soundoffs g WHERE false`, 'age-g')
const mAgeS = mut(`FROM public.sa_soundoffs a WHERE a.photo_url IS NOT NULL`, `FROM public.sa_soundoffs a WHERE false`, 'age-s')
const mAgeD = mut(`FROM public.deployment_soundoffs d WHERE d.photo_url IS NOT NULL`, `FROM public.deployment_soundoffs d WHERE false`, 'age-d')
const CAND_GUARD = `<> '77a06ad4f08bcb045e64285401a56540' THEN\n    RAISE EXCEPTION 'guard_storage_claim_hardening: storage_ref_candidates is not the body`
const guardOff = (src) => mutate(src, CAND_GUARD, CAND_GUARD.replace("<> '77a06ad4f08bcb045e64285401a56540'", 'IS NULL'), 'cand-guard-off')
const mCandGuardOff = guardOff(M0)       // no postcondition (M0): only the guard row is under test
const mCandGuardOffPost = guardOff(MIG)  // postcondition kept: it must catch the foreign body on its own
const mRefsInRetention = mut(`  IF p_purpose = 'retention' THEN\n    SELECT coalesce(array_agg(e.name), ARRAY[]::text[]) INTO v_ok`, `  IF p_purpose = 'retention' THEN\n    PERFORM public.storage_refs_among(p_bucket, v_cand);\n    SELECT coalesce(array_agg(e.name), ARRAY[]::text[]) INTO v_ok`, 'refs-in-retention')

// ---- 6. restore runbook ------------------------------------------------------------------------------------------------------------
// SNAP is taken after the predecessor chain and BEFORE this migration: the definition (pg_get_functiondef: body, language, volatility, SECURITY DEFINER, proconfig),
// the owner, the ACL and md5(prosrc) of the four functions. The restore must put exactly that back.
const RESTORE = fs.readFileSync('docs/runbooks/2026-12-15-storage-claim-hardening-restore.sql', 'utf8')
const PREDMD5 = { storage_retire_claim: '9e810bfe6105edf4f4d9bb8793b8a757', selfie_retention_eligible: '73b798ae54ee56994cafb62a48a8916d', storage_refs_among: 'd797f9e932db8b872282339cde7b49c3', storage_retire_stale_claims: '10d175b18e6021d13e166250a7e55953' }
const NEWMD5 = { storage_retire_claim: 'f33d63d49c45d2f6cbaf79a26623ace4', selfie_retention_eligible: '4f816b4c1a649690dcf460c8b5905502', storage_refs_among: 'f42ef9cc49ae6b42336d7867d17e25db', storage_retire_stale_claims: '5c739f8f89882bfb89f09d94afa3cd43' }
const SIG = { storage_retire_claim: FN.claim, selfie_retention_eligible: FN.elig, storage_refs_among: FN.refs, storage_retire_stale_claims: FN.stale }
const candUnchangedChecks = `
${Object.keys(PREDMD5).map((fn) => assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = '${SIG[fn]}'::regprocedure) = '${PREDMD5[fn]}'`, `guard: ${fn} was rewritten although storage_ref_candidates is a foreign body`)).join('\n')}`
const SNAP = `
CREATE TABLE public.zz_restore_snap AS
  SELECT p.proname::text AS fn, pg_get_functiondef(p.oid) AS def, md5(p.prosrc) AS md5, p.proconfig AS cfg, p.proacl::text AS acl, p.proowner::regrole::text AS owner
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (${Object.keys(SIG).map(q).join(', ')});
`
const sameAsSnap = (fn) => `(SELECT count(*) FROM public.zz_restore_snap s, pg_proc p
  WHERE s.fn = '${fn}' AND p.oid = '${SIG[fn]}'::regprocedure AND s.def = pg_get_functiondef(p.oid) AND s.md5 = md5(p.prosrc) AND s.cfg = p.proconfig AND s.acl = p.proacl::text AND s.owner = p.proowner::regrole::text) = 1`
const restoredChecks = `
${assert('(SELECT count(*) FROM public.zz_restore_snap) = 4', 'restore: the snapshot of the previous bodies is missing')}
${Object.keys(SIG).map((fn) => `
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = '${SIG[fn]}'::regprocedure) = '${PREDMD5[fn]}'`, `restore: ${fn} is not the body the guard of this migration names as its predecessor (md5)`)}
${assert(sameAsSnap(fn), `restore: ${fn} is not identical to what the previous migrations left (definition, md5, proconfig, ACL, owner)`)}
${assert(`has_function_privilege('service_role', '${SIG[fn]}', 'EXECUTE') AND NOT has_function_privilege('anon', '${SIG[fn]}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${SIG[fn]}', 'EXECUTE')`, `restore: ${fn} must stay service_role only`)}`).join('')}
`
const newStateChecks = `
${assert(Object.keys(SIG).map((fn) => `(SELECT md5(prosrc) FROM pg_proc WHERE oid = '${SIG[fn]}'::regprocedure) = '${NEWMD5[fn]}'`).join(' AND '), 'round trip: the migration did not put its own bodies back after the restore')}
${assert(Object.keys(SIG).map((fn) => `NOT ${sameAsSnap(fn)}`).join(' AND '), 'the snapshot must differ from the bodies of this migration (otherwise the restore proof compares nothing)')}
`
const noVerify = (t) => t.slice(0, t.indexOf('DO $verify_storage_claim_hardening_restore$'))   // controls change the restore's text, so its own postcondition must not fire first
const brokenStale = noVerify(mutate(RESTORE, 'ORDER BY r.claimed_at, r.bucket_id, r.name', 'ORDER BY (EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = r.bucket_id AND o.name = r.name)), r.claimed_at, r.bucket_id, r.name', 'restore-stale'))
const claimKeepsTimeout = noVerify(mutate(RESTORE, ` VOLATILE SECURITY DEFINER\n SET search_path TO 'public', 'pg_temp'\nAS $function$`, ` VOLATILE SECURITY DEFINER\n SET search_path TO 'public', 'pg_temp'\n SET statement_timeout TO '5s'\nAS $function$`, 'restore-timeout'))

// A plain `psql -f <runbook>` as the header promises (default settings: autocommit, ON_ERROR_STOP off, no --single-transaction). The arm session itself runs with
// ON_ERROR_STOP=1, which would hide a missing BEGIN / COMMIT, so the runbook is written to a file in the container and run by a CHILD psql (stdout / stderr into a file, read
// back into zz_child_out). FOREIGN_WORLD is the world it runs over: the migration is applied, then storage_refs_among is replaced by a foreign body (the guard must refuse),
// then the four functions are snapshotted (zz_restore_snap) so "nothing replaced" is a comparison with that snapshot.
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
const FOREIGN_WORLD = `${PRED}\n${MIG}\n${foreign.storage_refs_among}${SNAP}`
const nothingReplacedChecks = `
${assert('(SELECT count(*) FROM public.zz_restore_snap) = 4', 'plain psql: the snapshot of the foreign state is missing')}
${assert(`(SELECT t FROM public.zz_child_out) LIKE '%something else changed it%'`, 'plain psql: the child psql did not report the guard refusing the foreign body (did it run at all?)')}
${assert(`NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname IN (${Object.keys(PREDMD5).map(q).join(', ')}) AND pronamespace = 'public'::regnamespace AND md5(prosrc) IN (${Object.values(PREDMD5).map(q).join(', ')}))`, 'plain psql: a function was replaced by a body of the previous migrations although the guard refused (the runbook is not atomic)')}
${Object.keys(SIG).map((fn) => assert(sameAsSnap(fn), `plain psql: ${fn} is not identical to the state before the refused run (definition, md5, proconfig, ACL, owner)`)).join('\n')}
`
const unwrappedRestore = mutate(mutate(RESTORE, '\nBEGIN;\n', '\n', 'unwrapped-begin'), '\nCOMMIT;\n', '\n', 'unwrapped-commit')

// ---- the arms ------------------------------------------------------------------------------------------------------------------------
const arm = (name, mig, rest) => ({ name, payload: `${PRED}\n${mig}`, ...rest })
const NEWP = `${PRED}\n${MIG}`
const PREDARM = (name, rest) => ({ name: `PREDECESSOR red: ${name}`, payload: PRED, ...rest })

export default {
  fixture: thumb.fixture,
  payload: NEWP,
  arms: [
    // ===== new rules: pair-atomic claim (#2197) ===============================================================================================
    { name: 'pair: thumbnail slot busy, orphan: the pair is not claimed in that call; after the writer ended it is claimed together', setup: busyThumbSetup, race: busyThumbRace, check: busyThumbChecks, expect: 'pass' },
    { name: 'pair: original slot busy, stranded thumbnail: the thumbnail is not claimed', setup: busyOrigSetup, race: busyOrigRace, check: busyOrigChecks, expect: 'pass' },
    { name: 'pair: partner slot is locked even when the caller sends one name', setup: partnerSetup, race: partnerRace, check: partnerChecks, expect: 'pass' },
    { name: 'pair: an unrelated slot busy: the pair is claimed together (the busy-slot arms are not vacuous)', setup: freeSetup, race: freeRace, check: freeChecks, expect: 'pass' },
    { name: 'pair: ONE name sent, its partner slot free and an unrelated slot busy: the name is claimed', setup: freeSingleSetup, race: freeSingleRace, check: freeSingleChecks, expect: 'pass' },
    { name: 'pair: orphan original with a young thumbnail: neither is claimed; with the thumbnail aged both are, never the original alone', setup: youngSetup, check: youngChecks, expect: 'pass' },
    { name: 'pair: thumbnail row without size blocks its original (orphan and retention); with the row gone the original is claimed', setup: sizelessSetup, check: sizelessChecks, expect: 'pass' },
    { name: 'pair: retention unchanged: original and thumbnail together', setup: retPairSetup, check: retPairChecks, expect: 'pass' },
    { name: 'pair: retention unchanged: a busy thumbnail slot delays both', setup: retPairSetup, race: retBusyRace, check: retBusyChecks, expect: 'pass' },
    { name: 'movement-documents: single names still claim (partner slot free, no thumbnails); so does a single photo', setup: `${insObjs(obj('md-single/a.pdf', AGED, 'movement-documents'), obj('md-single/b.pdf', AGED, 'movement-documents'), obj('hard/single.jpg'))}`,
      check: `${claims(claimO(['md-single/a.pdf', 'md-single/b.pdf'], RUN, 'movement-documents'), ['md-single/a.pdf', 'md-single/b.pdf'], 'movement-documents single names must claim')}
${claims(claimO(['hard/single.jpg']), ['hard/single.jpg'], 'a single photo must claim')}`, expect: 'pass' },
    // ===== writers on the NEW bodies, both orders (real sessions) ==============================================================================
    { name: 'writer first, COMMIT: a writer mid-save names only the thumbnail, the claim of the pair takes neither and, after the commit, the pair is protected', setup: wSetup(W1), race: writerFirst(W1, 'COMMIT'), check: writerCommitChecks(W1), expect: 'pass' },
    { name: 'writer first, ROLLBACK: the claim took neither while the writer held the thumbnail; after the rollback the pair is claimed', setup: wSetup(W2), race: writerFirst(W2, 'ROLLBACK'), check: writerRollbackChecks(W2), expect: 'pass' },
    { name: 'claim first, document writer: a writer naming only the thumbnail waits on the claim, then is refused EW410', setup: wSetup(W3),
      race: claimFirst(W3, wInsUir(W3.t), asAuth(1)), check: `${claimFirstChecks(W3, 'EW410')}
${assert(`NOT EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_url = ${q(url(W3.t))})`, 'claim first: the refused reference must not be saved')}`, expect: 'pass' },
    { name: 'claim first, sound-off writer: a sound-off naming only the thumbnail lands with photo_lost_reason retired_before_save', setup: wSetup(W4),
      race: claimFirst(W4, `INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(url(W4.t))});`, asAuth(11)), check: `${claimFirstChecks(W4, 'NO ERROR')}
${assert(`(SELECT photo_lost_reason FROM public.guard_soundoffs WHERE photo_url = ${q(url(W4.t))}) = 'retired_before_save'`, 'claim first: the sound-off must be saved and marked retired_before_save')}`, expect: 'pass' },
    { name: 'claim first, service-role ARRAY writer: appending only the thumbnail to an array arm blocks, then is refused EW410', setup: wSetup(W5),
      race: claimFirst(W5, `INSERT INTO public.guard_uirs (photo_urls) VALUES (${arr([url(W5.t)])});`, asService), check: `${claimFirstChecks(W5, 'EW410')}
${assert(`NOT EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_urls IS NOT NULL)`, 'claim first: the refused array must not be saved')}`, expect: 'pass' },

    // ===== stale claims (#2253) ===============================================================================================================
    { name: 'stale: absent first: gone-object claims come before older live ones, for retention and orphan, and the limit applies after the ordering', setup: staleAbsentSetup, check: staleAbsentChecks, expect: 'pass' },
    { name: 'stale: filters (purpose, bucket, state, p_min_age), the limit floor and the order claimed_at, bucket_id, name inside each group (#2193 item 22)', setup: staleFilterSetup, check: staleFilterChecks, expect: 'pass' },

    // ===== attributes, guard, re-apply =========================================================================================================
    { name: 'claim attributes: the claim is VOLATILE SECURITY DEFINER with search_path and statement_timeout 5s; the three others STABLE with exactly search_path; service_role only; one overload each', check: attrChecks, expect: 'pass' },
    ...Object.entries(foreign).map(([fn, body]) => ({ name: `guard: a foreign body in ${fn} makes the migration raise and change nothing`, payload: `${PRED}\n${body}\n${MIG}`, check: '', expectError: `guard_storage_claim_hardening: ${fn} is not the body of its predecessor migration` })),
    { name: 'guard: a foreign body in storage_ref_candidates (the function the pre-filter proof rests on) makes the migration raise and change nothing', payload: `${PRED}\n${foreignCandidates}\n${MIG}`, check: '', expectError: 'guard_storage_claim_hardening: storage_ref_candidates is not the body the scan pre-filter was proved for' },
    { name: 're-apply is a no-op (the guard accepts this file\'s own bodies) and the new rules still hold', payload: `${NEWP}\n${MIG}`, setup: youngSetup + '\n' + staleAbsentSetup, check: `${attrChecks}\n${youngChecks}\n${staleAbsentChecks}`, expect: 'pass' },

    // ===== the pre-filter differential (#1856) ==================================================================================================
    { name: 'prefilter: differential: the new bodies return exactly what the predecessor returns on every reference form, arm kind, age source, near-miss and pair-crossing batch', setup: diffSetup, payload: withCapture(MIG), check: diffChecks, expect: 'pass' },

    // ===== #2193 items on the new bodies =======================================================================================================
    { name: '#2193 item 16: more than 100 names is refused 54000, exactly 100 is fine', check: capChecks, expect: 'pass' },
    { name: '#2193 items 17 + 63: unknown or NULL purpose 0A000, NULL bucket or run id 22023, retention outside photos 22023', check: argChecks, expect: 'pass' },
    { name: '#2193 item 18: an object without metadata.size, an absent object and an object of another bucket are not claimed', setup: i18Setup, check: i18Checks, expect: 'pass' },
    { name: '#2193 item 19: a claimed name is not claimed twice (run id stays), a removed object not re-created is not re-claimed, a re-created one is', setup: i19Setup, check: i19Checks, expect: 'pass' },
    { name: '#2193 item 20: a thumbnail is claimed with its original in the call and alone when its original is absent, never alone beside an unclaimed original', setup: i20Setup, check: i20Checks, expect: 'pass' },
    { name: '#2193 item 57: the folder gate of selfie_retention_eligible: an object outside the retention folders is never eligible', setup: i57Setup, check: i57Checks, expect: 'pass' },
    { name: '#2193 item 59: the age path of guard_soundoffs, sa_soundoffs and deployment_soundoffs: a recent row of each protects its object', setup: i59Setup, check: i59Checks, expect: 'pass' },
    { name: '#2193 item 62: the retention claim never calls storage_refs_among (a stub that raises)', setup: i62Setup, check: i62Checks, expect: 'pass' },

    // ===== PREDECESSOR red (the migration absent) ==============================================================================================
    PREDARM('pair: thumbnail slot busy, orphan', { setup: busyThumbSetup, race: busyThumbRace, check: busyThumbChecks, expectError: 'pair busy thumbnail slot: neither name may be claimed' }),
    PREDARM('pair: original slot busy, stranded thumbnail', { setup: busyOrigSetup, race: busyOrigRace, check: busyOrigChecks, expectError: 'pair busy original slot: the stranded thumbnail must not be claimed' }),
    PREDARM('pair: partner slot is locked even when the caller sends one name', { setup: partnerSetup, race: partnerRace, check: partnerChecks, expectError: 'pair partner slot: a name must not be claimed' }),
    PREDARM('pair: orphan original with a young thumbnail', { setup: youngSetup, check: youngChecks, expectError: 'pair young thumbnail: the pair must not be claimed' }),
    PREDARM('pair: thumbnail row without size', { setup: sizelessSetup, check: sizelessChecks, expectError: 'pair thumbnail without size: the orphan pair must not be claimed' }),
    PREDARM('writer first, COMMIT: the in-flight claim takes the original alone', { setup: wSetup(W1), race: writerFirst(W1, 'COMMIT'), check: writerCommitChecks(W1), expectError: 'writer first: the claim must not take the original' }),
    PREDARM('writer first, ROLLBACK: the in-flight claim takes the original alone', { setup: wSetup(W2), race: writerFirst(W2, 'ROLLBACK'), check: writerRollbackChecks(W2), expectError: 'writer first rollback: the claim must not take the original' }),
    PREDARM('stale: absent first', { setup: staleAbsentSetup, check: staleAbsentChecks, expectError: 'stale absent first: with the limit 2 the gone object must come first' }),
    PREDARM('claim attributes', { check: attrChecks, expectError: 'claim attributes: storage_retire_claim must be VOLATILE SECURITY DEFINER with proconfig search_path and statement_timeout=5s' }),

    // ===== CONTROLS: each must go RED ==========================================================================================================
    arm('CONTROL partner slot not required (the candidates are built from the own slot only): a name is claimed while its partner slot is busy', mPartnerNotRequired, { setup: partnerSetup, race: partnerRace, check: partnerChecks, expectError: 'pair partner slot: a name must not be claimed' }),
    arm('CONTROL partner slots not locked (the old slot list): a single name is never claimed, the free-single arm goes red', mSlotsNotLocked, { setup: freeSingleSetup, race: freeSingleRace, check: freeSingleChecks, expectError: 'free single: a name whose partner slot is free must be claimed' }),
    arm('CONTROL pair rule limited to retention again: an orphan original goes without its young thumbnail', mPairRetentionOnly, { setup: youngSetup, check: youngChecks, expectError: 'pair young thumbnail' }),
    arm('CONTROL thumbnail existence with the size test put back: a size-less thumbnail no longer blocks its original', mSizeTest, { setup: sizelessSetup, check: sizelessChecks, expectError: 'pair thumbnail without size: the orphan pair must not be claimed' }),
    arm('CONTROL stale ordering without the exists key', mStaleNoKey, { setup: staleAbsentSetup, check: staleAbsentChecks, expectError: 'stale absent first: with the limit 2 the gone object must come first' }),
    arm('CONTROL stale exists key inverted (live objects first)', mStaleInverted, { setup: staleAbsentSetup, check: staleAbsentChecks, expectError: 'stale absent first: with the limit 2 the gone object must come first' }),
    arm('CONTROL stale order without bucket_id', mStaleNoBucket, { setup: staleFilterSetup, check: staleFilterChecks, expectError: 'stale filters: order inside each group' }),
    ...Object.entries(siteMut).map(([k, m]) => arm(`CONTROL pre-filter site ${k[0]} (${{ A: 'storage_refs_among', B: 'selfie_retention_eligible foreign arms', C: 'selfie_retention_eligible ages' }[k[0]]}): ${k.endsWith('wrong') ? 'the wrong segment, split_part(ref, /, 1)' : 'no percent pass'} loses references`, m, { setup: diffSetup, payload: withCapture(m), check: diffChecks, expectError: 'differential: the new bodies and the predecessor differ' })),
    arm('CONTROL v_segs of storage_refs_among built from the unexpanded names: a pair-crossing batch loses its reference', mSegsRefs, { setup: diffSetup, payload: withCapture(mSegsRefs), check: diffChecks, expectError: 'differential: the new bodies and the predecessor differ' }),
    arm('CONTROL v_segs of selfie_retention_eligible built from the unexpanded names: a pair-crossing batch loses its reference', mSegsElig, { setup: diffSetup, payload: withCapture(mSegsElig), check: diffChecks, expectError: 'differential: the new bodies and the predecessor differ' }),
    arm('CONTROL USING v_match, v_segs swapped in the foreign-arm statement: a selfie a document row references is returned', mSwap, { setup: diffSetup, payload: withCapture(mSwap), check: diffChecks, expectError: 'differential: the new bodies and the predecessor differ' }),
    arm('CONTROL #2193 item 16: the 100-name cap gone', mCap, { check: capChecks, expectError: 'not refused: item 16 cap' }),
    arm('CONTROL #2193 item 17: the purpose check gone', mPurpose, { check: argChecks, expectError: 'not refused: item 17 purpose bogus' }),
    arm('CONTROL #2193 item 17: the NULL bucket / run id check gone', mNulls, { check: argChecks, expectError: 'not refused: item 17 NULL bucket' }),
    arm('CONTROL #2193 item 63: the retention bucket check gone', mRetBucket, { check: argChecks, expectError: 'not refused: item 63 retention bucket' }),
    arm('CONTROL #2193 item 18: the size test of the claim gone', mNoSize, { setup: i18Setup, check: i18Checks, expectError: 'item 18' }),
    arm('CONTROL #2193 item 18: the bucket test of the claim gone', mNoBucketJoin, { setup: i18Setup, check: i18Checks, expectError: 'item 18' }),
    arm('CONTROL #2193 item 19: a claimed name can be claimed again (state check and ON CONFLICT guard gone)', mReclaimBoth, { setup: i19Setup, check: i19Checks, expectError: 'item 19' }),
    arm('CONTROL #2193 item 19: an object not re-created is claimed again (the removed_at comparison gone)', mReclaimNoTime, { setup: i19Setup, check: i19Checks, expectError: 'item 19' }),
    arm('CONTROL #2193 item 19: a re-created object is never claimed again', mReclaimNever, { setup: i19Setup, check: i19Checks, expectError: 'item 19' }),
    arm('CONTROL #2193 item 20: a thumbnail is never claimed with its original in the call', mThumbInCall, { setup: i20Setup, check: i20Checks, expectError: 'item 20' }),
    arm('CONTROL #2193 item 20: a thumbnail whose original is absent is never claimed', mThumbAbsent, { setup: i20Setup, check: i20Checks, expectError: 'item 20' }),
    arm('CONTROL #2193 item 20: a thumbnail is claimed beside an unclaimed original', mThumbAny, { setup: i20Setup, check: i20Checks, expectError: 'item 20' }),
    arm('CONTROL #2193 item 57: the folder gate of selfie_retention_eligible gone', mFolderGate, { setup: i57Setup, check: i57Checks, expectError: 'item 57' }),
    arm('CONTROL #2193 item 59: the guard_soundoffs age path gone', mAgeG, { setup: i59Setup, check: i59Checks, expectError: 'item 59' }),
    arm('CONTROL #2193 item 59: the sa_soundoffs age path gone', mAgeS, { setup: i59Setup, check: i59Checks, expectError: 'item 59' }),
    arm('CONTROL #2193 item 59: the deployment_soundoffs age path gone', mAgeD, { setup: i59Setup, check: i59Checks, expectError: 'item 59' }),
    arm('CONTROL #2193 item 62: a retention claim that calls storage_refs_among', mRefsInRetention, { setup: i62Setup, check: i62Checks, expectError: 'refs_among must not run for retention' }),

    { name: 'CONTROL storage_ref_candidates guard row cut, postcondition kept: the postcondition refuses the foreign body on its own (its own message, so the guard arm above names the guard)', payload: `${PRED}\n${foreignCandidates}\n${mCandGuardOffPost}`, check: '', expectError: 'verify_storage_claim_hardening postcondition failed: storage_ref_candidates prosrc md5 is not the body the scan pre-filter was proved for' },
    { name: 'CONTROL storage_ref_candidates guard row cut (no postcondition): the foreign body goes through and the four functions are rewritten, the unchanged checks must see it', payload: `${PRED}\n${foreignCandidates}\n${mCandGuardOff}`, check: candUnchangedChecks, expectError: 'was rewritten although storage_ref_candidates is a foreign body' },

    // ===== the restore runbook, executed as written ============================================================================================
    { name: 'restore runbook: after the migration it puts all four functions back to the predecessor bodies (md5 the guard names, identical definition, proconfig, ACL, owner)', payload: `${PRED}\n${SNAP}\n${MIG}`, inject: RESTORE, check: restoredChecks, expect: 'pass' },
    { name: 'restore runbook: it also accepts the previous bodies (nothing to undo) and a second run is a no-op', payload: `${PRED}\n${SNAP}`, inject: `${RESTORE}\n${RESTORE}`, check: restoredChecks, expect: 'pass' },
    { name: 'restore runbook round trip: restore, then re-applying the migration succeeds, its bodies are back and the new rules hold', payload: `${PRED}\n${SNAP}\n${MIG}`, setup: youngSetup + '\n' + staleAbsentSetup, inject: `${RESTORE}\n${MIG}`, check: `${newStateChecks}\n${attrChecks}\n${youngChecks}\n${staleAbsentChecks}`, expect: 'pass' },
    ...Object.entries(foreign).map(([fn, body]) => ({ name: `restore runbook guard: a foreign body in ${fn} is refused and nothing is changed`, payload: `${PRED}\n${SNAP}\n${MIG}\n${body}`, inject: RESTORE, check: '', expectError: 'something else changed it' })),
    { name: 'restore runbook, plain psql -f (autocommit, no ON_ERROR_STOP): the guard refuses a foreign body and NOTHING is replaced (all four bodies identical to before the run)', payload: FOREIGN_WORLD, inject: plainPsql(RESTORE), check: nothingReplacedChecks, expect: 'pass' },
    { name: 'CONTROL restore not run: the migration\'s bodies are still in place, the restore checks must see it', payload: `${PRED}\n${SNAP}\n${MIG}`, check: restoredChecks, expectError: 'restore: storage_retire_claim is not the body the guard of this migration names as its predecessor' },
    { name: 'CONTROL a restore whose storage_retire_stale_claims body is off (the exists key is back)', payload: `${PRED}\n${SNAP}\n${MIG}`, inject: brokenStale, check: restoredChecks, expectError: 'restore: storage_retire_stale_claims is not the body the guard of this migration names as its predecessor' },
    { name: 'CONTROL a restore whose claim keeps its statement_timeout: the definition no longer equals the snapshot', payload: `${PRED}\n${SNAP}\n${MIG}`, inject: claimKeepsTimeout, check: restoredChecks, expectError: 'restore: storage_retire_claim is not identical to what the previous migrations left' },
    { name: 'CONTROL the same plain psql run with the runbook\'s BEGIN / COMMIT cut out: the guard raises but the CREATE OR REPLACE statements still overwrite the bodies', payload: FOREIGN_WORLD, inject: plainPsql(unwrappedRestore), check: nothingReplacedChecks, expectError: 'plain psql: a function was replaced by a body of the previous migrations' },
    { name: 'CONTROL a function reopened to authenticated after the restore', payload: `${PRED}\n${SNAP}\n${MIG}`, inject: `${RESTORE}\nGRANT EXECUTE ON FUNCTION public.storage_retire_claim(text, text[], text, uuid) TO authenticated;`, check: restoredChecks, expectError: 'restore: storage_retire_claim is not identical to what the previous migrations left' },
  ],
}
