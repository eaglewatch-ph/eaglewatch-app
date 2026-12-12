// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261019121900_storage_retirements (PR #1533 part R, plan rev 3.1): the storage RETIREMENT PROTOCOL. An object is removed only after a
// durable claim taken under a per-object (slot) lock; from then on every NEW reference to it fails (EW410) - or, on the three sound-off
// tables, degrades to a photo_lost marker (F2) - whoever writes it. Proved here against a stub world:
//   1. the two interleavings with two REAL sessions (race: writer first -> the claim skips; claim first -> the writer waits, then is
//      refused), for authenticated AND service_role writers, scalar AND array columns, sound-off tables included;
//   2. the reference semantics: encoded vs raw URL, a literal %41 name, movement-documents RAW-only, reference after removal,
//      timestamp-only / unchanged-reference updates untouched, EW411 on both sides under REPEATABLE READ;
//   3. recovery: crash after the claim, after the removal, after the finish; failed removal keeps the claim (F8); re-created object (F4);
//      thumbnail pairing (F5); 100-name cap; the 'retention' purpose is refused until part C;
//   4. F2: a retired sound-off photo keeps the row, stamps retired_before_save and the AFTER-INSERT (DTR) work still runs; marker forgery
//      is denied for every authenticated actor and admitted only with a retirement row;
//   5. F1: a 20,000-reference single transaction succeeds (slots bound the lock count); a benchmark prints trigger overhead;
//   6. registry parity with get_orphan_storage_paths (20261019121500) and trigger coverage; grants; idempotent re-run.
// CONTROLS: the same arms with the lock, the lookup, the decode, the raw-only rule, the marker trigger, the thumb rule... broken, each of
// which must go red.
//
// FIXTURE = stub storage.objects, one stub table per column the 46 orphan arms read (derived from 20261019121500's own function body, so the
// fixture cannot drift from it), the real url_percent_decode, and synthetic rows. The `pre-fix` arm applies no payload: a reference to a
// removed object saves silently - today's bug.
//
// #2193 (2026-11-17) adds CONTROL arms for items 21, 23-32 of that issue (16-20 and 22 belong to #2295's own spec). Two items are CLOSED WITH A REASON,
// not controlled:
//   - #2193 item 25 (the `ORDER BY 1` over the writer's slots): not controlled because no wait cycle can be built to observe it. The writer takes SHARED
//     slot locks (shared never blocks shared) and the only exclusive taker, storage_retire_claim, uses try-locks and never waits, so whatever order a
//     writer locks in, no two sessions can wait on each other. The harness could drive two sessions, but there is no interleaving that deadlocks.
//   - #2193 item 27, the `NEW.photo_url IS NOT NULL` term of the marker admit condition: not controlled because it is redundant. storage_ref_candidates is
//     STRICT, so a NULL photo_url yields no candidate rows and the EXISTS beside it is already false; removing the term changes no outcome.
// Each new control/check carries `#2193 item <n>` in its name or message.
import fs from 'node:fs'
import { slice, asService, asAuth, asPostgres, assert, id } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261019121900_storage_retirements.sql'
const DECODE_MIG = 'supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const decodeFn = slice(DECODE_MIG, 'CREATE OR REPLACE FUNCTION public.url_percent_decode', 'GRANT EXECUTE ON FUNCTION public.url_percent_decode')
const orphanSrc = fs.readFileSync(DECODE_MIG, 'utf8')
const orphanBody = orphanSrc.slice(orphanSrc.indexOf('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths'), orphanSrc.indexOf('-- Restate the grants'))

// ---- the 46 arms of the orphan function -> stub tables ---------------------------------------------------------------------------
const QUOTED = `'(?:[^']|'')*'`
const cols = new Map() // "table.column" -> 'text' | 'text[]'
for (const m of orphanBody.matchAll(new RegExp(`regexp_replace\\(\\s*([a-z_][a-z0-9_]*)\\s*,\\s*${QUOTED}\\s*,\\s*${QUOTED}\\s*\\)\\s*(?:AS\\s+[a-z_]+\\s+)?FROM\\s+public\\.([a-z_][a-z0-9_]*)`, 'gi'))) cols.set(`${m[2]}.${m[1]}`, 'text')
for (const m of orphanBody.matchAll(/unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+u\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi)) cols.set(`${m[2]}.${m[1]}`, 'text[]')
if (cols.size !== 46) throw new Error(`fixture expected 46 referenced columns, parsed ${cols.size}`)
const tables = [...new Set([...cols.keys()].map((k) => k.split('.')[0]))]
const stubs = tables.map((t) => `CREATE TABLE public.${t} (id bigserial PRIMARY KEY, note text, updated_at timestamptz NOT NULL DEFAULT now());`).join('\n')
const alters = [...cols].map(([k, ty]) => { const [t, c] = k.split('.'); return `ALTER TABLE public.${t} ADD COLUMN ${c} ${ty};` }).join('\n')
const expectedArms = [...cols].map(([k, ty]) => { const [t, c] = k.split('.'); return `('${t}', '${c}', '${ty === 'text[]' ? 'array' : 'scalar'}')` }).join(', ')

const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const q = (s) => `'${String(s).replace(/'/g, "''")}'`
const enc = (name) => encodeURI(name)
const url = (name) => BASE + enc(name)

// ---- objects ---------------------------------------------------------------------------------------------------------------------
const blk = (k) => `blk/n${k}.jpg`
const O = {
  plain: 'incidents/u1/plain.jpg',
  space: 'incidents/u1/my photo.jpg',
  pct: 'incidents/u1/a%41.jpg',
  pctLook: 'incidents/u1/aA.jpg',
  young: 'incidents/u1/young.jpg',
  th1: 'th/k1.jpg', th1t: 'th/k1.jpg.thumb.jpg',
  th2: 'th/k2.jpg', th2t: 'th/k2.jpg.thumb.jpg',
  th3t: 'th/k3.jpg.thumb.jpg',                       // a thumbnail whose original is gone
  th4: 'th/k4.jpg', th4t: 'th/k4.jpg.thumb.jpg',     // pair, original referenced
  th5: 'th/k5.jpg',                              // original alone (its thumb is not in storage)
  keep: 'incidents/u1/keep.jpg',                 // referenced by an employee
}
const MD = { pct: 'guard-movements/s1/u1/a%41.jpg', look: 'guard-movements/s1/u1/aA.jpg' }
const OLD = `now() - interval '30 days'`
const obj = (bucket, name, created = OLD) => `(${q(bucket)}, ${q(name)}, '{"size": 1000}'::jsonb, ${created})`
const objects = [
  ...Object.entries(O).filter(([k]) => k !== 'young').map(([, n]) => obj('photos', n)),
  obj('photos', O.young, 'now()'),
  ...Array.from({ length: 40 }, (_, i) => obj('photos', blk(i))),
  obj('movement-documents', MD.pct), obj('movement-documents', MD.look),
]

const fixture = `
CREATE SCHEMA storage;
CREATE TABLE storage.objects (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, bucket_id text NOT NULL, name text NOT NULL,
  metadata jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket_id, name)
);
${stubs}
${alters}
ALTER TABLE public.guard_soundoffs ADD COLUMN photo_lost_at timestamptz;
ALTER TABLE public.deployment_soundoffs ADD COLUMN photo_lost_at timestamptz;
CREATE INDEX guard_soundoffs_photo_url_idx ON public.guard_soundoffs (photo_url);
${decodeFn}
CREATE TABLE public.race_results (session text, outcome text);
-- DTR stand-in: the AFTER INSERT work a sound-off must still trigger when its photo was retired (F2).
CREATE TABLE public.dtr_stub (soundoff_table text, soundoff_id bigint);
CREATE FUNCTION public.dtr_stub_fn() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.dtr_stub VALUES (TG_TABLE_NAME, NEW.id); RETURN NEW; END $f$;
CREATE TRIGGER z_dtr_stub AFTER INSERT ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.dtr_stub_fn();
CREATE TRIGGER z_dtr_stub AFTER INSERT ON public.sa_soundoffs FOR EACH ROW EXECUTE FUNCTION public.dtr_stub_fn();
CREATE TRIGGER z_dtr_stub AFTER INSERT ON public.deployment_soundoffs FOR EACH ROW EXECUTE FUNCTION public.dtr_stub_fn();
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES
  ${objects.join(',\n  ')};
-- A referenced, old object (employees.photo_url) and an encoded reference to the space name (dar_entries array).
INSERT INTO public.employees (photo_url) VALUES (${q(url(O.keep))});
INSERT INTO public.dar_entries (photo_urls) VALUES (ARRAY[${q(url(O.space))}]::text[]);
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(O.th4))});
`

// ---- SQL helpers -----------------------------------------------------------------------------------------------------------------
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const RUN2 = '00000000-0000-0000-0000-00000000bbbb'
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`
const claimCall = (names, bucket = 'photos', run = RUN) => `public.storage_retire_claim(${q(bucket)}, ${arr(names)}, 'orphan', '${run}')`
const claimed = (names, bucket = 'photos', run = RUN) => `${asService} SELECT ${claimCall(names, bucket, run)}; ${asPostgres}`
// claim result, joined, as a scalar (service role)
const claimStr = (names, bucket = 'photos', run = RUN) => `coalesce(array_to_string(${claimCall(names, bucket, run)}, ','), '')`
const retire = (names, bucket = 'photos', state = 'removed') => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ${names.map((n) => `(${q(bucket)}, ${q(n)}, 'orphan', '${state}', '${RUN}', ${state === 'claimed' ? 'NULL' : 'now()'})`).join(', ')};`
const hasRetirement = (name, bucket = 'photos', state) => `EXISTS (SELECT 1 FROM public.storage_retirements WHERE bucket_id = ${q(bucket)} AND name = ${q(name)}${state ? ` AND state = '${state}'` : ''})`
const stateOf = (name, bucket = 'photos') => `(SELECT state FROM public.storage_retirements WHERE bucket_id = ${q(bucket)} AND name = ${q(name)})`

// An INSERT/UPDATE that must be refused with `code` (and, when given, a DETAIL containing `detail`). Runs as the session's current role.
const refuses = (sql, code = 'EW410', detail) => `DO $x$ DECLARE d text; BEGIN ${sql} RAISE EXCEPTION 'not refused';
EXCEPTION WHEN SQLSTATE '${code}' THEN GET STACKED DIAGNOSTICS d = PG_EXCEPTION_DETAIL;
  ${detail ? `IF position(${q(detail)} IN d) = 0 THEN RAISE EXCEPTION 'wrong detail: %', d; END IF;` : ''} END $x$;`
const insUir = (ref) => `INSERT INTO public.guard_uirs (photo_url) VALUES (${q(ref)});`
const insUirArr = (refs) => `INSERT INTO public.guard_uirs (photo_urls) VALUES (${arr(refs)});`
const uirHas = (ref) => `EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_url = ${q(ref)})`
const as = { auth: asAuth(1), svc: asService, pg: asPostgres }

const waitForS2 = (strict) => `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))${strict ? ` AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory'` : ''}) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1${strict ? ' on an advisory lock' : ''}';
END $w$;`
const s2Gate = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
// s1 stays open until s2 has FINISHED (a try-lock claim finishes at once; one that waited on the writer would not, and s1 reports it).
const waitUntilS2Finished = `RESET ROLE; DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race: s2 never finished';
END $w$;`
const outcome = (session, want) => assert(`(SELECT outcome FROM public.race_results WHERE session = '${session}') = ${q(want)}`, `race: ${session} must be ${want.replace(/'/g, '')}`)

// WRITER FIRST: s1 = a writer (as `who`) saves a reference to X and holds its transaction until the claim (s2) has finished.
const writerFirst = (X, endWith, writeSql = insUir(url(X)), who = as.auth) => ({
  s1: `BEGIN; ${who} ${writeSql} ${waitUntilS2Finished} ${endWith};`,
  s2: `${s2Gate} ${asService} INSERT INTO public.race_results SELECT 's2', ${claimStr([X])};`,
})
// CLAIM FIRST: s1 = the claim, holding its transaction until the writer (s2) is seen BLOCKED on the advisory lock; s2 reports SQLSTATE or NO ERROR.
const claimFirst = (X, writeSql = insUir(url(X)), who = as.auth) => ({
  s1: `BEGIN; ${asService} INSERT INTO public.race_results SELECT 's1', ${claimStr([X])}; ${waitForS2(true)} COMMIT;`,
  s2: `${s2Gate} ${who}
    DO $x$ BEGIN ${writeSql} PERFORM set_config('arm.err', 'NO ERROR', false);
    EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.err', SQLSTATE, false); END $x$;
    RESET ROLE; INSERT INTO public.race_results SELECT 's2', current_setting('arm.err');`,
})

// ---- text mutations for the controls (each throws when the text is missing, so a control can never be a silent no-op) -------------
const mutate = (src, from, to, label) => {
  const parts = src.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 70)}`)
  return parts.join(to)
}
const LOCK_LOOP_W = `    PERFORM pg_advisory_xact_lock_shared(public.storage_ref_lock_ns(), v_slot);\n`
const TRY_LOCK = `    IF pg_try_advisory_xact_lock(public.storage_ref_lock_ns(), v_slot) THEN\n      v_got := array_append(v_got, v_slot);\n    END IF;`
const noWriterLock = mutate(payload, LOCK_LOOP_W, '    NULL;\n', 'writer-lock')
const noClaimLock = mutate(payload, TRY_LOCK, '    v_got := array_append(v_got, v_slot);', 'claim-lock')
const noLookup = mutate(payload, `  IF FOUND THEN\n    IF TG_TABLE_NAME IN`, `  IF false THEN\n    IF TG_TABLE_NAME IN`, 'lookup')
const hugeSlots = mutate(payload, '1533) % 1024)::integer', '1533) % 1000000)::integer', 'slots')
const noDecode = mutate(payload, `  IF position('%' IN v_path) > 0 THEN\n    name := public.url_percent_decode(v_path);`, `  IF false THEN\n    name := public.url_percent_decode(v_path);`, 'decode')
const mdDecoded = mutate(payload, `    name := substr(p_ref, length('movement-documents/') + 1);`, `    name := public.url_percent_decode(substr(p_ref, length('movement-documents/') + 1));`, 'md-raw')
const noMarkerTrigger = mutate(payload, `    EXECUTE format('DROP TRIGGER IF EXISTS b_soundoff_retention_marker ON public.%I', t);\n    EXECUTE format(\n      'CREATE TRIGGER b_soundoff_retention_marker`, `    CONTINUE;\n    EXECUTE format(\n      'CREATE TRIGGER b_soundoff_retention_marker`, 'marker-trigger')
const markerAlwaysOk = mutate(payload, `  IF NEW.photo_lost_reason = 'retired_before_save' AND NEW.photo_lost_at IS NOT NULL AND NEW.photo_url IS NOT NULL\n     AND EXISTS (`, `  IF NEW.photo_lost_reason = 'retired_before_save' AND NEW.photo_lost_at IS NOT NULL AND NEW.photo_url IS NOT NULL\n     AND NOT EXISTS (SELECT 1 WHERE false) OR EXISTS (`, 'marker-exists')
const noIsolationWriter = mutate(payload, `  IF current_setting('transaction_isolation') <> 'read committed' THEN\n    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',\n      DETAIL = 'Saving a storage reference`, `  IF false THEN\n    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',\n      DETAIL = 'Saving a storage reference`, 'iso-writer')
const noIsolationClaim = mutate(payload, `  IF current_setting('transaction_isolation') <> 'read committed' THEN\n    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',\n      DETAIL = 'Claiming storage objects`, `  IF false THEN\n    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',\n      DETAIL = 'Claiming storage objects`, 'iso-claim')
const noRefCheck = mutate(payload, `       AND NOT EXISTS (SELECT 1 FROM refd WHERE refd.name = c.name)\n`, '', 'ref-check')
const noGrace = mutate(payload, `     WHERE o.created_at < now() - INTERVAL '8 days'\n`, `     WHERE true\n`, 'grace')
const noThumbRule = mutate(payload, `       AND (left(b.name, -10) IN (SELECT o.name FROM originals o)\n            OR NOT EXISTS (SELECT 1 FROM storage.objects ob WHERE ob.bucket_id = p_bucket AND ob.name = left(b.name, -10)))`, `       AND true`, 'thumb-rule')
const noThumbRefd = mutate(payload, `     WHERE n = ANY (v_hit) OR (n LIKE '%.thumb.jpg' AND left(n, -10) = ANY (v_hit));`, `     WHERE n = ANY (v_hit);`, 'thumb-refd')
const finishKeepsOnlyOk = mutate(payload, `          OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = p_bucket AND o.name = u.n));`, `          );`, 'finish-missing')
const finishReleases = mutate(payload, `     SET state = 'removed', removed_at = now()\n    FROM unnest(p_names, p_removed) AS u(n, ok)`, `     SET state = 'removed', removed_at = now()\n    FROM unnest(p_names, ARRAY(SELECT true FROM unnest(p_names))) AS u(n, ok)`, 'finish-releases')
const noRecreate = mutate(payload, ` OR (sr.state IN ('removed', 'marked') AND o.created_at > sr.removed_at))`, `)`, 'recreate')
const noDegrade = mutate(payload, `      NEW.photo_lost_at := now();\n      NEW.photo_lost_reason := 'retired_before_save';\n      RETURN NEW;`, `      NULL;`, 'degrade')
const noNewOnly = mutate(payload, `      IF jsonb_typeof(v_n) = 'string' AND v_n IS DISTINCT FROM v_o THEN`, `      IF jsonb_typeof(v_n) = 'string' THEN`, 'new-only-scalar')
const noNewOnlyArr = mutate(payload, ` WHERE e IS NOT NULL AND NOT coalesce(jsonb_typeof(v_o) = 'array' AND v_o ? e, false);`, ` WHERE e IS NOT NULL;`, 'new-only-array')

// ---- #2193 mutations (items 21, 23, 24, 26-29, 32) ---------------------------------------------------------------------------------
const finishAnyState = mutate(payload, `WHERE r.bucket_id = p_bucket AND r.name = u.n AND r.state = 'claimed'`, `WHERE r.bucket_id = p_bucket AND r.name = u.n`, 'finish-state')
// (dropping coalesce altogether is equivalent: a NULL in WHERE is false. The rule is "NULL counts as FALSE", so the control flips it to true.)
const finishNullIsTrue = mutate(payload, `AND (coalesce(u.ok, false)`, `AND (coalesce(u.ok, true)`, 'finish-null')
const pruneAnyPurpose = mutate(payload, `WHERE r.purpose = 'orphan' AND r.state = 'removed'`, `WHERE r.state = 'removed'`, 'prune-purpose')
const pruneAnyState = mutate(payload, `WHERE r.purpose = 'orphan' AND r.state = 'removed'`, `WHERE r.purpose = 'orphan'`, 'prune-state')
const pruneNoFloor = mutate(payload, `GREATEST(COALESCE(p_days, 400), 30)`, `COALESCE(p_days, 400)`, 'prune-floor')
const pruneDefault31 = mutate(payload, `storage_retire_prune(p_days integer DEFAULT 400)`, `storage_retire_prune(p_days integer DEFAULT 31)`, 'prune-default')
const pruneNullDefault31 = mutate(payload, `COALESCE(p_days, 400)`, `COALESCE(p_days, 31)`, 'prune-null-default')
const wrongSqlstate = mutate(payload, `RAISE EXCEPTION 'storage_ref_retired' USING ERRCODE = 'EW410'`, `RAISE EXCEPTION 'storage_ref_retired' USING ERRCODE = 'EW499'`, 'sqlstate')
const noDetail = mutate(payload, `DETAIL = format('%s/%s', v_hit.bucket_id, v_hit.name);`, `DETAIL = format('%s', v_hit.bucket_id);`, 'detail')
const urlBucketIgnored = mutate(payload, `    v_bucket := v_m[1];`, `    v_bucket := p_default_bucket;`, 'url-bucket')
const bareKeyAlwaysPhotos = mutate(payload, `    v_bucket := p_default_bucket;\n    v_path := p_ref;`, `    v_bucket := 'photos';\n    v_path := p_ref;`, 'bare-key-bucket')
const noRoleEarlyReturn = mutate(payload, `IF v_role <> 'authenticated' THEN`, `IF false THEN`, 'marker-role')
const noInsertBranch = mutate(payload, `IF NEW.photo_lost_at IS NULL AND NEW.photo_lost_reason IS NULL THEN`, `IF false THEN`, 'marker-insert')
const noUnchangedBranch = mutate(payload, `ELSIF NEW.photo_lost_at IS NOT DISTINCT FROM OLD.photo_lost_at\n    AND NEW.photo_lost_reason IS NOT DISTINCT FROM OLD.photo_lost_reason THEN`, `ELSIF false THEN`, 'marker-unchanged')
const reasonCheckGone = (t) => mutate(payload, `CONSTRAINT ${t}_photo_lost_reason_check CHECK (photo_lost_reason IN ('retention', 'retired_before_save'))`, `CONSTRAINT ${t}_photo_lost_reason_check CHECK (true)`, `reason-check-${t}`)
const SO_LIST = `'guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs'`
const degradeWithout = (t) => mutate(payload, `TG_TABLE_NAME IN (${SO_LIST})`, `TG_TABLE_NAME IN (${['guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs'].filter((x) => x !== t).map(q).join(', ')})`, `degrade-without-${t}`)
const markerSortsFirst = mutate(mutate(payload, `DROP TRIGGER IF EXISTS b_soundoff_retention_marker ON`, `DROP TRIGGER IF EXISTS a0_soundoff_retention_marker ON`, 'marker-order-drop'),
  `CREATE TRIGGER b_soundoff_retention_marker BEFORE`, `CREATE TRIGGER a0_soundoff_retention_marker BEFORE`, 'marker-order-create')   // "a0" < "a_" in the C collation

// ---- assertion bundles -------------------------------------------------------------------------------------------------------------
const RET = 'retired_before_save'
const SO = [
  { t: 'guard_soundoffs', who: 11, svc: false },
  { t: 'sa_soundoffs', who: 12, svc: false },
  { t: 'deployment_soundoffs', who: 13, svc: false },
]

// writers: every shape of reference, against ONE claimed object each (the claim is the setup)
const claimFirstChecks = `
${claimed([O.plain, blk(1), blk(2), blk(3), blk(4), blk(5), blk(6)])}
${assert(`${hasRetirement(O.plain, 'photos', 'claimed')}`, 'claim must record the plain object')}
-- authenticated, scalar, public URL / bare key
${asAuth(1)}
${refuses(insUir(url(O.plain)), 'EW410', `photos/${O.plain}`)}
${refuses(insUir(O.plain), 'EW410', `photos/${O.plain}`)}
-- authenticated, ARRAY column (insert with one retired element among fresh ones; and an UPDATE adding one)
${refuses(insUirArr([url(blk(20)), url(blk(1)), url(blk(21))]), 'EW410', `photos/${blk(1)}`)}
INSERT INTO public.guard_uirs (photo_urls) VALUES (${arr([url(blk(20))])});
${refuses(`UPDATE public.guard_uirs SET photo_urls = photo_urls || ${q(url(blk(2)))}::text WHERE photo_urls[1] = ${q(url(blk(20)))};`, 'EW410', `photos/${blk(2)}`)}
-- a fresh reference is fine
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(blk(30)))});
${asPostgres}
${assert(`NOT ${uirHas(url(O.plain))} AND NOT ${uirHas(O.plain)}`, 'a refused reference must not be saved')}
${assert(`(SELECT count(*) FROM public.guard_uirs WHERE photo_url = ${q(url(blk(30)))}) = 1`, 'a fresh reference must be saved')}
-- service_role writer (RLS bypassed, the trigger is not): scalar on employees, array on dar_entries
${asService}
${refuses(`INSERT INTO public.employees (photo_url) VALUES (${q(url(blk(3)))});`, 'EW410', `photos/${blk(3)}`)}
${refuses(`INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([url(blk(4))])});`, 'EW410', `photos/${blk(4)}`)}
${refuses(`INSERT INTO public.ias_records (guard_explanation_url) VALUES (${q(url(blk(5)))});`, 'EW410', `photos/${blk(5)}`)}
${refuses(`INSERT INTO public.leave_3rd_day_status (attachment_url) VALUES (${q(url(blk(6)))});`, 'EW410', `photos/${blk(6)}`)}
INSERT INTO public.employees (photo_url) VALUES (${q(url(blk(31)))});
${asPostgres}
-- an UPDATE that sets the column to a retired object is refused too (the UPDATE OF list covers it)
${asAuth(1)}
INSERT INTO public.employees (photo_url) VALUES (${q(url(blk(32)))});
${refuses(`UPDATE public.employees SET photo_url = ${q(url(blk(1)))} WHERE photo_url = ${q(url(blk(32)))};`, 'EW410', `photos/${blk(1)}`)}
${asPostgres}
-- postgres (migrations, psql) is checked too: only session_replication_role = replica skips the trigger
${refuses(`INSERT INTO public.employees (photo_url) VALUES (${q(url(blk(1)))});`, 'EW410')}
`

const encodedRawChecks = `
${claimed([O.space])}
-- the space object is referenced by a dar_entries row (encoded), so it is NOT claimable
${assert(`NOT ${hasRetirement(O.space)}`, 'a referenced object must not be claimed')}
${retire([O.space])}
${asAuth(1)}
${refuses(insUir(BASE + 'incidents/u1/my%20photo.jpg'), 'EW410', O.space)}
${refuses(insUir(BASE + 'incidents/u1/my photo.jpg'), 'EW410', O.space)}
${refuses(insUir('incidents/u1/my photo.jpg'), 'EW410', O.space)}
${refuses(insUir('incidents/u1/my%20photo.jpg'), 'EW410', O.space)}
${asPostgres}
${retire([O.pct])}
${asAuth(1)}
-- the object is NAMED a%41.jpg: the raw reference (what a hand-written URL holds) hits it; its encoded form (a%2541) decodes to it as well
${refuses(insUir(BASE + 'incidents/u1/a%41.jpg'), 'EW410')}
${refuses(insUir(BASE + 'incidents/u1/a%2541.jpg'), 'EW410')}
${asPostgres}
`

const movementDocChecks = `
-- movement-documents/<k> is RAW only: the %41 object is protected by its raw reference only, never by a decoded lookalike
${retire([MD.pct], 'movement-documents')}
${asAuth(1)}
${refuses(`INSERT INTO public.guard_movement_reports (ml_birth_cert_url) VALUES (${q('movement-documents/' + MD.pct)});`, 'EW410', `movement-documents/${MD.pct}`)}
${refuses(`INSERT INTO public.guard_movement_reports (photo_urls) VALUES (${arr(['movement-documents/' + MD.pct])});`, 'EW410')}
-- the decoded lookalike object (aA.jpg) was NOT retired -> its reference is fine
INSERT INTO public.guard_movement_reports (ml_birth_cert_url) VALUES (${q('movement-documents/' + MD.look)});
-- a literal %41 reference is NOT decoded to aA.jpg: retiring ONLY the lookalike must not refuse the raw %41 reference
${asPostgres}
DELETE FROM public.storage_retirements; ${retire([MD.look], 'movement-documents')}
${asAuth(1)}
INSERT INTO public.guard_movement_reports (el_attachment_url) VALUES (${q('movement-documents/' + MD.pct)});
${asPostgres}
${assert(`(SELECT count(*) FROM public.guard_movement_reports) = 2`, 'two movement rows expected')}
`

const afterRemovalChecks = `
${claimed([O.plain])}
${asService} SELECT public.storage_retire_finish('photos', ${arr([O.plain])}, ARRAY[true]); ${asPostgres}
DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(O.plain)};
${assert(`${hasRetirement(O.plain, 'photos', 'removed')}`, 'the row must be removed-state')}
${asAuth(1)}
${refuses(insUir(url(O.plain)), 'EW410', O.plain)}
${asService}
${refuses(`INSERT INTO public.employees (photo_url) VALUES (${q(url(O.plain))});`, 'EW410', O.plain)}
${asPostgres}
`

const unchangedChecks = `
-- the references exist BEFORE the retirement (a claim would refuse them; the row is planted to model a later claim)
INSERT INTO public.guard_uirs (id, photo_url, photo_urls) VALUES (9001, ${q(url(blk(1)))}, ${arr([url(blk(2)), url(blk(3))])});
${retire([blk(1), blk(2)])}
${asAuth(1)}
-- timestamp-only / note-only edits: the trigger does not even fire
UPDATE public.guard_uirs SET updated_at = now() + interval '1 hour', note = 'edited' WHERE id = 9001;
-- same value written back to a registry column: unchanged scalar, unchanged array -> no work, no refusal
UPDATE public.guard_uirs SET photo_url = ${q(url(blk(1)))} WHERE id = 9001;
UPDATE public.guard_uirs SET photo_urls = ${arr([url(blk(2)), url(blk(3))])} WHERE id = 9001;
-- an array UPDATE that KEEPS the retired element and adds a fresh one: only the new element is judged
UPDATE public.guard_uirs SET photo_urls = ${arr([url(blk(2)), url(blk(3)), url(blk(33))])} WHERE id = 9001;
-- ...but a NEW retired element is refused, and so is moving the scalar to another retired object
${refuses(`UPDATE public.guard_uirs SET photo_urls = ${arr([url(blk(2)), url(blk(1))])} WHERE id = 9001;`, 'EW410', blk(1))}
${asPostgres}
${assert(`(SELECT photo_urls FROM public.guard_uirs WHERE id = 9001) = ${arr([url(blk(2)), url(blk(3)), url(blk(33))])}`, 'the array edit must be saved')}
`

const isolationChecks = `
${claimed([O.plain])}
${asAuth(1)}
BEGIN ISOLATION LEVEL REPEATABLE READ;
${refuses(insUir(url(blk(7))), 'EW411')}
-- a row with no new reference is not affected
INSERT INTO public.guard_uirs (note) VALUES ('no photo');
COMMIT;
${asAuth(1)}
BEGIN ISOLATION LEVEL SERIALIZABLE;
${refuses(insUirArr([url(blk(8))]), 'EW411')}
COMMIT;
${asService}
BEGIN ISOLATION LEVEL REPEATABLE READ;
${refuses(`PERFORM ${claimCall([blk(9)], 'photos', RUN2)};`, 'EW411')}
COMMIT;
BEGIN ISOLATION LEVEL SERIALIZABLE;
${refuses(`PERFORM ${claimCall([blk(9)], 'photos', RUN2)};`, 'EW411')}
COMMIT;
${asPostgres}
${assert(`NOT ${hasRetirement(blk(9))}`, 'a refused claim must not leave a row')}
`

const recoveryChecks = `
-- crash 1: claimed, nothing removed yet. The sweep finds the stale claim.
${claimed([blk(1), blk(2), blk(3)])}
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('orphan', 'photos', interval '0 seconds', 100)) = 3`, 'sweep must list the three stale claims')}
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('orphan', 'photos', interval '10 minutes', 100)) = 0`, 'a fresh claim is not stale')}
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('retention', 'photos', interval '0 seconds', 100)) = 0`, 'the sweep is per purpose')}
-- crash 2: the removal happened (object gone) but finish never ran. Resume: remove again (a missing object counts as success) -> finish.
DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(blk(1))};
${asService} SELECT public.storage_retire_finish('photos', ${arr([blk(1)])}, ARRAY[false]); ${asPostgres}
${assert(`${stateOf(blk(1))} = 'removed'`, 'a claim whose object is already gone must finish as removed')}
${assert(`(SELECT removed_at IS NOT NULL FROM public.storage_retirements WHERE name = ${q(blk(1))})`, 'removed_at must be set')}
-- crash 3: after finish. The sweep no longer lists it; a second finish is a no-op (no double marking).
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('orphan', 'photos', interval '0 seconds', 100) WHERE name = ${q(blk(1))}) = 0`, 'a finished claim must leave the sweep')}
${asService}
DO $x$ DECLARE n int; BEGIN n := public.storage_retire_finish('photos', ${arr([blk(1)])}, ARRAY[true]); IF n <> 0 THEN RAISE EXCEPTION 'second finish touched % rows', n; END IF; END $x$;
${asPostgres}
${assert(`(SELECT removed_at FROM public.storage_retirements WHERE name = ${q(blk(1))}) IS NOT NULL`, 'removed_at survives a second finish')}
-- F8: a failed removal (object still there) KEEPS the claim; it is never released
${asService} SELECT public.storage_retire_finish('photos', ${arr([blk(2)])}, ARRAY[false]); ${asPostgres}
${assert(`${stateOf(blk(2))} = 'claimed'`, 'a failed removal must keep the claim')}
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('orphan', 'photos', interval '0 seconds', 100) WHERE name = ${q(blk(2))}) = 1`, 'the kept claim must be retried by the next sweep')}
${asAuth(1)}
${refuses(insUir(url(blk(2))), 'EW410', blk(2))}
${asPostgres}
-- ...and the retry that succeeds
DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(blk(2))};
${asService} SELECT public.storage_retire_finish('photos', ${arr([blk(2)])}, ARRAY[true]); ${asPostgres}
${assert(`${stateOf(blk(2))} = 'removed'`, 'the retried removal must finish')}
-- a claimed name is not claimed twice
${asService}
DO $x$ BEGIN IF array_length(${claimCall([blk(3)], 'photos', RUN2)}, 1) IS NOT NULL THEN RAISE EXCEPTION 'a claimed name was claimed again'; END IF; END $x$;
${asPostgres}
${assert(`(SELECT run_id FROM public.storage_retirements WHERE name = ${q(blk(3))}) = '${RUN}'`, 'run_id must stay with the first claim')}
-- prune: only 'orphan' rows past 400 days; fresh rows stay
UPDATE public.storage_retirements SET removed_at = now() - interval '401 days' WHERE name = ${q(blk(1))};
${asService}
DO $x$ BEGIN IF public.storage_retire_prune(400) <> 1 THEN RAISE EXCEPTION 'prune must delete exactly the old orphan row'; END IF; END $x$;
${asPostgres}
${assert(`NOT ${hasRetirement(blk(1))} AND ${hasRetirement(blk(2))}`, 'prune removed the wrong rows')}
`

const recreateChecks = `
${claimed([blk(1)])}
DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(blk(1))};
${asService} SELECT public.storage_retire_finish('photos', ${arr([blk(1)])}, ARRAY[true]); ${asPostgres}
UPDATE public.storage_retirements SET removed_at = now() - interval '20 days' WHERE name = ${q(blk(1))};
-- the object is RE-CREATED under the retired name (an upsert upload) 9 days ago, after removed_at: eligible again
INSERT INTO storage.objects (bucket_id, name, metadata, created_at) VALUES ('photos', ${q(blk(1))}, '{"size": 5}'::jsonb, now() - interval '9 days')
  ON CONFLICT (bucket_id, name) DO UPDATE SET created_at = EXCLUDED.created_at;
-- a re-created object younger than the grace is NOT eligible
${retire([blk(2)])}
UPDATE public.storage_retirements SET removed_at = now() - interval '20 days' WHERE name = ${q(blk(2))};
UPDATE storage.objects SET created_at = now() - interval '2 days' WHERE name = ${q(blk(2))};
-- an object with a retirement row that was NOT re-created after removed_at is not eligible
${retire([blk(3)])}
UPDATE public.storage_retirements SET removed_at = now() + interval '1 day' WHERE name = ${q(blk(3))};
${asService}
DO $x$ DECLARE r text[]; BEGIN
  r := ${claimCall([blk(1), blk(2), blk(3)], 'photos', RUN2)};
  IF r IS DISTINCT FROM ARRAY[${q(blk(1))}]::text[] THEN RAISE EXCEPTION 'recreate: claimed %', r; END IF;
END $x$;
${asPostgres}
${assert(`${stateOf(blk(1))} = 'claimed' AND (SELECT run_id FROM public.storage_retirements WHERE name = ${q(blk(1))}) = '${RUN2}' AND (SELECT removed_at IS NULL FROM public.storage_retirements WHERE name = ${q(blk(1))})`, 'a re-created object must go back to claimed under the new run id')}
${assert(`(SELECT count(*) FROM public.storage_retirements WHERE name = ${q(blk(1))}) = 1`, 'no new row for a re-claim')}
`

const claimRuleChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  -- eligible: old + unreferenced. Not eligible: young (grace), referenced by an employee, referenced (encoded) by a dar array, absent, other bucket.
  r := ${claimCall([O.plain, O.young, O.keep, O.space, 'blk/missing.jpg', MD.look])};
  IF r IS DISTINCT FROM ARRAY[${q(O.plain)}]::text[] THEN RAISE EXCEPTION 'claim rules: claimed %', r; END IF;
END $x$;
-- the reference is also found through the bare key / array / raw forms a writer might use
INSERT INTO public.employees (photo_url) VALUES (${q(O.pctLook)});
INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([url(O.th5)])});
DO $x$ DECLARE r text[]; BEGIN
  r := ${claimCall([O.pctLook, O.th5, O.pct], 'photos', RUN2)};
  IF r IS DISTINCT FROM ARRAY[${q(O.pct)}]::text[] THEN RAISE EXCEPTION 'claim rules 2: claimed %', r; END IF;
END $x$;
-- more than 100 names in one call, and the retention purpose, are refused; duplicates are folded
${refuses(`PERFORM public.storage_retire_claim('photos', (SELECT array_agg('blk/x' || g || '.jpg') FROM generate_series(1, 101) g), 'orphan', '${RUN}');`, '54000')}
${refuses(`PERFORM public.storage_retire_claim('photos', ${arr([blk(1)])}, 'retention', '${RUN}');`, '0A000')}
DO $x$ DECLARE r text[]; BEGIN
  r := public.storage_retire_claim('photos', ${arr([blk(1), blk(1), blk(1)])}, 'orphan', '${RUN}');
  IF r IS DISTINCT FROM ARRAY[${q(blk(1))}]::text[] THEN RAISE EXCEPTION 'duplicates: claimed %', r; END IF;
END $x$;
${asPostgres}
${assert(`(SELECT count(*) FROM public.storage_retirements) = 3`, 'exactly three claims expected')}
${assert(`(SELECT bool_and(purpose = 'orphan' AND claimed_at IS NOT NULL) FROM public.storage_retirements)`, 'claim rows carry the purpose and time')}
`

const thumbChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  -- F5: a thumbnail alone, with its original still in storage and unclaimed, is NOT claimed
  r := ${claimCall([O.th1t])};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'thumb claimed without its original: %', r; END IF;
  -- original + thumb in ONE call: both
  r := ${claimCall([O.th1, O.th1t], 'photos', RUN2)};
  IF r IS DISTINCT FROM ARRAY[${q(O.th1)}, ${q(O.th1t)}]::text[] THEN RAISE EXCEPTION 'pair claimed %', r; END IF;
  -- a thumbnail whose original is already absent: claimable alone
  r := ${claimCall([O.th3t])};
  IF r IS DISTINCT FROM ARRAY[${q(O.th3t)}]::text[] THEN RAISE EXCEPTION 'orphan thumb claimed %', r; END IF;
  -- original referenced -> the pair is protected (a thumbnail is referenced iff its original is)
  r := ${claimCall([O.th4, O.th4t])};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'referenced pair claimed %', r; END IF;
  -- original alone (no thumb in storage): fine
  r := ${claimCall([O.th5])};
  IF r IS DISTINCT FROM ARRAY[${q(O.th5)}]::text[] THEN RAISE EXCEPTION 'lone original claimed %', r; END IF;
END $x$;
-- storage_refs_among: the thumb rule itself
DO $x$ BEGIN
  IF (SELECT array_agg(x ORDER BY x) FROM public.storage_refs_among('photos', ${arr([O.th4, O.th4t, O.th2, O.th2t])}) x) IS DISTINCT FROM ARRAY[${q(O.th4)}, ${q(O.th4t)}]::text[]
  THEN RAISE EXCEPTION 'refs_among thumb rule'; END IF;
END $x$;
${asPostgres}
`

// F2: every sound-off table degrades; the AFTER-INSERT (DTR) work still runs
const degradeChecks = `
${claimed([blk(1), blk(2), blk(3)])}
${SO.map(({ t, who }, i) => {
  const roleSql = t === 'deployment_soundoffs' ? asService : asAuth(who)
  return `${roleSql}
INSERT INTO public.${t} (photo_url) VALUES (${q(url(blk(1 + i)))});
${asPostgres}
${assert(`(SELECT count(*) = 1 AND bool_and(photo_url = ${q(url(blk(1 + i)))} AND photo_lost_at IS NOT NULL AND photo_lost_reason = '${RET}') FROM public.${t})`, `${t}: a retired photo must keep the row and stamp the marker`)}
${assert(`(SELECT count(*) FROM public.dtr_stub WHERE soundoff_table = '${t}') = 1`, `${t}: the DTR work must still run`)}`
}).join('\n')}
-- an UPDATE that moves photo_url to a retired object degrades too (guard); the row keeps its URL
${asAuth(11)}
INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(url(blk(10)))});
UPDATE public.guard_soundoffs SET photo_url = ${q(url(blk(3)))} WHERE photo_url = ${q(url(blk(10)))};
${asPostgres}
${assert(`(SELECT photo_lost_reason FROM public.guard_soundoffs WHERE photo_url = ${q(url(blk(3)))}) = '${RET}'`, 'an UPDATE to a retired photo must stamp the marker')}
-- a non-retired photo leaves the marker NULL; a document table still REFUSES (the degrade is sound-off only)
${asAuth(11)}
INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(url(blk(11)))});
${refuses(insUir(url(blk(1))), 'EW410')}
${asPostgres}
${assert(`(SELECT photo_lost_at IS NULL AND photo_lost_reason IS NULL FROM public.guard_soundoffs WHERE photo_url = ${q(url(blk(11)))})`, 'a fresh photo must not be marked')}
`

const forgeryChecks = `
${claimed([blk(1)])}
${SO.map(({ t, who }) => `
-- ${t}: authenticated actor ${who}
INSERT INTO public.${t} (id, photo_url) VALUES (${who}00, ${q(url(blk(20 + who)))});
${asAuth(who)}
${refuses(`INSERT INTO public.${t} (photo_url, photo_lost_at, photo_lost_reason) VALUES (${q(url(blk(25)))}, now(), 'retention');`, '42501')}
${refuses(`INSERT INTO public.${t} (photo_url, photo_lost_at) VALUES (${q(url(blk(25)))}, now());`, '42501')}
${refuses(`INSERT INTO public.${t} (photo_url, photo_lost_at, photo_lost_reason) VALUES (${q(url(blk(25)))}, now(), '${RET}');`, '42501')}
${refuses(`UPDATE public.${t} SET photo_lost_at = now() WHERE id = ${who}00;`, '42501')}
${refuses(`UPDATE public.${t} SET photo_lost_reason = 'retention' WHERE id = ${who}00;`, '42501')}
${refuses(`UPDATE public.${t} SET photo_lost_at = now(), photo_lost_reason = '${RET}' WHERE id = ${who}00;`, '42501')}
-- an unrelated edit of a row is fine
UPDATE public.${t} SET photo_url = ${q(url(blk(26)))} WHERE id = ${who}00;
${asPostgres}
${assert(`(SELECT photo_lost_at IS NULL AND photo_lost_reason IS NULL FROM public.${t} WHERE id = ${who}00)`, `${t}: the forgery must leave the row clean`)}
-- the system (service role / postgres) may stamp any reason; a stamped row can then not be cleared by a session
UPDATE public.${t} SET photo_lost_at = now(), photo_lost_reason = 'retention' WHERE id = ${who}00;
${asService} UPDATE public.${t} SET photo_lost_reason = '${RET}' WHERE id = ${who}00; ${asPostgres}
${asAuth(who)}
${refuses(`UPDATE public.${t} SET photo_lost_at = NULL, photo_lost_reason = NULL WHERE id = ${who}00;`, '42501')}
${asPostgres}
${assert(`(SELECT photo_lost_reason = '${RET}' FROM public.${t} WHERE id = ${who}00)`, `${t}: a session must not clear the marker`)}`).join('\n')}
-- the forged-but-retired case: an admitted authenticated write (a retirement row exists for the row's reference) is the degrade path itself
${asAuth(11)}
INSERT INTO public.guard_soundoffs (id, photo_url) VALUES (1199, ${q(url(blk(1)))});
${asPostgres}
${assert(`(SELECT photo_lost_reason = '${RET}' FROM public.guard_soundoffs WHERE id = 1199)`, 'the admitted retired_before_save write must land')}
`

const bulk20k = `
${asAuth(1)}
BEGIN;
INSERT INTO public.guard_uirs (photo_url) SELECT ${q(BASE + 'bulk/r')} || g || '.jpg' FROM generate_series(1, 20000) g;
COMMIT;
BEGIN;
INSERT INTO public.guard_uirs (photo_urls) SELECT array_agg(${q(BASE + 'bulkarr/r')} || g || '.jpg') FROM generate_series(1, 20000) g;
COMMIT;
${asPostgres}
${assert(`(SELECT count(*) FROM public.guard_uirs WHERE photo_url LIKE '%/bulk/r%') = 20000`, 'the 20,000-row insert must land')}
${assert(`(SELECT cardinality(photo_urls) FROM public.guard_uirs WHERE photo_urls IS NOT NULL ORDER BY cardinality(photo_urls) DESC LIMIT 1) = 20000`, 'the 20,000-element array row must land')}
`

const benchmark = `
RESET client_min_messages;
DO $b$
DECLARE
  t0 timestamptz; r int; ins_base numeric[] := '{}'; ins_trg numeric[] := '{}'; upd_base numeric[] := '{}'; upd_trg numeric[] := '{}';
  ib numeric; it numeric; ub numeric; ut numeric; ref_ins numeric; ref_upd numeric;
BEGIN
  -- warm up the code paths once
  INSERT INTO public.guard_soundoffs (photo_url) SELECT ${q(BASE + 'warm/w')} || g FROM generate_series(1, 500) g; TRUNCATE public.guard_soundoffs;
  FOR r IN 1..4 LOOP
    -- 5,000-row guard_soundoffs insert, trigger OFF then ON (alternating, the minimum of the rounds is compared)
    ALTER TABLE public.guard_soundoffs DISABLE TRIGGER a_storage_ref_not_retired;
    t0 := clock_timestamp(); INSERT INTO public.guard_soundoffs (photo_url) SELECT ${q(BASE + 'bench/b')} || r || '-' || g FROM generate_series(1, 5000) g;
    ins_base := ins_base || (extract(epoch FROM clock_timestamp() - t0) * 1000)::numeric; TRUNCATE public.guard_soundoffs;
    ALTER TABLE public.guard_soundoffs ENABLE TRIGGER a_storage_ref_not_retired;
    t0 := clock_timestamp(); INSERT INTO public.guard_soundoffs (photo_url) SELECT ${q(BASE + 'bench/b')} || r || '-' || g FROM generate_series(1, 5000) g;
    ins_trg := ins_trg || (extract(epoch FROM clock_timestamp() - t0) * 1000)::numeric; TRUNCATE public.guard_soundoffs;
    -- 1,000-row bulk UPDATE of a 10-element array column
    ALTER TABLE public.guard_uirs DISABLE TRIGGER a_storage_ref_not_retired;
    INSERT INTO public.guard_uirs (id, photo_urls) SELECT 100000 + g, (SELECT array_agg(${q(BASE + 'u/')} || r || '-' || g || '-a' || e) FROM generate_series(1, 10) e) FROM generate_series(1, 1000) g;
    t0 := clock_timestamp(); UPDATE public.guard_uirs SET photo_urls = (SELECT array_agg(${q(BASE + 'u/')} || r || '-' || id || '-b' || e) FROM generate_series(1, 10) e) WHERE id > 100000;
    upd_base := upd_base || (extract(epoch FROM clock_timestamp() - t0) * 1000)::numeric;
    ALTER TABLE public.guard_uirs ENABLE TRIGGER a_storage_ref_not_retired;
    t0 := clock_timestamp(); UPDATE public.guard_uirs SET photo_urls = (SELECT array_agg(${q(BASE + 'u/')} || r || '-' || id || '-c' || e) FROM generate_series(1, 10) e) WHERE id > 100000;
    upd_trg := upd_trg || (extract(epoch FROM clock_timestamp() - t0) * 1000)::numeric;
    DELETE FROM public.guard_uirs WHERE id > 100000;
  END LOOP;
  SELECT min(x) INTO ib FROM unnest(ins_base) x; SELECT min(x) INTO it FROM unnest(ins_trg) x;
  SELECT min(x) INTO ub FROM unnest(upd_base) x; SELECT min(x) INTO ut FROM unnest(upd_trg) x;
  ref_ins := (it - ib) / 5000; ref_upd := (ut - ub) / 1000;
  RAISE NOTICE 'BENCH insert 5000 guard_soundoffs: % ms without trigger, % ms with (+% pct, +% ms/row); bulk update 1000 rows x 10-element array: % ms without, % ms with (+% pct, +% ms/row)',
    round(ib, 1), round(it, 1), round(100 * (it - ib) / ib), round(ref_ins, 3), round(ub, 1), round(ut, 1), round(100 * (ut - ub) / ub), round(ref_upd, 3);
  IF ref_ins >= 2 OR ref_upd >= 2 THEN RAISE EXCEPTION 'benchmark: the trigger adds >= 2 ms per row (insert % ms, update % ms)', round(ref_ins, 3), round(ref_upd, 3); END IF;
END $b$;
`

const registryChecks = `
${assert(`(SELECT count(*) FROM public.storage_reference_arms()) = 46`, 'registry must hold the 46 arms')}
${assert(`(SELECT array_agg(a.tbl || '.' || a.col || '.' || a.kind ORDER BY a.tbl, a.col) FROM public.storage_reference_arms() a)
          = (SELECT array_agg(v.t || '.' || v.c || '.' || v.k ORDER BY v.t, v.c) FROM (VALUES ${expectedArms}) AS v(t, c, k))`, 'registry differs from the arms of get_orphan_storage_paths')}
${assert(`(SELECT bucket FROM public.storage_reference_arms() WHERE tbl = 'sa_critical_incidents' AND col = 'video_urls') = 'videos'
          AND (SELECT count(*) FROM public.storage_reference_arms() WHERE bucket <> 'photos') = 1`, 'only video_urls may carry bucket videos')}
${assert(`(SELECT count(DISTINCT tbl) FROM public.storage_reference_arms()) = (SELECT count(*) FROM pg_trigger WHERE tgname = 'a_storage_ref_not_retired' AND tgenabled = 'O')`, 'every registry table needs exactly one barrier trigger')}
-- each trigger carries exactly its table's registry columns (TG_ARGV triples) and fires on INSERT and UPDATE OF those columns
${assert(`NOT EXISTS (
    SELECT 1 FROM public.storage_reference_arms() a
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_trigger t
        WHERE t.tgname = 'a_storage_ref_not_retired' AND t.tgrelid = ('public.' || a.tbl)::regclass
          AND t.tgtype & 4 = 4 AND t.tgtype & 16 = 16 AND t.tgtype & 2 = 2 AND t.tgtype & 1 = 1
          AND a.col = ANY (ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = t.tgrelid AND attnum = ANY (t.tgattr::int2[])))
          AND position(a.col || '\\000' || a.kind || '\\000' || a.bucket IN encode(t.tgargs, 'escape')) > 0))`, 'a registry column is not covered by its trigger')}
-- the barrier sorts FIRST among the BEFORE INSERT row triggers of the sound-off tables, and the marker trigger after it
${assert(`(SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.guard_soundoffs'::regclass AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & 4 = 4 ORDER BY tgname COLLATE "C" LIMIT 1) = 'a_storage_ref_not_retired'`, 'the barrier must fire first')}
${assert(`(SELECT array_agg(tgname ORDER BY tgname COLLATE "C") FROM pg_trigger WHERE tgrelid = 'public.sa_soundoffs'::regclass AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & 4 = 4)
          = ARRAY['a_storage_ref_not_retired', 'b_soundoff_retention_marker']::name[]`, 'barrier then marker trigger expected on sa_soundoffs')}
-- columns
${assert(`(SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs') AND column_name IN ('photo_lost_at', 'photo_lost_reason')) = 6`, 'photo_lost_at and photo_lost_reason on all three sound-off tables')}
${assert(`(SELECT count(*) FROM pg_constraint WHERE conname IN ('guard_soundoffs_photo_lost_reason_check', 'sa_soundoffs_photo_lost_reason_check', 'deployment_soundoffs_photo_lost_reason_check')) = 3`, 'reason CHECK constraints')}
${assert(`(SELECT bool_and(provolatile = 'v') FROM pg_proc WHERE oid IN ('public.enforce_storage_ref_not_retired()'::regprocedure, 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure))`, 'barrier and claim must be VOLATILE')}
${assert(`(SELECT bool_and(prosecdef AND proconfig::text LIKE '%search_path=public, pg_temp%') FROM pg_proc WHERE oid IN ('public.enforce_storage_ref_not_retired()'::regprocedure, 'public.enforce_soundoff_retention_marker()'::regprocedure, 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure, 'public.storage_retire_finish(text,text[],boolean[])'::regprocedure, 'public.storage_refs_among(text,text[])'::regprocedure))`, 'definer functions must pin search_path')}
-- storage_ref_candidates semantics
${assert(`(SELECT array_agg(bucket_id || ':' || name ORDER BY (bucket_id || ':' || name) COLLATE "C") FROM public.storage_ref_candidates(${q(BASE + 'a/b%20c.jpg')}, 'photos')) = ARRAY['photos:a/b c.jpg', 'photos:a/b%20c.jpg']::text[]`, 'candidates: url -> raw + decoded')}
${assert(`(SELECT array_agg(bucket_id || ':' || name ORDER BY (bucket_id || ':' || name) COLLATE "C") FROM public.storage_ref_candidates('movement-documents/k/a%41.jpg', 'photos')) = ARRAY['movement-documents:k/a%41.jpg']::text[]`, 'candidates: movement-documents is raw only')}
${assert(`(SELECT array_agg(bucket_id || ':' || name ORDER BY (bucket_id || ':' || name) COLLATE "C") FROM public.storage_ref_candidates('a/plain.jpg', 'photos')) = ARRAY['photos:a/plain.jpg']::text[]`, 'candidates: bare key -> one candidate')}
${assert(`(SELECT array_agg(bucket_id || ':' || name ORDER BY (bucket_id || ':' || name) COLLATE "C") FROM public.storage_ref_candidates('http://h/storage/v1/object/public/videos/v%2F1.mp4', 'photos')) = ARRAY['videos:v%2F1.mp4', 'videos:v/1.mp4']::text[]`, 'candidates: the URL names its own bucket')}
${assert(`(SELECT count(*) FROM public.storage_ref_candidates(NULL, 'photos')) = 0`, 'candidates: NULL -> nothing')}
${assert(`public.storage_ref_lock_slot('photos', 'x') BETWEEN 0 AND 1023 AND (SELECT max(public.storage_ref_lock_slot('photos', g::text)) <= 1023 AND min(public.storage_ref_lock_slot('photos', g::text)) >= 0 FROM generate_series(1, 5000) g)`, 'lock slots must stay within 0..1023')}
`

const grantChecks = `
${assert(`NOT has_table_privilege('anon', 'public.storage_retirements', 'SELECT') AND NOT has_table_privilege('authenticated', 'public.storage_retirements', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.storage_retirements', 'INSERT') AND NOT has_table_privilege('authenticated', 'public.storage_retirements', 'UPDATE')
          AND NOT has_table_privilege('authenticated', 'public.storage_retirements', 'DELETE') AND has_table_privilege('service_role', 'public.storage_retirements', 'SELECT')
          AND has_table_privilege('service_role', 'public.storage_retirements', 'DELETE')`, 'storage_retirements grants')}
${assert(`(SELECT relrowsecurity FROM pg_class WHERE oid = 'public.storage_retirements'::regclass) AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'storage_retirements')`, 'RLS on, no policy')}
${['storage_retire_claim(text,text[],text,uuid)', 'storage_retire_finish(text,text[],boolean[])', 'storage_retire_stale_claims(text,text,interval,integer)', 'storage_retire_prune(integer)',
   'storage_refs_among(text,text[])', 'storage_ref_candidates(text,text)', 'storage_reference_arms()', 'storage_ref_lock_slot(text,text)', 'enforce_storage_ref_not_retired()', 'enforce_soundoff_retention_marker()']
  .map((f) => assert(`NOT has_function_privilege('anon', 'public.${f}', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.${f}', 'EXECUTE')`, `${f.split('(')[0]} open to a session role`)).join('\n')}
${assert(`has_function_privilege('service_role', 'public.storage_retire_claim(text,text[],text,uuid)', 'EXECUTE')`, 'service_role must run the claim')}
-- a session role can neither claim nor read the ledger nor call the lookups
${asAuth(1)}
${refuses(`PERFORM ${claimCall([blk(1)])};`, '42501')}
${refuses(`PERFORM count(*) FROM public.storage_retirements;`, '42501')}
${refuses(`PERFORM * FROM public.storage_refs_among('photos', ${arr([blk(1)])});`, '42501')}
${asPostgres}
${asAuth(1)} RESET ROLE; SET ROLE anon;
${refuses(`PERFORM ${claimCall([blk(1)])};`, '42501')}
${asPostgres}
`

// ---- #2193 checks (each passes on the real migration; the controls below break the rule it pins) ----------------------------------
const VID = 'http://127.0.0.1:54321/storage/v1/object/public/videos/'

// item 21: finish moves only 'claimed' rows, and a NULL "removed" flag counts as false
const finishStateChecks = `
${claimed([blk(1)])}
${asService}
DO $x$ DECLARE n int; BEGIN
  n := public.storage_retire_finish('photos', ${arr([blk(1)])}, ARRAY[NULL]::boolean[]);
  IF n <> 0 THEN RAISE EXCEPTION '#2193 item 21: a NULL removed flag must count as false (finished % rows)', n; END IF;
END $x$;
${asPostgres}
${assert(`${stateOf(blk(1))} = 'claimed'`, '#2193 item 21: a NULL removed flag must keep the claim')}
${retire([blk(2)])}
${retire([blk(3)], 'photos', 'marked')}
UPDATE public.storage_retirements SET removed_at = now() - interval '5 days' WHERE name IN (${q(blk(2))}, ${q(blk(3))});
${asService}
DO $x$ DECLARE n int; BEGIN
  n := public.storage_retire_finish('photos', ${arr([blk(2), blk(3)])}, ARRAY[true, true]);
  IF n <> 0 THEN RAISE EXCEPTION '#2193 item 21: finish moved % rows that were not claimed', n; END IF;
END $x$;
${asPostgres}
${assert(`${stateOf(blk(3))} = 'marked'`, '#2193 item 21: a marked row must stay marked')}
${assert(`(SELECT removed_at < now() - interval '4 days' FROM public.storage_retirements WHERE name = ${q(blk(2))})`, '#2193 item 21: a removed row must keep its removed_at')}
`

// item 23: prune = orphan purpose, removed state, GREATEST(p_days, 30) floor, 400-day default
const pruneRow = (name, purpose, state, days) => `(${q('photos')}, ${q(name)}, '${purpose}', '${state}', '${RUN}', now() - interval '${days} days')`
const pruneChecks = `
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES
  ${pruneRow('prune/a.jpg', 'orphan', 'removed', 450)},
  ${pruneRow('prune/b.jpg', 'retention', 'removed', 450)},
  ${pruneRow('prune/c.jpg', 'orphan', 'marked', 450)},
  ${pruneRow('prune/d.jpg', 'orphan', 'removed', 300)},
  ${pruneRow('prune/e.jpg', 'orphan', 'removed', 20)},
  ${pruneRow('prune/f.jpg', 'orphan', 'removed', 40)};
${asService} SELECT public.storage_retire_prune(); ${asPostgres}
${assert(`NOT ${hasRetirement('prune/a.jpg')}`, '#2193 item 23: an old orphan removed row must be pruned')}
${assert(hasRetirement('prune/b.jpg'), '#2193 item 23: a retention row must never be pruned')}
${assert(hasRetirement('prune/c.jpg'), '#2193 item 23: only removed rows are pruned (a marked row stays)')}
${assert(`${hasRetirement('prune/d.jpg')} AND ${hasRetirement('prune/f.jpg')}`, '#2193 item 23: the default window is 400 days')}
${asService} SELECT public.storage_retire_prune(NULL); ${asPostgres}
${assert(`${hasRetirement('prune/d.jpg')} AND ${hasRetirement('prune/f.jpg')}`, '#2193 item 23: a NULL window means 400 days')}
${asService} SELECT public.storage_retire_prune(1); ${asPostgres}
${assert(hasRetirement('prune/e.jpg'), '#2193 item 23: the 30-day floor must protect a 20-day-old row from prune(1)')}
${assert(`NOT ${hasRetirement('prune/d.jpg')} AND NOT ${hasRetirement('prune/f.jpg')}`, '#2193 item 23: prune(1) still removes rows older than the 30-day floor')}
`

// item 26: the bucket of a reference = the bucket its URL names, else the column's registry bucket (a bare key)
const bucketChecks = `
${retire(['v/clip1.mp4'], 'videos')}
${retire([blk(1)])}
${asAuth(1)}
${refuses(`INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([VID + 'v/clip1.mp4'])});`, 'EW410', 'videos/v/clip1.mp4')}
-- a bare key takes the COLUMN's bucket (video_urls = videos, not photos)
${refuses(`INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr(['v/clip1.mp4'])});`, 'EW410', 'videos/v/clip1.mp4')}
-- a URL names its own bucket whatever the column holds: a videos URL in a photo column, a photos URL in the videos column
${refuses(insUir(VID + 'v/clip1.mp4'), 'EW410', 'videos/v/clip1.mp4')}
${refuses(`INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr([url(blk(1))])});`, 'EW410', `photos/${blk(1)}`)}
${asPostgres}
`

// item 27: the marker trigger's pass-through branches (system writer, ordinary insert, untouched marker columns)
const markerSystemChecks = `
INSERT INTO public.guard_soundoffs (id, photo_url) VALUES (7701, ${q(url(blk(40)))});
UPDATE public.guard_soundoffs SET photo_lost_at = now(), photo_lost_reason = 'retention' WHERE id = 7701;
${asService}
INSERT INTO public.guard_soundoffs (id, photo_url, photo_lost_at, photo_lost_reason) VALUES (7702, ${q(url(blk(41)))}, now(), 'retention');
UPDATE public.guard_soundoffs SET photo_lost_reason = '${RET}' WHERE id = 7702;
${asPostgres}
${assert(`(SELECT count(*) FROM public.guard_soundoffs WHERE id IN (7701, 7702) AND photo_lost_at IS NOT NULL) = 2`, '#2193 item 27: a system writer must be able to stamp the marker')}
`
const markerInsertChecks = `
${asAuth(11)}
INSERT INTO public.guard_soundoffs (id, photo_url) VALUES (7711, ${q(url(blk(42)))});
${asPostgres}
${assert(`(SELECT photo_lost_at IS NULL AND photo_lost_reason IS NULL FROM public.guard_soundoffs WHERE id = 7711)`, '#2193 item 27: an ordinary authenticated insert (no marker) must land unmarked')}
`
const markerUnchangedChecks = `
INSERT INTO public.guard_soundoffs (id, photo_url) VALUES (7721, ${q(url(blk(43)))}), (7722, ${q(url(blk(44)))});
UPDATE public.guard_soundoffs SET photo_lost_at = now(), photo_lost_reason = 'retention' WHERE id = 7722;
${asAuth(11)}
-- the marker columns are untouched: a session may edit the row (clean row and an already-stamped row alike)
UPDATE public.guard_soundoffs SET photo_url = ${q(url(blk(45)))} WHERE id = 7721;
UPDATE public.guard_soundoffs SET photo_url = ${q(url(blk(46)))} WHERE id = 7722;
${asPostgres}
${assert(`(SELECT photo_url = ${q(url(blk(46)))} AND photo_lost_reason = 'retention' FROM public.guard_soundoffs WHERE id = 7722)`, '#2193 item 27: an edit that leaves the marker alone must land and keep the marker')}
`

// item 28: the photo_lost_reason CHECK on each of the three tables (inserted as the system, so only the CHECK can refuse)
const reasonCheckChecks = `
${SO.map(({ t }, i) => `
DO $x$ BEGIN
  INSERT INTO public.${t} (photo_url, photo_lost_at, photo_lost_reason) VALUES (${q(url(blk(47)))}, now(), 'bogus');
  RAISE EXCEPTION '#2193 item 28: ${t} accepted an illegal photo_lost_reason';
EXCEPTION WHEN check_violation THEN NULL; END $x$;
INSERT INTO public.${t} (id, photo_url, photo_lost_at, photo_lost_reason) VALUES (${8800 + i}1, ${q(url(blk(48)))}, now(), 'retention'), (${8800 + i}2, ${q(url(blk(49)))}, now(), '${RET}');
${assert(`(SELECT count(*) FROM public.${t} WHERE id IN (${8800 + i}1, ${8800 + i}2)) = 2 AND NOT EXISTS (SELECT 1 FROM public.${t} WHERE photo_lost_reason = 'bogus')`, `#2193 item 28: ${t}: the two legal reasons must be accepted`)}`).join('\n')}
`

// item 29: the F2 degrade, one sound-off table at a time (degradeChecks only covers all three at once)
const degradeOneChecks = (t, who) => `
${claimed([blk(1)])}
${t === 'deployment_soundoffs' ? asService : asAuth(who)}
DO $x$ BEGIN
  INSERT INTO public.${t} (photo_url) VALUES (${q(url(blk(1)))});
EXCEPTION WHEN SQLSTATE 'EW410' THEN RAISE EXCEPTION '#2193 item 29: ${t} refused a retired photo instead of degrading it'; END $x$;
${asPostgres}
${assert(`(SELECT count(*) = 1 AND bool_and(photo_lost_at IS NOT NULL AND photo_lost_reason = '${RET}') FROM public.${t})`, `#2193 item 29: ${t}: a retired photo must keep the row and stamp the marker`)}
`

// item 31: the one function the existing grantChecks list leaves out
const lockNsGrantCheck = assert(`NOT has_function_privilege('anon', 'public.storage_ref_lock_ns()', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.storage_ref_lock_ns()', 'EXECUTE')`, 'storage_ref_lock_ns open to a session role')
const GRANT_FNS = ['storage_retire_finish(text,text[],boolean[])', 'storage_retire_stale_claims(text,text,interval,integer)', 'storage_retire_prune(integer)',
  'storage_refs_among(text,text[])', 'storage_ref_candidates(text,text)', 'storage_reference_arms()', 'storage_ref_lock_slot(text,text)', 'enforce_storage_ref_not_retired()', 'enforce_soundoff_retention_marker()']

// ---- the arms ----------------------------------------------------------------------------------------------------------------------
const writerFirstCheck = (X) => `${outcome('s2', '')}
${assert(`NOT ${hasRetirement(X)}`, 'race: the claim must have skipped a name a writer holds')}`
const claimFirstCheck = (X) => `${outcome('s1', X)}
${assert(`${hasRetirement(X, 'photos', 'claimed')}`, 'race: the claim must have been recorded')}`

const UIR_X = blk(1)
export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful =============================================================================================================
    {
      name: 'pre-fix: a reference to an object the cleanup already removed is saved silently (today\'s bug: a dead photo link)',
      payload: '',
      check: `DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ${q(O.plain)};
        ${asAuth(1)} ${insUir(url(O.plain))} ${asPostgres}
        ${assert(uirHas(url(O.plain)), 'the dead link was not saved')}`,
      expect: 'pass',
    },
    // ===== the protocol =================================================================================================================
    { name: 'claim first: authenticated + service_role writers, scalar + array columns, every document table, refused with EW410 (path in DETAIL); fresh refs fine', check: claimFirstChecks, expect: 'pass' },
    { name: 'encoded vs raw: an encoded or raw URL / bare key to a retired object is refused; a literal %41 name matches raw and its encoded form', check: encodedRawChecks, expect: 'pass' },
    { name: 'movement-documents/<k> is matched RAW only (literal %41 key): the raw reference is refused, a decoded lookalike is not protected nor refused', check: movementDocChecks, expect: 'pass' },
    { name: 'reference after removal: the row stays (removed) and a later reference, authenticated or service role, is still refused', check: afterRemovalChecks, expect: 'pass' },
    { name: 'timestamp-only and unchanged-reference updates are unaffected; only NEW array elements / a changed scalar are judged', check: unchangedChecks, expect: 'pass' },
    { name: 'EW411: REPEATABLE READ / SERIALIZABLE writers and claims are refused outright (fail closed)', check: isolationChecks, expect: 'pass' },
    { name: 'crash resume: claimed-not-removed, removed-not-finished, finished (no double marking); failed removal keeps the claim (F8); prune', check: recoveryChecks, expect: 'pass' },
    { name: 'F4: an object re-created under a retired name is claimable again (same row, new run id); too young / not re-created is not', check: recreateChecks, expect: 'pass' },
    { name: 'claim rules: grace, referenced (raw, encoded, array), absent, other bucket, 100-name cap, retention refused, duplicates folded', check: claimRuleChecks, expect: 'pass' },
    { name: 'F5: thumbnail pairing (alone-with-original refused, pair claimed, orphan thumb claimed, referenced pair protected) + the refs_among thumb rule', check: thumbChecks, expect: 'pass' },
    { name: 'F2: a retired photo on guard / SA / deployment sound-offs degrades to retired_before_save, the row and the DTR work still land; documents still refuse', check: degradeChecks, expect: 'pass' },
    { name: 'marker forgery: no authenticated actor sets, changes or clears photo_lost_at / photo_lost_reason on any sound-off table; system writers may', check: forgeryChecks, expect: 'pass' },
    { name: 'F1: a 20,000-reference single transaction (20,000 rows; one row with a 20,000-element array) succeeds', check: bulk20k, expect: 'pass' },
    { name: 'benchmark: trigger overhead on a 5,000-row insert and a 1,000-row x 10-element array update (printed; < 2 ms per row asserted)', setup: 'SET client_min_messages = warning;', check: benchmark, expect: 'pass' },
    { name: 'registry parity with get_orphan_storage_paths, trigger coverage and order, columns, function attributes, candidate semantics', check: registryChecks, expect: 'pass' },
    { name: 'grants: ledger and functions closed to anon / authenticated, service_role only; a session cannot claim or read', check: grantChecks, expect: 'pass' },
    { name: 'idempotent: the migration applies twice', payload: payload + '\n' + payload, check: claimFirstChecks, expect: 'pass' },

    // ===== the two interleavings (real concurrent sessions) =============================================================================
    {
      name: 'RACE writer first (authenticated): the writer holds the slot, the claim does NOT wait and skips the name; the reference stays and is never claimed',
      race: writerFirst(UIR_X, 'COMMIT'),
      check: `${writerFirstCheck(UIR_X)} ${assert(uirHas(url(UIR_X)), 'race: the writer reference must be saved')}
        ${asService} DO $x$ BEGIN IF array_length(${claimCall([UIR_X], 'photos', RUN2)}, 1) IS NOT NULL THEN RAISE EXCEPTION 'race: a referenced object was claimed later'; END IF; END $x$; ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'RACE writer first, writer ROLLS BACK: the claim skipped this run, the next run claims the unreferenced object',
      race: writerFirst(UIR_X, 'ROLLBACK'),
      check: `${writerFirstCheck(UIR_X)} ${assert(`NOT ${uirHas(url(UIR_X))}`, 'race: a rolled-back reference must not exist')}
        ${asService} DO $x$ BEGIN IF ${claimCall([UIR_X], 'photos', RUN2)} IS DISTINCT FROM ARRAY[${q(UIR_X)}]::text[] THEN RAISE EXCEPTION 'race: the next run must claim it'; END IF; END $x$; ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'RACE writer first (service_role writer, array column: dar_entries)',
      race: writerFirst(UIR_X, 'COMMIT', `INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([url(UIR_X)])});`, asService),
      check: `${writerFirstCheck(UIR_X)} ${assert(`EXISTS (SELECT 1 FROM public.dar_entries WHERE ${q(url(UIR_X))} = ANY (photo_urls))`, 'race: the service-role reference must be saved')}`,
      expect: 'pass',
    },
    {
      name: 'RACE claim first (authenticated writer): the writer WAITS on the advisory lock until the claim commits, then is refused EW410 and saves nothing',
      race: claimFirst(UIR_X),
      check: `${claimFirstCheck(UIR_X)} ${outcome('s2', 'EW410')} ${assert(`NOT ${uirHas(url(UIR_X))}`, 'race: the refused reference must not be saved')}`,
      expect: 'pass',
    },
    {
      name: 'RACE claim first (service_role writer, deployment arrival path shape: employees.photo_url)',
      race: claimFirst(UIR_X, `INSERT INTO public.employees (photo_url) VALUES (${q(url(UIR_X))});`, asService),
      check: `${claimFirstCheck(UIR_X)} ${outcome('s2', 'EW410')} ${assert(`NOT EXISTS (SELECT 1 FROM public.employees WHERE photo_url = ${q(url(UIR_X))})`, 'race: the refused reference must not be saved')}`,
      expect: 'pass',
    },
    {
      name: 'RACE claim first (array column, authenticated): refused EW410',
      race: claimFirst(UIR_X, insUirArr([url(blk(30)), url(UIR_X)])),
      check: `${claimFirstCheck(UIR_X)} ${outcome('s2', 'EW410')} ${assert(`NOT EXISTS (SELECT 1 FROM public.guard_uirs WHERE photo_urls IS NOT NULL)`, 'race: the refused array must not be saved')}`,
      expect: 'pass',
    },
    {
      name: 'RACE claim first (sound-off, authenticated guard): the writer waits, then SAVES with photo_lost_reason retired_before_save (F2) and the DTR work runs',
      race: claimFirst(UIR_X, `INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(url(UIR_X))});`, asAuth(11)),
      check: `${claimFirstCheck(UIR_X)} ${outcome('s2', 'NO ERROR')}
        ${assert(`(SELECT photo_lost_reason = '${RET}' AND photo_lost_at IS NOT NULL AND photo_url = ${q(url(UIR_X))} FROM public.guard_soundoffs)`, 'race: the sound-off must be saved and marked')}
        ${assert(`(SELECT count(*) FROM public.dtr_stub) = 1`, 'race: the DTR work must run')}`,
      expect: 'pass',
    },

    // ===== CONTROLS: each must go RED ===================================================================================================
    {
      name: 'CONTROL no writer lock: the writer is never blocked -> "race did not happen" and the refusal is lost',
      payload: noWriterLock,
      race: claimFirst(UIR_X),
      check: outcome('s2', 'EW410'),
      expectError: 'race did not happen',
      alsoExpect: 'race: s2 must be EW410',
    },
    {
      name: 'CONTROL no claim lock: the claim runs under a writer\'s uncommitted reference and claims the object it is saving',
      payload: noClaimLock,
      race: writerFirst(UIR_X, 'COMMIT'),
      check: writerFirstCheck(UIR_X),
      expectError: 'race: s2 must be',
    },
    {
      name: 'CONTROL no retirement lookup: a reference to a retired object is saved',
      payload: noLookup,
      check: claimFirstChecks,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL slots unbounded (% 1000000): the 20,000-reference transaction runs out of shared memory',
      payload: hugeSlots,
      check: bulk20k,
      expectError: 'out of shared memory',
    },
    {
      name: 'CONTROL no decoding of candidates: the encoded URL of a retired object slips through',
      payload: noDecode,
      check: encodedRawChecks,
      expectError: 'a referenced object must not be claimed',
    },
    {
      name: 'CONTROL movement-documents decoded: the literal %41 key is no longer raw-only',
      payload: mdDecoded,
      check: movementDocChecks,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL no isolation check on the writer',
      payload: noIsolationWriter,
      check: isolationChecks,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL no isolation check on the claim',
      payload: noIsolationClaim,
      check: `${asService} BEGIN ISOLATION LEVEL REPEATABLE READ; ${refuses(`PERFORM ${claimCall([blk(9)], 'photos', RUN2)};`, 'EW411')} COMMIT; ${asPostgres}`,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL scalar update judged although unchanged (new-only rule gone)',
      payload: noNewOnly,
      check: `INSERT INTO public.guard_uirs (id, photo_url) VALUES (9001, ${q(url(blk(1)))}); ${retire([blk(1)])}
        ${asAuth(1)} UPDATE public.guard_uirs SET photo_url = ${q(url(blk(1)))} WHERE id = 9001; ${asPostgres}`,
      expectError: 'storage_ref_retired',
    },
    {
      name: 'CONTROL array update judges kept elements (new-only rule gone for arrays)',
      payload: noNewOnlyArr,
      check: `INSERT INTO public.guard_uirs (id, photo_urls) VALUES (9001, ${arr([url(blk(2))])}); ${retire([blk(2)])}
        ${asAuth(1)} UPDATE public.guard_uirs SET photo_urls = ${arr([url(blk(2)), url(blk(33))])} WHERE id = 9001; ${asPostgres}`,
      expectError: 'storage_ref_retired',
    },
    {
      name: 'CONTROL claim ignores references',
      payload: noRefCheck,
      check: claimRuleChecks,
      expectError: 'claim rules',
    },
    {
      name: 'CONTROL claim ignores the 8-day grace',
      payload: noGrace,
      check: claimRuleChecks,
      expectError: 'claim rules',
    },
    {
      name: 'CONTROL thumbnail rule removed from the claim (a thumb is claimed without its original)',
      payload: noThumbRule,
      check: thumbChecks,
      expectError: 'thumb claimed without its original',
    },
    {
      name: 'CONTROL thumbnail rule removed from refs_among (a referenced original does not protect its thumb)',
      payload: noThumbRefd,
      check: thumbChecks,
      expectError: 'refs_among thumb rule',
    },
    {
      name: 'CONTROL finish ignores an already-gone object (crash after removal never resumes)',
      payload: finishKeepsOnlyOk,
      check: recoveryChecks,
      expectError: 'a claim whose object is already gone must finish as removed',
    },
    {
      name: 'CONTROL finish marks failed removals as removed (the claim is lost)',
      payload: finishReleases,
      check: recoveryChecks,
      expectError: 'a failed removal must keep the claim',
    },
    {
      name: 'CONTROL no re-claim of a re-created object',
      payload: noRecreate,
      check: recreateChecks,
      expectError: 'recreate: claimed',
    },
    {
      name: 'CONTROL sound-off does not degrade (the retired photo is just saved unmarked)',
      payload: noDegrade,
      check: degradeChecks,
      expectError: 'storage_ref_retired',
    },
    {
      name: 'CONTROL marker trigger not attached: an authenticated actor forges photo_lost_at',
      payload: noMarkerTrigger,
      check: forgeryChecks,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL marker trigger admits any retired_before_save (no retirement row needed)',
      payload: markerAlwaysOk,
      check: forgeryChecks,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL registry loses a column (guard_soundoffs.photo_url): parity and coverage go red',
      payload: mutate(payload, `    ('guard_soundoffs', 'photo_url', 'scalar', 'photos'),\n`, '', 'registry-column'),
      check: registryChecks,
      expectError: 'registry must hold the 46 arms',
    },
    {
      name: 'CONTROL function reopened to authenticated',
      inject: 'GRANT EXECUTE ON FUNCTION public.storage_retire_claim(text, text[], text, uuid) TO authenticated;',
      check: grantChecks,
      expectError: 'storage_retire_claim open to a session role',
    },
    {
      name: 'CONTROL ledger opened to authenticated',
      inject: 'GRANT SELECT ON public.storage_retirements TO authenticated;',
      check: grantChecks,
      expectError: 'storage_retirements grants',
    },

    // ===== #2193: new positive checks (they must pass on the real migration) ============================================================
    { name: '#2193 item 21: finish moves only claimed rows (a removed or marked row is untouched) and a NULL removed flag counts as false', check: finishStateChecks, expect: 'pass' },
    { name: '#2193 item 23: prune takes only old orphan removed rows, honours the 30-day floor and the 400-day default (also for NULL)', check: pruneChecks, expect: 'pass' },
    { name: '#2193 item 26: a URL names its own bucket; a bare key takes the column\'s bucket (videos URL / bare key on video_urls, videos URL on a photo column)', check: bucketChecks, expect: 'pass' },
    { name: '#2193 item 27: marker trigger passes system writers, ordinary inserts and edits that leave the marker alone', check: `${markerSystemChecks} ${markerInsertChecks} ${markerUnchangedChecks}`, expect: 'pass' },
    { name: '#2193 item 28: photo_lost_reason accepts retention / retired_before_save and refuses anything else on all three tables', check: reasonCheckChecks, expect: 'pass' },
    ...SO.map(({ t, who }) => ({ name: `#2193 item 29: ${t} degrades a retired photo on its own`, check: degradeOneChecks(t, who), expect: 'pass' })),

    // ===== #2193: CONTROLS (each must go RED for its own rule) ==========================================================================
    { name: 'CONTROL #2193 item 21: finish moves rows in any state (removed / marked rows are re-stamped)', payload: finishAnyState, check: finishStateChecks, expectError: '#2193 item 21: finish moved' },
    { name: 'CONTROL #2193 item 21: finish treats a NULL removed flag as true (a claim whose removal failed is lost)', payload: finishNullIsTrue, check: finishStateChecks, expectError: '#2193 item 21: a NULL removed flag must count as false' },
    { name: 'CONTROL #2193 item 23: prune deletes rows of any purpose (a retention row goes)', payload: pruneAnyPurpose, check: pruneChecks, expectError: '#2193 item 23: a retention row must never be pruned' },
    { name: 'CONTROL #2193 item 23: prune deletes rows of any state (a marked row goes)', payload: pruneAnyState, check: pruneChecks, expectError: '#2193 item 23: only removed rows are pruned' },
    { name: 'CONTROL #2193 item 23: prune has no 30-day floor (prune(1) deletes a 20-day-old row)', payload: pruneNoFloor, check: pruneChecks, expectError: '#2193 item 23: the 30-day floor' },
    { name: 'CONTROL #2193 item 23: the default window is 31 days, not 400', payload: pruneDefault31, check: pruneChecks, expectError: '#2193 item 23: the default window is 400 days' },
    { name: 'CONTROL #2193 item 23: a NULL window means 31 days, not 400', payload: pruneNullDefault31, check: pruneChecks, expectError: '#2193 item 23: a NULL window means 400 days' },
    { name: 'CONTROL #2193 item 24: the refusal carries another SQLSTATE than EW410', payload: wrongSqlstate, check: claimFirstChecks, expectError: 'storage_ref_retired' },
    { name: 'CONTROL #2193 item 24: the refusal DETAIL lacks the object name', payload: noDetail, check: claimFirstChecks, expectError: 'wrong detail' },
    { name: 'CONTROL #2193 item 26: a URL no longer names its own bucket (the column default is used)', payload: urlBucketIgnored, check: bucketChecks, expectError: 'not refused' },
    { name: 'CONTROL #2193 item 26: a bare key always means the photos bucket (a retired videos key on video_urls slips through)', payload: bareKeyAlwaysPhotos, check: bucketChecks, expectError: 'not refused' },
    { name: 'CONTROL #2193 item 27: marker trigger does not let system writers (service role / postgres) through', payload: noRoleEarlyReturn, check: markerSystemChecks, expectError: 'set by the system only' },
    { name: 'CONTROL #2193 item 27: marker trigger judges an ordinary authenticated INSERT without a marker', payload: noInsertBranch, check: markerInsertChecks, expectError: 'set by the system only' },
    { name: 'CONTROL #2193 item 27: marker trigger judges edits that leave the marker columns alone', payload: noUnchangedBranch, check: markerUnchangedChecks, expectError: 'set by the system only' },
    ...SO.map(({ t }) => ({ name: `CONTROL #2193 item 28: ${t}.photo_lost_reason CHECK removed`, payload: reasonCheckGone(t), check: reasonCheckChecks, expectError: `#2193 item 28: ${t} accepted an illegal photo_lost_reason` })),
    ...SO.map(({ t, who }) => ({ name: `CONTROL #2193 item 29: ${t} no longer degrades (it refuses, the guard cannot clock in)`, payload: degradeWithout(t), check: degradeOneChecks(t, who), expectError: `#2193 item 29: ${t} refused a retired photo` })),
    {
      name: 'CONTROL #2193 item 30: RLS switched off on the ledger',
      inject: 'ALTER TABLE public.storage_retirements DISABLE ROW LEVEL SECURITY;',
      check: grantChecks,
      expectError: 'RLS on, no policy',
    },
    {
      name: 'CONTROL #2193 item 30: a policy added on the ledger',
      inject: 'CREATE POLICY p2193 ON public.storage_retirements FOR SELECT USING (true);',
      check: grantChecks,
      expectError: 'RLS on, no policy',
    },
    {
      // the migration's own postcondition: a ledger that already carries a policy (setup runs BEFORE the payload; CREATE TABLE IF NOT EXISTS keeps it)
      name: 'CONTROL #2193 item 30: the migration\'s own $post$ block refuses a ledger that already has a policy',
      setup: `CREATE TABLE public.storage_retirements (
        bucket_id text NOT NULL, name text NOT NULL, purpose text NOT NULL CHECK (purpose IN ('orphan', 'retention')),
        state text NOT NULL CHECK (state IN ('claimed', 'removed', 'marked')), run_id uuid NOT NULL, claimed_at timestamptz NOT NULL DEFAULT now(),
        removed_at timestamptz, marked_at timestamptz, PRIMARY KEY (bucket_id, name));
        ALTER TABLE public.storage_retirements ENABLE ROW LEVEL SECURITY;
        CREATE POLICY p2193 ON public.storage_retirements FOR SELECT USING (true);`,
      check: 'SELECT 1;',
      expectError: 'storage_retirements has a policy (it must admit nobody)',
    },
    ...GRANT_FNS.map((f) => ({
      name: `CONTROL #2193 item 31: ${f.split('(')[0]} reopened to authenticated`,
      inject: `GRANT EXECUTE ON FUNCTION public.${f} TO authenticated;`,
      check: grantChecks,
      expectError: `${f.split('(')[0]} open to a session role`,
    })),
    { name: 'CONTROL #2193 item 31: storage_ref_lock_ns reopened to authenticated', inject: 'GRANT EXECUTE ON FUNCTION public.storage_ref_lock_ns() TO authenticated;', check: lockNsGrantCheck, expectError: 'storage_ref_lock_ns open to a session role' },
    { name: 'CONTROL #2193 item 31: storage_retire_prune reopened to anon', inject: 'GRANT EXECUTE ON FUNCTION public.storage_retire_prune(integer) TO anon;', check: grantChecks, expectError: 'storage_retire_prune open to a session role' },
    { name: 'CONTROL #2193 item 31: storage_retire_finish reopened to PUBLIC', inject: 'GRANT EXECUTE ON FUNCTION public.storage_retire_finish(text, text[], boolean[]) TO PUBLIC;', check: grantChecks, expectError: 'storage_retire_finish open to a session role' },
    {
      name: 'CONTROL #2193 item 32: the marker trigger sorts before the barrier (a0_ < a_): barrier-first order lost',
      payload: markerSortsFirst,
      check: registryChecks,
      expectError: 'the barrier must fire first',
    },
    {
      name: 'CONTROL #2193 item 32: a barrier trigger is disabled (tgenabled <> O)',
      inject: 'ALTER TABLE public.guard_uirs DISABLE TRIGGER a_storage_ref_not_retired;',
      check: registryChecks,
      expectError: 'every registry table needs exactly one barrier trigger',
    },
  ],
}
