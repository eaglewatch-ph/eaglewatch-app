// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20261019122200_selfie_retention (PR #1533 part C, plan rev 3 + 3.1): sound-off selfies are removed when the PHOTO is over 3 years old.
// The record stays, photo_url stays, the row gets photo_lost_at + photo_lost_reason 'retention'. Proved here against a stub world that
// already carries part R (its real migration is applied in the fixture) with the REAL storage_retire_claim replaced by the migration under test:
//   1. the pure cutoff (Manila calendar, 3-year floor, 7-day margin) at 2028-02-29 01:30 PHT and the 2031-02-28 / 2031-03-01 boundaries under
//      session TimeZone UTC and America/Los_Angeles; p_years 0 / NULL -> 3; a UTC-calendar implementation is distinguishable;
//   2. eligibility (read-only pre-filter AND the claim under the locks): an old selfie shared with a recent sound-off, protected by a recent
//      UIR / dar-array reference, protected by a newer SOFT-DELETED / VOIDED row, protected by newer object timestamps, GREATEST(sounded_off_at,
//      created_at) on deployment rows - none is claimed even when named directly; a thumbnail follows its original (a backfilled thumbnail newer
//      than the cutoff is claimed WITH the original; a lone thumbnail with its original in storage is not); the orphan purpose is unchanged;
//   3. claim, then a timestamp-only edit of the row and the object changes nothing; a NEW reference after the claim degrades a sound-off
//      (retired_before_save) and is refused EW410 on a document table (R);
//   4. crash resume: claimed -> removed -> marked, idempotent, no double marking, a legacy stamp is never overwritten, a thumbnail row never
//      marks sound-offs naming its ORIGINAL (only rows naming the thumbnail itself), a run id scopes the marking;
//   5. marker forgery stays denied for guard / SA / admin; the marker UPDATE fires no audit / DTR / provenance trigger (real trigger text);
//   6. preview content, grants (service_role only), STABLE read paths, the switch seeded OFF (and an owner's ON survives a re-apply), the cap.
// CONTROLS: the same arms with each rule broken (UTC calendar, no 3-year floor, no 7-day margin, row ages / foreign refs / object timestamps /
// soft-deleted rows ignored, claim without the predicate, thumbnail judged by its own timestamps, mark overwriting a stamp, marker trigger gone,
// function reopened to authenticated), each of which must go red.
//
// #2193 (2026-11-17) adds CONTROL arms for items 58, 60, 61, 64, 65, 66 of that issue (57, 59, 62, 63 belong to #2295's own spec). The spec was re-read
// line by line first: the items marked "A" in the issue were all asserted EXCEPT these, where the assertion was added before its control:
//   - item 64 mark() run-id scoping / "only removed rows" / second run: the existing resumeChecks asserted them only in passing, so dedicated checks
//     (markRunScopeChecks, markClaimedOnlyChecks, markIdempotentChecks) now pin each rule with its own message;
//   - item 66: the preview's `cutoff` and `objects_in_folders.oldest_object_at` were never asserted, and `ledger` only on an EMPTY ledger (so a wrong
//     key could not show): previewExtraChecks adds all three.
// Two terms are CLOSED WITH A REASON, not controlled: the `t.photo_url IS NOT NULL` term of selfie_retention_mark (#2193 item 64) and the second
// `r.state = 'removed'` of its final UPDATE. Both are redundant: storage_ref_candidates is STRICT (a NULL photo_url yields no candidate, so the EXISTS
// beside it is false anyway) and that UPDATE already selects only names the first SELECT took from removed rows; removing either changes no outcome.
// The NULL-photo row staying unstamped is still asserted (markIdempotentChecks). Each new control/check carries `#2193 item <n>` in its name or message.
import fs from 'node:fs'
import { slice, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261019122200_selfie_retention.sql'
const R_MIG = 'supabase/migrations/20261019121900_storage_retirements.sql'
const DECODE_MIG = 'supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql'
const AUDIT_MIG = 'supabase/migrations/20260430082133_soundoff_edit_reason_and_history.sql'
const SOFTDEL_MIG = 'supabase/migrations/20260702190000_guard_soundoffs_soft_delete.sql'
const SA_PROV_MIG = 'supabase/migrations/20261010100000_sa_soundoff_corrections_schema.sql'
const payload = fs.readFileSync(MIG, 'utf8')
const rPayload = fs.readFileSync(R_MIG, 'utf8')
const decodeFn = slice(DECODE_MIG, 'CREATE OR REPLACE FUNCTION public.url_percent_decode', 'GRANT EXECUTE ON FUNCTION public.url_percent_decode')
const orphanSrc = fs.readFileSync(DECODE_MIG, 'utf8')
const orphanBody = orphanSrc.slice(orphanSrc.indexOf('CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths'), orphanSrc.indexOf('-- Restate the grants'))
// the REAL snapshot function + re-derive trigger text: the side-effect proof runs against their actual WHEN / IF clauses
const snapshotFn = slice(AUDIT_MIG, 'CREATE OR REPLACE FUNCTION public.snapshot_guard_soundoff_pre_update', '$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;')
const rederiveTrg = slice(SOFTDEL_MIG, 'CREATE TRIGGER trg_rederive_dtr_after_update', 'EXECUTE FUNCTION public.rederive_dtr_from_soundoff_change();')
const provTrg = slice(SA_PROV_MIG, 'BEFORE INSERT OR UPDATE OF submitted_at, sa_id, submitted_by, created_by_correction_id', 'FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();')
for (const [what, text] of [['snapshot', snapshotFn], ['rederive', rederiveTrg], ['provenance', provTrg]]) {
  if (/photo_lost|photo_url/.test(text)) throw new Error(`${what} trigger text now mentions the photo columns: the marker UPDATE would fire it`)
}

// ---- the 46 arms -> stub tables (the three sound-off tables are built by hand below) ----------------------------------------------------
const QUOTED = `'(?:[^']|'')*'`
const cols = new Map()
for (const m of orphanBody.matchAll(new RegExp(`regexp_replace\\(\\s*([a-z_][a-z0-9_]*)\\s*,\\s*${QUOTED}\\s*,\\s*${QUOTED}\\s*\\)\\s*(?:AS\\s+[a-z_]+\\s+)?FROM\\s+public\\.([a-z_][a-z0-9_]*)`, 'gi'))) cols.set(`${m[2]}.${m[1]}`, 'text')
for (const m of orphanBody.matchAll(/unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+u\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi)) cols.set(`${m[2]}.${m[1]}`, 'text[]')
if (cols.size !== 46) throw new Error(`fixture expected 46 referenced columns, parsed ${cols.size}`)
const SO_TABLES = ['guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs']
const tables = [...new Set([...cols.keys()].map((k) => k.split('.')[0]))].filter((t) => !SO_TABLES.includes(t))
const stubs = tables.map((t) => `CREATE TABLE public.${t} (id bigserial PRIMARY KEY, note text, updated_at timestamptz NOT NULL DEFAULT now());`).join('\n')
const alters = [...cols].filter(([k]) => !SO_TABLES.includes(k.split('.')[0])).map(([k, ty]) => { const [t, c] = k.split('.'); return `ALTER TABLE public.${t} ADD COLUMN ${c} ${ty};` }).join('\n')

// A SQL expression passed through q() unquoted: the ages below are relative to the database clock, so the spec text is
// deterministic (the sql-arms cache refuses specs that read the JS clock at build time).
class Sql { constructor(text) { this.text = text } }
const q = (s) => (s instanceof Sql ? `(${s.text})` : `'${String(s).replace(/'/g, "''")}'`)
const arr = (names) => `ARRAY[${names.map(q).join(', ')}]::text[]`
const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const url = (name) => BASE + encodeURI(name)
const Y4 = new Sql("now() - interval '1461 days'")   // far older than the cutoff (3 y + 7 d)
const RECENT = new Sql("now() - interval '1 day'")    // far younger than the cutoff
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const RUN2 = '00000000-0000-0000-0000-00000000bbbb'

// ---- objects ---------------------------------------------------------------------------------------------------------------------
const N = {
  gA: 'guard-soundoffs/u/a.jpg', gAt: 'guard-soundoffs/u/a.jpg.thumb.jpg',        // eligible; its thumbnail was backfilled RECENTLY
  gB: 'guard-soundoffs/u/b.jpg', gBt: 'guard-soundoffs/u/b.jpg.thumb.jpg',        // shared with a recent SA row -> protected (and its thumb)
  gC: 'guard-soundoffs/u/c.jpg',                                                  // recent UIR reference -> protected
  gD: 'guard-soundoffs/u/d.jpg',                                                  // newer SOFT-DELETED guard row -> protected
  gE: 'guard-soundoffs/u/e.jpg',                                                  // object updated_at recent -> protected
  gF: 'guard-soundoffs/u/f.jpg',                                                  // object created_at recent (row backdated) -> protected
  gG: 'guard-soundoffs/u/g.jpg',                                                  // recent dar_entries ARRAY reference -> protected
  pct: 'guard-soundoffs/u/p%41.jpg',                                              // literal %41 name, referenced through its encoded URL -> eligible
  gone: 'guard-soundoffs/u/gone.jpg.thumb.jpg',                                   // a thumbnail whose original is already gone -> claimable alone
  sA: 'sa-soundoffs/u/a.jpg',                                                     // eligible
  dA: 'deployment-soundoffs/u/a.jpg',                                             // eligible
  dB: 'deployment-soundoffs/u/b.jpg',                                             // sounded_off_at old, created_at RECENT -> protected (GREATEST)
  dC: 'deployment-soundoffs/u/c.jpg',                                             // newer VOIDED row -> protected
  leg: 'soundoffs/my photo.jpg',                                                  // legacy flat folder, space in the name -> eligible
  out: 'incidents/u1/x.jpg',                                                      // sound-off photo OUTSIDE the retention folders -> never a candidate
  plain: 'incidents/u1/plain.jpg',                                                // an unreferenced object outside the folders (orphan purpose)
  gAt2: 'guard-soundoffs/u/h.jpg.thumb.jpg', gH: 'guard-soundoffs/u/h.jpg',       // a thumbnail whose original stays unclaimed (original recent) -> F5
}
const obj = (name, created = Y4, updated = created) => `('photos', ${q(name)}, '{"size": 1000}'::jsonb, ${q(created)}, ${q(updated)})`
const objects = [
  obj(N.gA), obj(N.gAt, RECENT), obj(N.gB), obj(N.gBt, RECENT), obj(N.gC), obj(N.gD), obj(N.gE, Y4, RECENT), obj(N.gF, RECENT), obj(N.gG), obj(N.pct),
  obj(N.gone), obj(N.sA), obj(N.dA), obj(N.dB), obj(N.dC), obj(N.leg), obj(N.out), obj(N.plain), obj(N.gH, RECENT), obj(N.gAt2, Y4),
]
const gRow = (name, age = Y4, extra = {}) => `INSERT INTO public.guard_soundoffs (photo_url, submitted_at${Object.keys(extra).map((k) => ', ' + k).join('')}) VALUES (${q(url(name))}, ${q(age)}${Object.values(extra).map((v) => ', ' + v).join('')});`
const sRow = (name, age = Y4) => `INSERT INTO public.sa_soundoffs (photo_url, submitted_at) VALUES (${q(url(name))}, ${q(age)});`
const dRow = (name, soundedOff = Y4, created = Y4, voided = null) => `INSERT INTO public.deployment_soundoffs (photo_url, sounded_off_at, created_at${voided ? ', voided_at' : ''}) VALUES (${q(url(name))}, ${q(soundedOff)}, ${q(created)}${voided ? ', ' + q(voided) : ''});`
const LEGACY_LOST = '2026-10-09T00:00:00Z'
const seed = `
${gRow(N.gA)}
${gRow(N.gA, Y4, { photo_lost_at: q(LEGACY_LOST) })}
${gRow(N.gB)}
${sRow(N.gB, RECENT)}
${gRow(N.gC)}
${gRow(N.gD)}
${gRow(N.gD, RECENT, { deleted_at: q(RECENT) })}
${gRow(N.gE)}
${gRow(N.gF)}
${gRow(N.gG)}
${gRow(N.pct)}
${gRow('guard-soundoffs/u/missing.jpg')}
${gRow(N.leg)}
${gRow(N.out)}
${gRow(N.gH)}
${sRow(N.sA)}
${dRow(N.dA)}
${dRow(N.dB, Y4, RECENT)}
${dRow(N.dC)}
${dRow(N.dC, RECENT, RECENT, RECENT)}
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(N.gC))});
INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([url(N.gG)])});
`
const ELIGIBLE = [N.gA, N.sA, N.dA, N.leg, N.pct, N.gone]         // what the pre-filter returns: originals (their thumbnails travel with them) + a retention-folder thumbnail whose original is gone (R1-B1)
const CLAIMABLE = [N.gA, N.gAt, N.sA, N.dA, N.leg, N.pct, N.gone] // what a retention claim of EVERY name below returns
const EVERYTHING = [N.gA, N.gAt, N.gB, N.gBt, N.gC, N.gD, N.gE, N.gF, N.gG, N.pct, N.gone, N.sA, N.dA, N.dB, N.dC, N.leg, N.out, N.plain]
const PROTECTED = [N.gB, N.gBt, N.gC, N.gD, N.gE, N.gF, N.gG, N.dB, N.dC]

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA storage;
CREATE TABLE storage.objects (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, bucket_id text NOT NULL, name text NOT NULL,
  metadata jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket_id, name)
);
CREATE TABLE public.app_settings (key text PRIMARY KEY, value text NOT NULL DEFAULT '');
CREATE TABLE public.notification_registry (
  source text NOT NULL, key text NOT NULL, label text NOT NULL, description text NOT NULL DEFAULT '', topic text NOT NULL, severity text NOT NULL,
  action_required boolean NOT NULL DEFAULT false, enabled boolean NOT NULL DEFAULT true, channels text[] NOT NULL DEFAULT '{in_app}', mandatory boolean NOT NULL DEFAULT true,
  audience jsonb NOT NULL DEFAULT '[]'::jsonb, route_via_registry boolean NOT NULL DEFAULT false, added_on date, PRIMARY KEY (source, key));
${stubs}
CREATE TABLE public.race_results (session text, outcome text);
CREATE TABLE public.guard_soundoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text, photo_url text, submitted_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  type text, shift text, detachment_id uuid, hours_rendered numeric, store_id uuid, edit_reason_code text, edit_reason_detail text, last_edited_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), photo_lost_at timestamptz);
CREATE TABLE public.sa_soundoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text, photo_url text, submitted_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  sa_id uuid, submitted_by uuid, created_by_correction_id uuid, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.deployment_soundoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text, photo_url text, sounded_off_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), voided_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), photo_lost_at timestamptz);
${alters}
-- side-effect stand-ins running the REAL trigger text: audit snapshot (BEFORE UPDATE), DTR re-derive (AFTER UPDATE ... WHEN), SA provenance (UPDATE OF ...)
CREATE TABLE public.guard_soundoff_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), soundoff_id uuid, audited_at timestamptz DEFAULT now(), type text, shift text,
  detachment_id uuid, hours_rendered numeric, edit_reason_code text, edit_reason_detail text, last_edited_by uuid, updated_at timestamptz);
${snapshotFn}
CREATE TRIGGER trg_snapshot_guard_soundoff_pre_update BEFORE UPDATE ON public.guard_soundoffs FOR EACH ROW EXECUTE FUNCTION public.snapshot_guard_soundoff_pre_update();
CREATE TABLE public.dtr_stub (op text, soundoff_id uuid);
CREATE FUNCTION public.rederive_dtr_from_soundoff_change() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.dtr_stub VALUES (TG_OP, NEW.id); RETURN NEW; END $f$;
${rederiveTrg}
CREATE TABLE public.prov_stub (soundoff_id uuid);
CREATE FUNCTION public.enforce_sa_soundoff_provenance() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.prov_stub VALUES (NEW.id); RETURN NEW; END $f$;
CREATE TRIGGER trg_sa_soundoff_provenance BEFORE INSERT OR UPDATE OF submitted_at, sa_id, submitted_by, created_by_correction_id ON public.sa_soundoffs FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();
CREATE TABLE public.snap (k text PRIMARY KEY, v timestamptz);
${decodeFn}
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA storage TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
-- part R, verbatim (registry, barrier trigger on every registry table, marker trigger, R's claim - replaced by the payload under test)
${rPayload}
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES
  ${objects.join(',\n  ')};
${seed}
-- the DTR / audit stand-ins start from a clean slate
TRUNCATE public.dtr_stub; TRUNCATE public.guard_soundoff_audit; TRUNCATE public.prov_stub;
`

// ---- SQL helpers -----------------------------------------------------------------------------------------------------------------
const claimRet = (names, run = RUN) => `public.storage_retire_claim('photos', ${arr(names)}, 'retention', '${run}')`
const claimOrph = (names, run = RUN) => `public.storage_retire_claim('photos', ${arr(names)}, 'orphan', '${run}')`
const sorted = (a) => [...a].sort()
const sameSet = (expr, names) => `(SELECT coalesce(array_agg(n ORDER BY n COLLATE "C"), ARRAY[]::text[]) FROM unnest(${expr}) n) = ${arr(sorted(names))}`
const refuses = (sql, code, detail) => `DO $x$ DECLARE d text; BEGIN ${sql} RAISE EXCEPTION 'not refused';
EXCEPTION WHEN SQLSTATE '${code}' THEN GET STACKED DIAGNOSTICS d = PG_EXCEPTION_DETAIL;
  ${detail ? `IF position(${q(detail)} IN d) = 0 THEN RAISE EXCEPTION 'wrong detail: %', d; END IF;` : ''} END $x$;`
const state = (name) => `(SELECT state FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ${q(name)})`
const lostOf = (table, name) => `(SELECT photo_lost_reason FROM public.${table} WHERE photo_url = ${q(url(name))} ORDER BY photo_lost_at NULLS FIRST LIMIT 1)`
const rowsLost = (table, name) => `(SELECT count(*) FROM public.${table} WHERE photo_url = ${q(url(name))} AND photo_lost_at IS NOT NULL AND photo_lost_reason = 'retention')`
const claimAll = (names = EVERYTHING, run = RUN) => `${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${claimRet(names, run)}; IF NOT (${sameSet('r', CLAIMABLE)}) THEN RAISE EXCEPTION 'retention claim: claimed %', r; END IF; END $x$;
${asPostgres}`
const finish = (names) => `${asService} SELECT public.storage_retire_finish('photos', ${arr(names)}, ARRAY[${names.map(() => 'true').join(', ')}]); ${asPostgres}
DELETE FROM storage.objects WHERE bucket_id = 'photos' AND name = ANY (${arr(names)});`
const mark = (run) => `public.selfie_retention_mark(${run ? q(run) + '::uuid' : 'NULL'})`

// ---- text mutations for the controls ---------------------------------------------------------------------------------------------
const mutate = (src, from, to, label, times = 1) => {
  const parts = src.split(from)
  if (parts.length !== times + 1) throw new Error(`control ${label}: expected ${times} occurrence(s) of: ${from.slice(0, 70)}, found ${parts.length - 1}`)
  return parts.join(to)
}
const CUT = `SELECT ((p_now AT TIME ZONE 'Asia/Manila') - make_interval(years => GREATEST(p_years, 3), days => 7)) AT TIME ZONE 'Asia/Manila'`
const utcCalendar = mutate(payload, CUT, CUT.replaceAll('Asia/Manila', 'UTC'), 'utc-calendar', 1)
const noFloor = mutate(payload, 'years => GREATEST(p_years, 3), days => 7', 'years => p_years, days => 7', 'floor')
const noMargin = mutate(payload, 'years => GREATEST(p_years, 3), days => 7', 'years => GREATEST(p_years, 3), days => 0', 'margin')
const noRowAges = mutate(payload, `     AND coalesce(ages.age, '-infinity'::timestamptz) < p_cutoff\n`, '', 'row-ages')
const noForeign = mutate(payload, `\n     AND NOT (n.base = ANY (v_foreign));`, ';', 'foreign')
const noObjectTs = mutate(payload, `   WHERE (sr.name IS NOT NULL OR GREATEST(coalesce(bo.created_at, o.created_at), coalesce(bo.updated_at, o.updated_at)) < p_cutoff)\n`, `   WHERE true\n`, 'object-ts')
// R12-B1 controls: the ledger exemption dropped from the predicate / from the pre-filter
const lateNoPredicate = mutate(payload, `   WHERE (sr.name IS NOT NULL OR GREATEST(`, `   WHERE (false OR GREATEST(`, 'late-predicate')
const lateNoPrefilter = mutate(payload, `                OR (o.name LIKE '%.thumb.jpg' AND EXISTS (SELECT 1 FROM public.storage_retirements sr\n                      WHERE sr.bucket_id = 'photos' AND sr.name = left(o.name, -10) AND sr.purpose = 'retention')))\n`, `)\n`, 'late-prefilter')
const lateAnyPurpose = mutate(payload, `AND sr.name = n.base AND sr.purpose = 'retention'`, `AND sr.name = n.base`, 'late-any-purpose')
const noSoftDeleted = mutate(payload, `SELECT g.photo_url, g.submitted_at AS age FROM public.guard_soundoffs g WHERE g.photo_url IS NOT NULL`, `SELECT g.photo_url, g.submitted_at AS age FROM public.guard_soundoffs g WHERE g.photo_url IS NOT NULL AND g.deleted_at IS NULL`, 'soft-deleted')
const noVoided = mutate(payload, `SELECT d.photo_url, GREATEST(d.sounded_off_at, d.created_at) FROM public.deployment_soundoffs d WHERE d.photo_url IS NOT NULL`, `SELECT d.photo_url, GREATEST(d.sounded_off_at, d.created_at) FROM public.deployment_soundoffs d WHERE d.photo_url IS NOT NULL AND d.voided_at IS NULL`, 'voided')
const soundedOffOnly = mutate(payload, `GREATEST(d.sounded_off_at, d.created_at) FROM public.deployment_soundoffs d`, `d.sounded_off_at FROM public.deployment_soundoffs d`, 'greatest')
const claimNoPredicate = mutate(payload, `THEN c.name = ANY (v_ok)`, `THEN true`, 'claim-predicate')
const thumbOwnTs = mutate(payload, `coalesce(bo.created_at, o.created_at), coalesce(bo.updated_at, o.updated_at)`, `o.created_at, o.updated_at`, 'thumb-own-ts', 2)
// R1-B1 controls: the pair rule dropped (an original is claimed alone) / the pre-filter back to originals only
const noPairRule = mutate(payload, `            OR b.name || '.thumb.jpg' IN (SELECT bt.name FROM base_thumbs bt))`, `            OR true)`, 'pair-rule')
const candidatesOriginalsOnly = mutate(payload, `           AND (o.name NOT LIKE '%.thumb.jpg'\n                -- a thumbnail is listed only when its original is gone (the claim's thumb branch accepts exactly those): otherwise it travels with its original\n                OR NOT EXISTS (SELECT 1 FROM storage.objects ob WHERE ob.bucket_id = 'photos' AND ob.name = left(o.name, -10)))\n`, `           AND o.name NOT LIKE '%.thumb.jpg'\n`, 'candidates-originals-only')
const thumbRefIgnoredForeign = mutate(payload, 'INTO v_part USING v_match;', 'INTO v_part USING v_bases;', 'thumb-ref-foreign')
const thumbRefIgnoredAges = mutate(payload, `c.name = ANY (v_match)\n     GROUP BY 1`, `c.name = ANY (v_bases)\n     GROUP BY 1`, 'thumb-ref-ages')
const markOriginalsOnly = mutate(payload, 'c.name = ANY (v_omatch));', 'c.name = ANY (v_orig));', 'mark-originals-only', 3)
const markOverwrites = mutate(payload, `t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL`, `t.photo_url IS NOT NULL`, 'mark-overwrite', 3)
const markThumbsToo = mutate(payload, `AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));`, `AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch || ARRAY(SELECT left(x, -10) FROM unnest(v_thumb) x)));`, 'mark-thumbs', 3)
const markNoStandaloneThumb = mutate(payload, 'UNION SELECT unnest(v_thumb)) q;', ') q;', 'mark-no-standalone-thumb')

// ---- #2193 mutations (items 58, 60, 61, 64, 66); the existing constants above are untouched -------------------------------------------
const limitIgnored = mutate(payload, 'coalesce(p_limit, 2000)', '2000', '2193-limit')
const yearsIgnored = mutate(payload, 'selfie_retention_cutoff(LEAST(coalesce(p_now, now()), now()), p_years)', 'selfie_retention_cutoff(LEAST(coalesce(p_now, now()), now()), 3)', '2193-years')
const nowUncapped = mutate(payload, 'LEAST(coalesce(p_now, now()), now())', 'coalesce(p_now, now())', '2193-now-cap')
const nowIgnored = mutate(payload, 'LEAST(coalesce(p_now, now()), now())', 'now()', '2193-now-seam')
const capKeyGone = mutate(payload, `VALUES ('storage.selfie_retention.batch_cap', '500')`, `VALUES ('storage.selfie_retention.batch_cap_x', '500')`, '2193-cap-key')
const capValueChanged = mutate(payload, `VALUES ('storage.selfie_retention.batch_cap', '500')`, `VALUES ('storage.selfie_retention.batch_cap', '5000')`, '2193-cap-value')
const switchOverwritten = mutate(payload, `ON CONFLICT (source, key) DO NOTHING;`, `ON CONFLICT (source, key) DO UPDATE SET enabled = EXCLUDED.enabled;`, '2193-switch-overwrite')
const capOverwritten = mutate(payload, `ON CONFLICT (key) DO NOTHING;`, `ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`, '2193-cap-overwrite')
const MARK_RUN = `AND (p_run_id IS NULL OR r.run_id = p_run_id)`
const markAnyRun = mutate(payload, MARK_RUN, `AND true`, '2193-mark-any-run')
const markNullRunNone = mutate(payload, MARK_RUN, `AND r.run_id = p_run_id`, '2193-mark-null-run')
const MARK_SEL = `WHERE r.purpose = 'retention' AND r.state = 'removed' AND r.bucket_id = 'photos'`
const markNotOnlyRemoved = mutate(payload, MARK_SEL, `WHERE r.purpose = 'retention' AND r.bucket_id = 'photos'`, '2193-mark-state')
const markRemarks = mutate(mutate(payload, MARK_SEL, `WHERE r.purpose = 'retention' AND r.state IN ('removed', 'marked') AND r.bucket_id = 'photos'`, '2193-remark-select'),
  `WHERE r.bucket_id = 'photos' AND r.purpose = 'retention' AND r.state = 'removed' AND r.name = ANY`, `WHERE r.bucket_id = 'photos' AND r.purpose = 'retention' AND r.state IN ('removed', 'marked') AND r.name = ANY`, '2193-remark-update')
const pvCutoff = mutate(payload, `v_cutoff timestamptz := public.selfie_retention_cutoff(now(), 3);`, `v_cutoff timestamptz := public.selfie_retention_cutoff(now(), 5);`, '2193-pv-cutoff')
const pvCount = mutate(payload, `jsonb_build_object('count', count(*), 'bytes', coalesce(sum(size_bytes), 0)) INTO v_eligible`, `jsonb_build_object('count', 0, 'bytes', coalesce(sum(size_bytes), 0)) INTO v_eligible`, '2193-pv-count')
const pvBytes = mutate(payload, `jsonb_build_object('count', count(*), 'bytes', coalesce(sum(size_bytes), 0)) INTO v_eligible`, `jsonb_build_object('count', count(*), 'bytes', coalesce(max(size_bytes), 0)) INTO v_eligible`, '2193-pv-bytes')
const pvYear = mutate(payload, `jsonb_build_object('year', y, 'count', c, 'bytes', b)`, `jsonb_build_object('year', y, 'count', c, 'bytes', c)`, '2193-pv-year')
const pvFolder = mutate(payload, `jsonb_build_object('folder', f, 'count', c, 'bytes', b)`, `jsonb_build_object('folder', f, 'count', c, 'bytes', c)`, '2193-pv-folder')
const pvForeign = mutate(payload, `jsonb_build_object(r.tbl || '.' || r.col, v_cnt)`, `jsonb_build_object(r.tbl || '.' || r.col, v_cnt + 1)`, '2193-pv-foreign')
const pvOutside = mutate(payload, `WHERE NOT EXISTS (SELECT 1 FROM unnest(public.retention_folders()) f2 WHERE left(p.name, length(f2)) = f2)`, `WHERE true`, '2193-pv-outside')
const pvMissing = mutate(payload, `JOIN storage.objects o ON o.bucket_id = c.bucket_id AND o.name = c.name);`, `JOIN storage.objects o ON o.bucket_id = c.bucket_id AND o.name = c.name AND false);`, '2193-pv-missing')
const pvInFolders = mutate(payload, `'bytes', coalesce(sum((o.metadata->>'size')::bigint), 0),`, `'bytes', 0,`, '2193-pv-in-folders')
const pvOldest = mutate(payload, `min(GREATEST(o.created_at, o.updated_at))`, `max(GREATEST(o.created_at, o.updated_at))`, '2193-pv-oldest')
const pvLedger = mutate(payload, `purpose || '.' || state AS k`, `state AS k`, '2193-pv-ledger')

// ---- assertion bundles -------------------------------------------------------------------------------------------------------------
const cutoffIs = (now, years, want) => `public.selfie_retention_cutoff(${q(now)}::timestamptz, ${years}) = ${q(want)}::timestamptz`
const cutoffChecks = ['UTC', 'America/Los_Angeles', 'Asia/Manila'].map((tz) => `
SET TimeZone = '${tz}';
${assert(cutoffIs('2028-02-29 01:30:00+08', 3, '2025-02-21 01:30:00+08'), `cutoff 2028-02-29 01:30 PHT under ${tz}`)}
${assert(cutoffIs('2028-02-28 17:30:00+00', 3, '2025-02-21 01:30:00+08'), `the same instant written in UTC under ${tz}`)}
${assert(cutoffIs('2031-02-28 01:30:00+08', 3, '2028-02-21 01:30:00+08'), `cutoff 2031-02-28 01:30 PHT under ${tz}`)}
${assert(cutoffIs('2031-03-01 01:30:00+08', 3, '2028-02-23 01:30:00+08'), `cutoff 2031-03-01 01:30 PHT under ${tz}`)}
${assert(cutoffIs('2031-03-01 00:30:00+08', 3, '2028-02-23 00:30:00+08'), `cutoff 2031-03-01 00:30 PHT (UTC date is still 02-28) under ${tz}`)}
${assert(cutoffIs('2031-02-28 01:30:00+08', 0, '2028-02-21 01:30:00+08'), `p_years 0 floors to 3 under ${tz}`)}
${assert(cutoffIs('2031-02-28 01:30:00+08', 1, '2028-02-21 01:30:00+08'), `p_years 1 floors to 3 under ${tz}`)}
${assert(cutoffIs('2031-02-28 01:30:00+08', -5, '2028-02-21 01:30:00+08'), `a negative p_years floors to 3 under ${tz}`)}
${assert(cutoffIs('2031-02-28 01:30:00+08', 5, '2026-02-21 01:30:00+08'), `p_years 5 is honoured under ${tz}`)}
${assert(`public.selfie_retention_cutoff(${q('2031-02-28 01:30:00+08')}::timestamptz, NULL) = ${q('2028-02-21 01:30:00+08')}::timestamptz`, `p_years NULL floors to 3 under ${tz}`)}
`).join('\n') + `\nRESET TimeZone;`

const candidatesChecks = `
${asService}
${assert(`(SELECT coalesce(array_agg(name ORDER BY name COLLATE "C"), ARRAY[]::text[]) FROM public.selfie_retention_candidates()) = ${arr(sorted(ELIGIBLE))}`, 'candidates must be exactly the unprotected originals plus an orphaned retention thumbnail (R1-B1)')}
${assert(`(SELECT count(*) FROM public.selfie_retention_candidates(2)) = 2`, 'candidates must honour the limit')}
${assert(`(SELECT bool_and(size_bytes = 1000 AND newest_age < now() - interval '3 years') FROM public.selfie_retention_candidates())`, 'candidate size and age')}
${assert(`(SELECT count(*) FROM public.selfie_retention_candidates(2000, 0)) = 6 AND (SELECT count(*) FROM public.selfie_retention_candidates(2000, NULL)) = 6`, 'p_years 0 / NULL floors to 3')}
${assert(`(SELECT count(*) FROM public.selfie_retention_candidates(2000, 10)) = 0`, 'a 10-year cutoff leaves nothing')}
-- p_now is a seam that can only move the cutoff EARLIER: a far-future p_now never makes anything eligible that is not eligible now
${assert(`(SELECT count(*) FROM public.selfie_retention_candidates(2000, 3, now() + interval '20 years')) = 6`, 'a future p_now must be capped at now()')}
${assert(`(SELECT count(*) FROM public.selfie_retention_candidates(2000, 3, now() - interval '2 years')) = 0`, 'an earlier p_now moves the cutoff earlier')}
${assert(`(SELECT count(*) FROM public.storage_retirements) = 0`, 'the pre-filter must not write')}
${asPostgres}
`

// each protection, named one by one: the claim is the authority, so every protected name is offered to it directly
const claimChecks = `
${claimAll()}
${assert(`${state(N.gA)} = 'claimed' AND ${state(N.gAt)} = 'claimed' AND ${state(N.sA)} = 'claimed' AND ${state(N.gone)} = 'claimed'`, 'retention claims are recorded as claimed')}
${assert(`(SELECT bool_and(purpose = 'retention' AND run_id = '${RUN}') FROM public.storage_retirements)`, 'retention rows carry their purpose and run id')}
${assert(`(SELECT count(*) FROM public.storage_retirements) = ${CLAIMABLE.length}`, 'only the claimable names may be in the ledger')}
${PROTECTED.concat([N.out, N.plain]).map((n) => assert(`NOT EXISTS (SELECT 1 FROM public.storage_retirements WHERE name = ${q(n)})`, `${n} must not be claimed`)).join('\n')}
-- a claimed name is not claimed twice; a second run claims nothing new
${asService}
DO $x$ BEGIN IF array_length(${claimRet(EVERYTHING, RUN2)}, 1) IS NOT NULL THEN RAISE EXCEPTION 'retention: claimed again'; END IF; END $x$;
${asPostgres}
`

// ---- R6-B2: a reference that names the THUMBNAIL itself protects the pair (and, on the age path, counts for the pair) ------------------
// Own objects and rows, added by the check itself (every arm starts from a fresh fixture). Four old pairs <k> + <k>.thumb.jpg:
//   rA  a UIR (non-sound-off arm) names the thumbnail            -> neither name may go
//   rB  a RECENT sound-off row names the thumbnail               -> neither name may go (the row's age counts for the pair)
//   rC  an OLD sound-off row names the thumbnail                 -> both go (the reference is not over-protecting)
//   rD  nothing references the pair                              -> both go
const RT = { rA: 'guard-soundoffs/u/ref-a.jpg', rB: 'guard-soundoffs/u/ref-b.jpg', rC: 'guard-soundoffs/u/ref-c.jpg', rD: 'guard-soundoffs/u/ref-d.jpg' }
const tn = (name) => name + '.thumb.jpg'
const pairOf = (...keys) => keys.flatMap((k) => [RT[k], tn(RT[k])])
const eligibleOf = (names) => `(SELECT coalesce(array_agg(name ORDER BY name COLLATE "C"), ARRAY[]::text[]) FROM public.selfie_retention_eligible(${arr(names)}, public.selfie_retention_cutoff(now(), 3)))`
const thumbRefChecks = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES
  ${pairOf('rA', 'rB', 'rC', 'rD').map((n) => obj(n)).join(',\n  ')};
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(tn(RT.rA)))});
${gRow(tn(RT.rB), RECENT)}
${gRow(tn(RT.rC), Y4)}
${asService}
${assert(`${eligibleOf(pairOf('rA'))} = ARRAY[]::text[]`, 'a UIR naming the thumbnail must protect the original and the thumbnail')}
${assert(`${eligibleOf([tn(RT.rA)])} = ARRAY[]::text[]`, 'a UIR naming the thumbnail must protect the thumbnail offered alone')}
${assert(`${eligibleOf(pairOf('rB'))} = ARRAY[]::text[]`, 'a recent sound-off naming the thumbnail must keep the pair (age path)')}
${assert(`${eligibleOf(pairOf('rC'))} = ${arr(sorted(pairOf('rC')))}`, 'an old sound-off naming the thumbnail must not block the pair')}
${assert(`${eligibleOf(pairOf('rD'))} = ${arr(sorted(pairOf('rD')))}`, 'an unreferenced pair is eligible')}
DO $x$ DECLARE r text[]; BEGIN r := ${claimRet(pairOf('rA', 'rB', 'rC', 'rD'))};
  IF NOT (${sameSet('r', pairOf('rC', 'rD'))}) THEN RAISE EXCEPTION 'thumbnail reference claim: claimed %', r; END IF; END $x$;
${asPostgres}
`

// the marking half: an OLD sound-off naming the thumbnail is stamped once the pair is retired (the harm was a deletion with no marker on the row)
const thumbMarkChecks = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES
  ${pairOf('rC').map((n) => obj(n)).join(',\n  ')};
${gRow(tn(RT.rC), Y4)}
${gRow(RT.rC, Y4)}
${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${claimRet(pairOf('rC'))};
  IF NOT (${sameSet('r', pairOf('rC'))}) THEN RAISE EXCEPTION 'thumbnail-named row: pair not claimed %', r; END IF; END $x$;
${asPostgres}
${finish(pairOf('rC'))}
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := ${mark()};
  IF (j->>'retirements')::int <> 2 OR (j->>'soundoffs')::int <> 2 THEN RAISE EXCEPTION 'thumbnail-named row must be marked with the original-named one: %', j; END IF; END $x$;
${asPostgres}
${assert(`${rowsLost('guard_soundoffs', tn(RT.rC))} = 1 AND ${rowsLost('guard_soundoffs', RT.rC)} = 1`, 'a sound-off naming the thumbnail is stamped like one naming the original')}
`

// R7-B1: a STANDALONE thumbnail (its original is gone) named directly by an old sound-off: claimed, removed, and the row must be stamped
const SOLO = 'guard-soundoffs/u/solo.jpg.thumb.jpg'
const thumbSoloMarkChecks = `
INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${obj(SOLO)};
${gRow(SOLO, Y4)}
${gRow('guard-soundoffs/u/solo.jpg', Y4)}
${asService}
DO $x$ DECLARE r text[]; BEGIN r := ${claimRet([SOLO])};
  IF NOT (${sameSet('r', [SOLO])}) THEN RAISE EXCEPTION 'standalone thumbnail not claimed %', r; END IF; END $x$;
${asPostgres}
${finish([SOLO])}
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := ${mark()};
  IF (j->>'retirements')::int <> 1 OR (j->>'soundoffs')::int <> 1 THEN RAISE EXCEPTION 'standalone thumbnail must stamp the row naming it: %', j; END IF; END $x$;
${asPostgres}
${assert(`${rowsLost('guard_soundoffs', SOLO)} = 1 AND ${rowsLost('guard_soundoffs', 'guard-soundoffs/u/solo.jpg')} = 0`, 'the row naming the standalone thumbnail is stamped; a row naming the absent original is not')}
${assert(`${state(SOLO)} = 'marked'`, 'the standalone thumbnail row is marked')}
`

const thumbChecks = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  -- a thumbnail alone, its original still in storage and not claimed: refused (F5), whatever its own age
  r := ${claimRet([N.gAt2])};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'thumb claimed without its original: %', r; END IF;
  -- a thumbnail whose original is gone: judged by its own timestamps, claimable alone
  r := ${claimRet([N.gone])};
  IF r IS DISTINCT FROM ARRAY[${q(N.gone)}]::text[] THEN RAISE EXCEPTION 'orphan thumb claimed %', r; END IF;
  -- the backfilled (RECENT) thumbnail of an eligible original goes WITH it; the thumbnail of a protected original does not
  r := ${claimRet([N.gA, N.gAt, N.gB, N.gBt], RUN2)};
  IF NOT (${sameSet('r', [N.gA, N.gAt])}) THEN RAISE EXCEPTION 'thumb follows original: claimed %', r; END IF;
END $x$;
${asPostgres}
`

const orphanUnchanged = `
${asService}
DO $x$ DECLARE r text[]; BEGIN
  -- the orphan purpose keeps its own rule (8-day grace + no reference anywhere): an old unreferenced object goes, referenced selfies do not
  r := ${claimOrph([N.plain, N.gA, N.gC, N.sA, N.gB])};
  IF r IS DISTINCT FROM ARRAY[${q(N.plain)}]::text[] THEN RAISE EXCEPTION 'orphan purpose changed: claimed %', r; END IF;
  -- unknown purposes stay refused; retention only claims the photos bucket
  BEGIN PERFORM public.storage_retire_claim('photos', ${arr([N.gA])}, 'bogus', '${RUN}'); RAISE EXCEPTION 'bogus purpose accepted';
  EXCEPTION WHEN SQLSTATE '0A000' THEN NULL; END;
  BEGIN PERFORM public.storage_retire_claim('movement-documents', ${arr([N.gA])}, 'retention', '${RUN}'); RAISE EXCEPTION 'retention outside photos accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;
END $x$;
${asPostgres}
`

const noRefsAmongChecks = `
-- the retention purpose must not evaluate the orphan rule (it would count the sound-off rows themselves as references)
CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[]) RETURNS SETOF text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ BEGIN RAISE EXCEPTION 'refs_among must not run for retention'; END $f$;
${claimAll()}
`

const afterClaimChecks = `
${claimAll()}
-- a timestamp-only edit of the row AND of the object after the claim changes nothing: the claim stands, the object is still retired
UPDATE public.guard_soundoffs SET submitted_at = now() WHERE photo_url = ${q(url(N.gA))};
UPDATE public.sa_soundoffs SET submitted_at = now() WHERE photo_url = ${q(url(N.sA))};
UPDATE public.deployment_soundoffs SET sounded_off_at = now(), created_at = now() WHERE photo_url = ${q(url(N.dA))};
UPDATE storage.objects SET created_at = now(), updated_at = now() WHERE bucket_id = 'photos' AND name = ANY (${arr([N.gA, N.sA, N.dA])});
${assert(`${state(N.gA)} = 'claimed' AND ${state(N.sA)} = 'claimed' AND ${state(N.dA)} = 'claimed'`, 'a timestamp edit must not release a claim')}
${asService}
DO $x$ BEGIN IF array_length(${claimRet([N.gA, N.sA, N.dA], RUN2)}, 1) IS NOT NULL THEN RAISE EXCEPTION 'claimed again after a timestamp edit'; END IF; END $x$;
${asPostgres}
${assert(`(SELECT run_id FROM public.storage_retirements WHERE name = ${q(N.gA)}) = '${RUN}'`, 'the claim keeps its run id')}
-- the removal and the marking still go through
${finish([N.gA, N.sA, N.dA])}
${asService} SELECT ${mark(RUN)}; ${asPostgres}
${assert(`${rowsLost('guard_soundoffs', N.gA)} >= 1 AND ${rowsLost('sa_soundoffs', N.sA)} = 1 AND ${rowsLost('deployment_soundoffs', N.dA)} = 1`, 'the marker must land after a timestamp edit')}
-- a NEW reference after the claim: a sound-off keeps its row and is marked retired_before_save; a document table refuses (R)
${asAuth(11)}
INSERT INTO public.guard_soundoffs (photo_url) VALUES (${q(url(N.leg))});
${refuses(`INSERT INTO public.guard_uirs (photo_url) VALUES (${q(url(N.leg))});`, 'EW410', `photos/${N.leg}`)}
${asAuth(12)}
INSERT INTO public.sa_soundoffs (photo_url) VALUES (${q(url(N.pct))});
${asService}
INSERT INTO public.deployment_soundoffs (photo_url) VALUES (${q(url(N.dA))});
${refuses(`INSERT INTO public.employees (photo_url) VALUES (${q(url(N.dA))});`, 'EW410')}
${asPostgres}
${assert(`(SELECT count(*) FROM public.guard_soundoffs WHERE photo_url = ${q(url(N.leg))} AND photo_lost_reason = 'retired_before_save' AND photo_lost_at IS NOT NULL) = 1`, 'a later guard reference degrades')}
${assert(`(SELECT count(*) FROM public.sa_soundoffs WHERE photo_url = ${q(url(N.pct))} AND photo_lost_reason = 'retired_before_save') = 1`, 'a later SA reference degrades')}
${assert(`(SELECT count(*) FROM public.deployment_soundoffs WHERE photo_url = ${q(url(N.dA))} AND photo_lost_reason = 'retired_before_save') = 1`, 'a later deployment reference degrades')}
`

const resumeChecks = `
${claimAll()}
-- crash 1: claimed, nothing removed. The sweep (purpose retention) finds all seven stale claims and none of purpose orphan
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('retention', 'photos', interval '0 seconds', 100)) = ${CLAIMABLE.length}`, 'the sweep must list the retention claims')}
${assert(`(SELECT count(*) FROM public.storage_retire_stale_claims('orphan', 'photos', interval '0 seconds', 100)) = 0`, 'the sweep is per purpose')}
-- a thumbnail finished first: its row is marked, but it stamps no sound-off naming its ORIGINAL (the original is still only claimed)
${finish([N.gAt])}
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := ${mark()}; IF (j->>'retirements')::int <> 1 OR (j->>'soundoffs')::int <> 0 THEN RAISE EXCEPTION 'thumb row marking: %', j; END IF; END $x$;
${asPostgres}
${assert(`${state(N.gAt)} = 'marked' AND ${state(N.gA)} = 'claimed' AND ${rowsLost('guard_soundoffs', N.gA)} = 0`, 'a thumbnail row must not stamp sound-offs naming its original')}
-- crash 2: removed (objects gone, finish ran) but never marked: nothing is stamped yet
${finish([N.gA, N.sA])}
${assert(`${state(N.gA)} = 'removed' AND ${state(N.sA)} = 'removed' AND ${state(N.dA)} = 'claimed'`, 'finish moves only the removed names')}
${assert(`${rowsLost('guard_soundoffs', N.gA)} = 0 AND ${rowsLost('sa_soundoffs', N.sA)} = 0`, 'nothing is stamped before the marking')}
-- the resume: mark everything removed
${asService}
DO $x$ DECLARE j jsonb; BEGIN
  j := ${mark()};
  IF (j->>'retirements')::int <> 2 THEN RAISE EXCEPTION 'mark: retirements %', j; END IF;
  -- gA is referenced by TWO old guard rows, one already stamped by the 2026-10-09 cleanup (legacy, NULL reason): only the other is stamped; plus the SA row
  IF (j->>'soundoffs')::int <> 2 THEN RAISE EXCEPTION 'mark: soundoffs %', j; END IF;
END $x$;
${asPostgres}
${assert(`${state(N.gA)} = 'marked' AND ${state(N.gAt)} = 'marked' AND ${state(N.sA)} = 'marked' AND (SELECT bool_and(marked_at IS NOT NULL) FROM public.storage_retirements WHERE state = 'marked')`, 'marked rows carry marked_at')}
${assert(`(SELECT count(*) FROM public.guard_soundoffs WHERE photo_url = ${q(url(N.gA))} AND photo_lost_reason = 'retention' AND photo_lost_at IS NOT NULL) = 1`, 'exactly one guard row stamped')}
${assert(`(SELECT photo_lost_at = ${q(LEGACY_LOST)}::timestamptz AND photo_lost_reason IS NULL FROM public.guard_soundoffs WHERE photo_url = ${q(url(N.gA))} AND photo_lost_at = ${q(LEGACY_LOST)}::timestamptz)`, 'a legacy stamp must be left alone')}
${assert(`(SELECT photo_url = ${q(url(N.gA))} AND photo_lost_at IS NOT NULL AND submitted_at < now() - interval '3 years' FROM public.guard_soundoffs WHERE photo_lost_reason = 'retention' AND photo_url = ${q(url(N.gA))})`, 'the record, photo_url and times are kept')}
${assert(`${rowsLost('sa_soundoffs', N.sA)} = 1 AND ${rowsLost('deployment_soundoffs', N.dA)} = 0`, 'the SA row is stamped, the still-claimed deployment row is not')}
-- no double marking: the second run changes nothing, the stamp time included
INSERT INTO public.snap SELECT 'g', photo_lost_at FROM public.guard_soundoffs WHERE photo_lost_reason = 'retention' AND photo_url = ${q(url(N.gA))};
${asService}
DO $x$ DECLARE j jsonb; BEGIN j := ${mark()}; IF (j->>'retirements')::int <> 0 OR (j->>'soundoffs')::int <> 0 THEN RAISE EXCEPTION 'mark twice: %', j; END IF; END $x$;
${asPostgres}
${assert(`(SELECT photo_lost_at FROM public.guard_soundoffs WHERE photo_lost_reason = 'retention' AND photo_url = ${q(url(N.gA))}) = (SELECT v FROM public.snap WHERE k = 'g')`, 'a second marking must not move the stamp')}
-- a run id scopes the marking
${finish([N.dA, N.leg])}
${asService}
DO $x$ DECLARE j jsonb; BEGIN
  j := ${mark(RUN2)};
  IF (j->>'retirements')::int <> 0 THEN RAISE EXCEPTION 'another run id marked rows: %', j; END IF;
  j := ${mark(RUN)};
  IF (j->>'retirements')::int <> 2 OR (j->>'soundoffs')::int <> 2 THEN RAISE EXCEPTION 'run-scoped mark: %', j; END IF;
END $x$;
${asPostgres}
-- an orphan thumbnail finishes alone; pct is still only claimed and stays unstamped
${finish([N.gone])}
${asService} SELECT ${mark()}; ${asPostgres}
${assert(`${state(N.gone)} = 'marked' AND ${state(N.pct)} = 'claimed' AND ${rowsLost('guard_soundoffs', N.pct)} = 0`, 'an orphan thumbnail row finishes without stamping')}
-- the removal of pct finishes the story
${finish([N.pct])}
${asService} SELECT ${mark()}; ${asPostgres}
${assert(`${rowsLost('guard_soundoffs', N.pct)} = 1 AND ${rowsLost('guard_soundoffs', N.leg)} = 1`, 'the encoded-URL and spaced-name rows must be stamped')}
${assert(`(SELECT count(*) FROM public.storage_retirements WHERE state <> 'marked') = 0`, 'everything claimed ended marked')}
-- nothing else was touched: every protected selfie row is clean
${assert(`(SELECT count(*) FROM public.guard_soundoffs WHERE photo_lost_at IS NOT NULL) = 4 AND (SELECT count(*) FROM public.sa_soundoffs WHERE photo_lost_at IS NOT NULL) = 1`, 'only the removed photos are stamped')}
`

const forgeryChecks = `
${claimAll()}
${finish([N.gA, N.gAt])}
${asService} SELECT ${mark()}; ${asPostgres}
${[['guard_soundoffs', 11, N.gB], ['sa_soundoffs', 12, N.gB], ['deployment_soundoffs', 13, N.dB]].map(([t, who, name]) => `
-- ${t}: authenticated actor ${who} (${who === 13 ? 'an admin' : who === 12 ? 'an SA' : 'a guard'} - the guard keys on the JWT role claim, admins included)
${asAuth(who)}
${refuses(`UPDATE public.${t} SET photo_lost_at = now(), photo_lost_reason = 'retention' WHERE photo_url = ${q(url(name))};`, '42501')}
${refuses(`UPDATE public.${t} SET photo_lost_reason = 'retention' WHERE photo_url = ${q(url(name))};`, '42501')}
${refuses(`INSERT INTO public.${t} (photo_url, photo_lost_at, photo_lost_reason) VALUES (${q(url('guard-soundoffs/u/new.jpg'))}, now(), 'retention');`, '42501')}
${asPostgres}
${assert(`(SELECT bool_and(photo_lost_at IS NULL AND photo_lost_reason IS NULL) FROM public.${t} WHERE photo_url = ${q(url(name))})`, `${t}: the forgery must leave the row clean`)}`).join('\n')}
-- a stamped row cannot be cleared by a session either
${asAuth(13)}
${refuses(`UPDATE public.guard_soundoffs SET photo_lost_at = NULL, photo_lost_reason = NULL WHERE photo_lost_reason = 'retention';`, '42501')}
${asPostgres}
${assert(`(SELECT count(*) FROM public.guard_soundoffs WHERE photo_lost_reason = 'retention') = 1`, 'the retention stamp must survive an attempt to clear it')}
`

const sideEffectChecks = `
${claimAll()}
${finish([N.gA, N.gAt, N.sA, N.dA])}
${asService} SELECT ${mark()}; ${asPostgres}
${assert(`${rowsLost('guard_soundoffs', N.gA)} = 1 AND ${rowsLost('sa_soundoffs', N.sA)} = 1 AND ${rowsLost('deployment_soundoffs', N.dA)} = 1`, 'the marker must have landed on all three tables')}
-- the marker UPDATE (photo_lost_at / photo_lost_reason only) fired none of the real audit / DTR / provenance triggers
${assert(`(SELECT count(*) FROM public.guard_soundoff_audit) = 0`, 'the marker UPDATE wrote a guard_soundoff_audit row')}
${assert(`(SELECT count(*) FROM public.dtr_stub) = 0`, 'the marker UPDATE re-derived the DTR')}
${assert(`(SELECT count(*) FROM public.prov_stub) = 0`, 'the marker UPDATE fired the SA provenance trigger')}
-- the stand-ins ARE live: a real edit fires them (otherwise the zero counts above prove nothing)
UPDATE public.guard_soundoffs SET shift = 'NS' WHERE photo_url = ${q(url(N.gB))};
UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval '1 minute' WHERE photo_url = ${q(url(N.gB))};
${assert(`(SELECT count(*) FROM public.guard_soundoff_audit) = 1 AND (SELECT count(*) FROM public.dtr_stub) = 1 AND (SELECT count(*) FROM public.prov_stub) = 1`, 'the audit, DTR and provenance stand-ins must fire on a real edit')}
`

const previewChecks = `
${asService}
${assert(`(public.selfie_retention_preview()->'eligible'->>'count')::int = 6 AND (public.selfie_retention_preview()->'eligible'->>'bytes')::int = 6000`, 'preview: eligible count / bytes')}
${assert(`(public.selfie_retention_preview()->'eligible_by_year') = jsonb_build_array(jsonb_build_object('year', extract(year FROM ${q(Y4)} AT TIME ZONE 'Asia/Manila')::int, 'count', 6, 'bytes', 6000))`, 'preview: eligible by year')}
${assert(`(public.selfie_retention_preview()->'eligible_by_folder') = ${q(JSON.stringify([
  { folder: 'deployment-soundoffs', count: 1, bytes: 1000 }, { folder: 'guard-soundoffs', count: 3, bytes: 3000 },
  { folder: 'sa-soundoffs', count: 1, bytes: 1000 }, { folder: 'soundoffs', count: 1, bytes: 1000 }]))}::jsonb`, 'preview: eligible by folder')}
${assert(`(public.selfie_retention_preview()->'foreign_references') = '{"guard_uirs.photo_url": 1, "dar_entries.photo_urls": 1}'::jsonb`, 'preview: foreign references')}
${assert(`(public.selfie_retention_preview()->'outside_folders') = '[{"folder": "incidents", "count": 1}]'::jsonb`, 'preview: sound-off paths outside the folders')}
${assert(`(public.selfie_retention_preview()->>'missing_objects')::int = 1`, 'preview: missing objects')}
${assert(`(public.selfie_retention_preview()->'objects_in_folders'->>'objects')::int = 18 AND (public.selfie_retention_preview()->'objects_in_folders'->>'bytes')::int = 18000`, 'preview: objects in the folders')}
${assert(`public.selfie_retention_preview()->'ledger' = '{}'::jsonb AND (SELECT count(*) FROM public.storage_retirements) = 0`, 'preview writes nothing')}
${asPostgres}
`

const grantChecks = `
${['retention_folders()', 'selfie_retention_cutoff(timestamptz,integer)', 'selfie_retention_eligible(text[],timestamptz)', 'selfie_retention_candidates(integer,integer,timestamptz)',
   'selfie_retention_mark(uuid)', 'selfie_retention_preview()', 'storage_retire_claim(text,text[],text,uuid)']
  .map((f) => assert(`NOT has_function_privilege('anon', 'public.${f}', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.${f}', 'EXECUTE') AND has_function_privilege('service_role', 'public.${f}', 'EXECUTE')`, `${f.split('(')[0]} must be service_role only`)).join('\n')}
${assert(`(SELECT bool_and(prosecdef AND proconfig::text LIKE '%search_path=public, pg_temp%') FROM pg_proc WHERE oid IN ('public.selfie_retention_eligible(text[],timestamptz)'::regprocedure, 'public.selfie_retention_candidates(integer,integer,timestamptz)'::regprocedure, 'public.selfie_retention_mark(uuid)'::regprocedure, 'public.selfie_retention_preview()'::regprocedure, 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure))`, 'definer functions must pin search_path')}
${assert(`(SELECT provolatile FROM pg_proc WHERE oid = 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure) = 'v' AND (SELECT provolatile FROM pg_proc WHERE oid = 'public.selfie_retention_mark(uuid)'::regprocedure) = 'v'`, 'claim and mark are VOLATILE')}
${assert(`(SELECT bool_and(provolatile = 's') FROM pg_proc WHERE oid IN ('public.selfie_retention_cutoff(timestamptz,integer)'::regprocedure, 'public.selfie_retention_eligible(text[],timestamptz)'::regprocedure, 'public.selfie_retention_candidates(integer,integer,timestamptz)'::regprocedure, 'public.selfie_retention_preview()'::regprocedure))`, 'the read paths are STABLE (no writes)')}
${assert(`public.retention_folders() = ARRAY['guard-soundoffs/', 'sa-soundoffs/', 'deployment-soundoffs/', 'soundoffs/']`, 'retention folders')}
${[11, 12, 13].map((who) => `${asAuth(who)}
${refuses(`PERFORM public.selfie_retention_cutoff(now(), 3);`, '42501')}
${refuses(`PERFORM * FROM public.selfie_retention_candidates();`, '42501')}
${refuses(`PERFORM public.selfie_retention_preview();`, '42501')}
${refuses(`PERFORM public.selfie_retention_mark(NULL);`, '42501')}
${refuses(`PERFORM ${claimRet([N.gA])};`, '42501')}
${asPostgres}`).join('\n')}
RESET ROLE; SET ROLE anon;
${refuses(`PERFORM public.selfie_retention_preview();`, '42501')}
${asPostgres}
-- the age indexes exist, partial on unmarked rows with a photo
${assert(`(SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('guard_soundoffs_retention_age_idx', 'sa_soundoffs_retention_age_idx', 'deployment_soundoffs_retention_age_idx') AND indexdef LIKE '%photo_lost_at IS NULL%') = 3`, 'age indexes')}
`

const switchChecks = `
${assert(`(SELECT enabled FROM public.notification_registry WHERE source = 'admin' AND key = 'storage.selfie_retention') IS FALSE`, 'the selfie retention switch must be seeded OFF')}
${assert(`(SELECT value FROM public.app_settings WHERE key = 'storage.selfie_retention.batch_cap') = '500'`, 'the batch cap must be seeded')}
${assert(`(SELECT count(*) FROM public.notification_registry) = 1`, 'exactly one registry row')}
`

// ---- R1-B1: a thumbnail whose slot is BUSY must keep its original in the ledger-free state (all-or-nothing per pair) --------------------------------
// The claim try-locks slots one by one, so another session can hold ONE slot of a pair. The original must then not be claimed alone (its removal
// would strand a public thumbnail nothing lists any more). A two-session race: s1 holds the advisory lock of one slot, s2 claims the pair.
const PAIR_O = 'guard-soundoffs/u/pair.jpg'
const PAIR_T = 'guard-soundoffs/u/pair.jpg.thumb.jpg'
const FREE_X = 'guard-soundoffs/u/unrelated.jpg'
const pairSetup = `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${[obj(PAIR_O), obj(PAIR_T)].join(', ')};
${gRow(PAIR_O)}`
const slotOf = (n) => `public.storage_ref_lock_slot('photos', ${q(n)})`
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
// s1 holds the slot lock of `heldName` until s2 (the claim of the pair) has finished; a try-lock claim never waits, so it finishes at once
const holdSlotRace = (heldName) => ({
  s1: `BEGIN; RESET ROLE; SELECT pg_advisory_xact_lock(public.storage_ref_lock_ns(), ${slotOf(heldName)}); ${raceWait} COMMIT;`,
  s2: `${raceGate} ${asService} INSERT INTO public.race_results SELECT 's2', coalesce(array_to_string(${claimRet([PAIR_O, PAIR_T])}, ','), ''); ${asPostgres}`,
})
const slotsDistinct = assert(`${slotOf(PAIR_O)} <> ${slotOf(PAIR_T)} AND ${slotOf(FREE_X)} NOT IN (${slotOf(PAIR_O)}, ${slotOf(PAIR_T)})`, 'the pair and the unrelated name must hash to three different slots (pick other names)')
const pairLedger = (n) => `(SELECT count(*) FROM public.storage_retirements WHERE bucket_id = 'photos' AND name = ANY (${arr(n)}))`
const busyThumbChecks = `${slotsDistinct}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = ''`, 'busy thumbnail slot: the original must NOT be claimed alone')}
${assert(`${pairLedger([PAIR_O, PAIR_T])} = 0`, 'busy thumbnail slot: nothing of the pair may reach the ledger')}`
const busyOriginalChecks = `${slotsDistinct}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = ''`, 'busy original slot: the thumbnail must NOT be claimed alone')}
${assert(`${pairLedger([PAIR_O, PAIR_T])} = 0`, 'busy original slot: nothing of the pair may reach the ledger')}`
const freeSlotChecks = `${slotsDistinct}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = ${q(PAIR_O + ',' + PAIR_T)}`, 'free slots: the pair is claimed together')}
${assert(`${pairLedger([PAIR_O, PAIR_T])} = 2`, 'free slots: both rows are in the ledger')}`

// ---- R12-B1: a thumbnail that lands AFTER its original was claimed / removed is collected at once --------------------------------------------------
// A backfill that downloaded the original before the claim uploads its thumbnail afterwards (fresh timestamps), so the thumbnail is not past the
// cutoff and, with the original gone, nothing would judge it for another 3 years. The ledger row of the ORIGINAL is the evidence.
//   LATE_O removed (gone from storage), LATE_T recent       -> listed + claimable (the strand)
//   NOLEDGER_T recent, original gone, no ledger row          -> NOT eligible (an ordinary young thumbnail)
//   CLAIMED_O still in storage (claimed, a recent upload of its own), CLAIMED_T recent   -> not listed (travels with its original), its claim is refused until the original is removed
//   OTHER_T: original has an ORPHAN-purpose ledger row       -> not touched by retention
const LATE_O = 'guard-soundoffs/u/late.jpg'
const LATE_T = 'guard-soundoffs/u/late.jpg.thumb.jpg'
const NOLEDGER_T = 'guard-soundoffs/u/noledger.jpg.thumb.jpg'
const CLAIMED_O = 'guard-soundoffs/u/claimedlate.jpg'
const CLAIMED_T = 'guard-soundoffs/u/claimedlate.jpg.thumb.jpg'
const OTHER_T = 'guard-soundoffs/u/orphanpurpose.jpg.thumb.jpg'
const lateSetup = `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES
  ${[obj(LATE_T, RECENT), obj(NOLEDGER_T, RECENT), obj(CLAIMED_O, RECENT), obj(CLAIMED_T, RECENT), obj(OTHER_T, RECENT)].join(',\n  ')};
${gRow(LATE_O)}
${gRow(CLAIMED_O)}
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, claimed_at, removed_at) VALUES
  ('photos', ${q(LATE_O)}, 'retention', 'removed', '${RUN2}', now() - interval '2 hours', now() - interval '1 hour'),
  ('photos', ${q(CLAIMED_O)}, 'retention', 'claimed', '${RUN2}', now() - interval '1 hour', NULL),
  ('photos', ${q('guard-soundoffs/u/orphanpurpose.jpg')}, 'orphan', 'removed', '${RUN2}', now() - interval '2 hours', now() - interval '1 hour');`
const lateCandidateChecks = `${asService}
${assert(`(SELECT coalesce(array_agg(name ORDER BY name COLLATE "C"), ARRAY[]::text[]) FROM public.selfie_retention_candidates()) = ${arr(sorted([...ELIGIBLE, LATE_T]))}`, 'candidates must add exactly the late thumbnail of a retired original (R12-B1), not a young thumbnail without a ledger row, not one whose original is only claimed, not one under an orphan-purpose ledger row')}
${asPostgres}`
const lateClaimChecks = `${asService}
DO $x$ DECLARE r text[]; BEGIN
  r := ${claimRet([NOLEDGER_T, CLAIMED_T, OTHER_T], RUN)};
  IF array_length(r, 1) IS NOT NULL THEN RAISE EXCEPTION 'late thumb: a young thumbnail without a retention ledger row, with only a claimed original or under an orphan ledger row was claimed: %', r; END IF;
  r := ${claimRet([LATE_T], RUN)};
  IF r IS DISTINCT FROM ARRAY[${q(LATE_T)}]::text[] THEN RAISE EXCEPTION 'late thumb: the thumbnail of a removed original was not claimed: %', r; END IF;
END $x$;
${assert(`${state(LATE_T)} = 'claimed' AND ${state(NOLEDGER_T)} IS NULL AND ${state(CLAIMED_T)} IS NULL`, 'late thumb ledger rows')}
${asPostgres}`

// ---- #2193 checks (own consts: nothing above is changed, the default export's members keep their content) ------------------------------------
// item 64: selfie_retention_mark scopes by run id (NULL = every removed row)
const markRunScopeChecks = `
${claimAll()}
${finish([N.sA, N.dA])}
${asService}
DO $x$ DECLARE j jsonb; BEGIN
  j := ${mark(RUN2)};
  IF (j->>'retirements')::int <> 0 THEN RAISE EXCEPTION '#2193 item 64: another run id marked rows: %', j; END IF;
  j := ${mark()};
  IF (j->>'retirements')::int <> 2 THEN RAISE EXCEPTION '#2193 item 64: a NULL run id must mark every removed retention row: %', j; END IF;
END $x$;
${asPostgres}
`
// item 64: only rows in state 'removed' are marked / stamped (a claim whose object may still be in storage is never stamped)
const markClaimedOnlyChecks = `
${claimAll()}
${asService}
DO $x$ DECLARE j jsonb; BEGIN
  j := ${mark()};
  IF (j->>'retirements')::int <> 0 OR (j->>'soundoffs')::int <> 0 THEN RAISE EXCEPTION '#2193 item 64: mark touched claimed rows that were not removed: %', j; END IF;
END $x$;
${asPostgres}
${assert(`${state(N.gA)} = 'claimed' AND ${rowsLost('guard_soundoffs', N.gA)} = 0 AND ${rowsLost('sa_soundoffs', N.sA)} = 0`, '#2193 item 64: a claimed row must stay claimed and its sound-offs unstamped')}
`
// item 64: a second run changes nothing (state and marked_at included); a row with no photo is never stamped
const markIdempotentChecks = `
INSERT INTO public.guard_soundoffs (photo_url, submitted_at) VALUES (NULL, ${q(Y4)});
${claimAll()}
${finish([N.gA, N.sA])}
${asService} SELECT ${mark()}; ${asPostgres}
INSERT INTO public.snap SELECT 'm', marked_at FROM public.storage_retirements WHERE name = ${q(N.gA)};
${asService}
DO $x$ DECLARE j jsonb; BEGIN
  j := ${mark()};
  IF (j->>'retirements')::int <> 0 OR (j->>'soundoffs')::int <> 0 THEN RAISE EXCEPTION '#2193 item 64: a second mark moved rows: %', j; END IF;
END $x$;
${asPostgres}
${assert(`(SELECT marked_at FROM public.storage_retirements WHERE name = ${q(N.gA)}) = (SELECT v FROM public.snap WHERE k = 'm')`, '#2193 item 64: a second mark must not move marked_at')}
${assert(`(SELECT count(*) FROM public.guard_soundoffs WHERE photo_url IS NULL AND photo_lost_at IS NOT NULL) = 0`, '#2193 item 64: a row with no photo must never be stamped')}
`
// item 61: an owner's ON and an owner's cap survive a re-apply (own copy of the setup / assertions of the existing re-apply arm)
const ownerSetup = `INSERT INTO public.notification_registry (source, key, label, topic, severity, enabled) VALUES ('admin', 'storage.selfie_retention', 'x', 'x', 'low', true);
  INSERT INTO public.app_settings (key, value) VALUES ('storage.selfie_retention.batch_cap', '250');`
const ownerSwitchCheck = assert(`(SELECT enabled FROM public.notification_registry WHERE key = 'storage.selfie_retention')`, '#2193 item 61: a re-apply must not switch an owner ON back off')
const ownerCapCheck = assert(`(SELECT value FROM public.app_settings WHERE key = 'storage.selfie_retention.batch_cap') = '250'`, '#2193 item 61: a re-apply must keep an owner cap')
// item 66: the preview columns no assertion read (cutoff, oldest object) and the ledger on a NON-empty ledger
const previewExtraChecks = `
${asService}
${assert(`abs(extract(epoch FROM ((public.selfie_retention_preview()->>'cutoff')::timestamptz - public.selfie_retention_cutoff(now(), 3)))) < 60`, '#2193 item 66: preview: cutoff')}
${assert(`(public.selfie_retention_preview()->'objects_in_folders'->>'oldest_object_at')::timestamptz BETWEEN now() - interval '1462 days' AND now() - interval '1460 days'`, '#2193 item 66: preview: oldest object')}
${asPostgres}
${claimAll()}
${asService}
${assert(`public.selfie_retention_preview()->'ledger' = jsonb_build_object('retention.claimed', ${CLAIMABLE.length})`, '#2193 item 66: preview: ledger counts by purpose.state')}
${asPostgres}
`
// item 65: the functions of grantChecks, minus the one already controlled (selfie_retention_preview)
const GRANT_FNS_C = ['retention_folders()', 'selfie_retention_cutoff(timestamptz,integer)', 'selfie_retention_eligible(text[],timestamptz)', 'selfie_retention_candidates(integer,integer,timestamptz)',
  'selfie_retention_mark(uuid)', 'storage_retire_claim(text,text[],text,uuid)']
const DEFINERS_C = ['selfie_retention_eligible(text[],timestamptz)', 'selfie_retention_candidates(integer,integer,timestamptz)', 'selfie_retention_mark(uuid)', 'selfie_retention_preview()', 'storage_retire_claim(text,text[],text,uuid)']
const READ_PATHS_C = ['selfie_retention_cutoff(timestamptz,integer)', 'selfie_retention_eligible(text[],timestamptz)', 'selfie_retention_candidates(integer,integer,timestamptz)', 'selfie_retention_preview()']
const fnName = (f) => f.split('(')[0]

// ---- the arms --------------------------------------------------------------------------------------------------------------------
export default {
  fixture,
  payload,
  arms: [
    {
      name: 'fixture faithful: before this migration R\'s claim refuses the retention purpose (0A000) and nothing is eligible',
      payload: '',
      check: `${asService} ${refuses(`PERFORM ${claimRet([N.gA])};`, '0A000')} ${asPostgres}`,
      expect: 'pass',
    },
    { name: 'cutoff: Manila calendar, 3-year floor (0 / 1 / negative / NULL), 7-day margin; 2028-02-29 01:30 PHT and 2031-02-28 / 03-01 under TimeZone UTC, America/Los_Angeles, Asia/Manila', check: cutoffChecks, expect: 'pass' },
    { name: 'pre-filter: exactly the unprotected originals (not shared with a recent row, no foreign reference, no newer soft-deleted / voided row, no newer object timestamp); limit, years, p_now seam, read-only', check: candidatesChecks, expect: 'pass' },
    { name: 'claim: every protected name offered directly is refused (shared recent row, UIR, dar array, soft-deleted, voided, object created/updated, GREATEST on deployment, outside the folders); eligible ones claimed under purpose retention', check: claimChecks, expect: 'pass' },
    { name: 'thumbnails: a backfilled thumbnail follows its original, a lone thumbnail with its original unclaimed is refused, an orphan thumbnail is claimable, a protected original protects its thumbnail', check: thumbChecks, expect: 'pass' },
    { name: 'R6-B2 a reference naming the THUMBNAIL protects the pair: UIR, recent sound-off (age path); an old sound-off and an unreferenced pair still go', check: thumbRefChecks, expect: 'pass' },
    { name: 'R6-B2 marking: an old sound-off naming the THUMBNAIL is stamped photo_lost once the pair is retired, like the one naming the original', check: thumbMarkChecks, expect: 'pass' },
    { name: 'R7-B1 marking: a standalone thumbnail named by an old sound-off stamps that row (a row naming the absent original stays unstamped)', check: thumbSoloMarkChecks, expect: 'pass' },
    {
      name: 'R1-B1 RACE busy thumbnail slot: the original is NOT claimed alone (all-or-nothing per pair), so no public thumbnail can be stranded',
      setup: pairSetup, race: holdSlotRace(PAIR_T), check: busyThumbChecks, expect: 'pass',
    },
    {
      name: 'R1-B1 RACE busy original slot: the thumbnail is not claimed alone either (F5 unchanged)',
      setup: pairSetup, race: holdSlotRace(PAIR_O), check: busyOriginalChecks, expect: 'pass',
    },
    {
      name: 'R1-B1 RACE an unrelated slot busy: the pair is claimed together (the busy-slot arms above are not vacuous)',
      setup: pairSetup, race: holdSlotRace(FREE_X), check: freeSlotChecks, expect: 'pass',
    },
    {
      name: 'R12-B1 a thumbnail uploaded after its original was claimed / removed is listed and claimed at once (and only that one)',
      setup: lateSetup, check: lateCandidateChecks + lateClaimChecks, expect: 'pass',
    },
    { name: 'orphan purpose unchanged (grace + references); unknown purposes still 0A000; retention outside photos 22023', check: orphanUnchanged, expect: 'pass' },
    { name: 'retention claim never evaluates the orphan reference rule (storage_refs_among replaced by a stub that raises)', check: noRefsAmongChecks, expect: 'pass' },
    { name: 'after the claim: a timestamp-only edit of rows and objects changes nothing; a NEW reference degrades sound-offs (retired_before_save) and is refused EW410 on documents', check: afterClaimChecks, expect: 'pass' },
    { name: 'crash resume claimed -> removed -> marked: idempotent, no double marking, a legacy stamp is never overwritten, a thumbnail row never stamps rows naming its original, run ids scope the marking, the record and photo_url stay', check: resumeChecks, expect: 'pass' },
    { name: 'marker forgery stays denied for guard / SA / admin (set, change, insert, clear); the system alone stamps', check: forgeryChecks, expect: 'pass' },
    { name: 'the marker UPDATE creates no audit / DTR re-derive / provenance side effect (real trigger text); the stand-ins fire on a real edit', check: sideEffectChecks, expect: 'pass' },
    { name: 'preview: eligible count / bytes by year and folder, foreign-reference counts, sound-off paths outside the folders, missing objects, objects in the folders, ledger', check: previewChecks, expect: 'pass' },
    { name: 'grants: service_role only, definer functions pin search_path, claim / mark VOLATILE, read paths STABLE, a session cannot call any of them, age indexes', check: grantChecks, expect: 'pass' },
    { name: 'switch seeded OFF + batch cap seeded', check: switchChecks, expect: 'pass' },
    {
      name: 'an owner\'s ON survives a re-apply and an applied-twice migration is a no-op',
      setup: `INSERT INTO public.notification_registry (source, key, label, topic, severity, enabled) VALUES ('admin', 'storage.selfie_retention', 'x', 'x', 'low', true);
        INSERT INTO public.app_settings (key, value) VALUES ('storage.selfie_retention.batch_cap', '250');`,
      payload: payload + '\n' + payload,
      check: `${assert(`(SELECT enabled FROM public.notification_registry WHERE key = 'storage.selfie_retention')`, 'a re-apply must not switch an owner ON back off')}
        ${assert(`(SELECT value FROM public.app_settings WHERE key = 'storage.selfie_retention.batch_cap') = '250'`, 'a re-apply must keep an owner cap')}
        ${claimChecks}`,
      expect: 'pass',
    },

    // ===== CONTROLS: each must go RED ===================================================================================================
    { name: 'CONTROL cutoff in the UTC calendar: 2031-03-01 00:30 PHT (UTC date 02-28) lands on the wrong day', payload: utcCalendar, check: `SET TimeZone = 'UTC'; ${assert(cutoffIs('2031-03-01 00:30:00+08', 3, '2028-02-23 00:30:00+08'), 'cutoff 2031-03-01 00:30 PHT in the Manila calendar')}`, expectError: 'cutoff 2031-03-01 00:30 PHT in the Manila calendar' },
    { name: 'CONTROL no 3-year floor: p_years 0 cuts at "now - 7 days"', payload: noFloor, check: cutoffChecks, expectError: 'p_years 0 floors to 3' },
    { name: 'CONTROL no 7-day margin', payload: noMargin, check: cutoffChecks, expectError: 'cutoff 2028-02-29 01:30 PHT' },
    { name: 'CONTROL row ages ignored: a selfie shared with a recent sound-off is claimed', payload: noRowAges, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL foreign references ignored: a recent UIR / dar array reference no longer protects', payload: noForeign, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL object timestamps ignored: a backdated row over a fresh object is claimed', payload: noObjectTs, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL soft-deleted guard rows ignored for age', payload: noSoftDeleted, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL voided deployment rows ignored for age', payload: noVoided, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL deployment age without created_at (sounded_off_at only)', payload: soundedOffOnly, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL claim without the retention predicate', payload: claimNoPredicate, check: claimChecks, expectError: 'retention claim: claimed' },
    { name: 'CONTROL thumbnail judged by its own (recent) timestamps: it is no longer claimed with its original', payload: thumbOwnTs, check: thumbChecks, expectError: 'thumb follows original' },
    { name: 'CONTROL R6-B2 foreign references matched against originals only: a UIR naming the thumbnail protects nothing', payload: thumbRefIgnoredForeign, check: thumbRefChecks, expectError: 'a UIR naming the thumbnail must protect the original and the thumbnail' },
    { name: 'CONTROL R6-B2 age rows matched against originals only: a recent sound-off naming the thumbnail is ignored', payload: thumbRefIgnoredAges, check: thumbRefChecks, expectError: 'a recent sound-off naming the thumbnail must keep the pair' },
    { name: 'CONTROL R6-B2 marking matches originals only: a sound-off naming the thumbnail is left unmarked after its photo is deleted', payload: markOriginalsOnly, check: thumbMarkChecks, expectError: 'thumbnail-named row must be marked' },
    { name: 'CONTROL R7-B1 marking ignores a retired thumbnail\'s own name: the standalone thumbnail is deleted, its sound-off never stamped', payload: markNoStandaloneThumb, check: thumbSoloMarkChecks, expectError: 'standalone thumbnail must stamp the row naming it' },
    { name: 'CONTROL mark overwrites an existing stamp (legacy loss re-stamped)', payload: markOverwrites, check: resumeChecks, expectError: 'mark: soundoffs' },
    { name: 'CONTROL mark stamps rows through thumbnail names too', payload: markThumbsToo, check: resumeChecks, expectError: 'thumb row marking' },
    { name: 'CONTROL R1-B1 pair rule dropped: with the thumbnail slot busy the original is claimed alone', payload: noPairRule, setup: pairSetup, race: holdSlotRace(PAIR_T), check: busyThumbChecks, expectError: 'busy thumbnail slot: the original must NOT be claimed alone' },
    { name: 'CONTROL R12-B1 predicate without the ledger exemption: the late thumbnail is judged by its fresh timestamps and is never claimed', payload: lateNoPredicate, setup: lateSetup, check: lateClaimChecks, expectError: 'the thumbnail of a removed original was not claimed' },
    { name: 'CONTROL R12-B1 pre-filter without the ledger exemption: the late thumbnail is never listed', payload: lateNoPrefilter, setup: lateSetup, check: lateCandidateChecks, expectError: 'candidates must add exactly the late thumbnail' },
    { name: 'CONTROL R12-B1 ledger exemption for any purpose: a thumbnail under an orphan-purpose row is swept by retention', payload: lateAnyPurpose, setup: lateSetup, check: lateClaimChecks, expectError: 'was claimed' },
    { name: 'CONTROL R1-B1 pre-filter lists originals only: an orphaned retention thumbnail is never collected', payload: candidatesOriginalsOnly, check: candidatesChecks, expectError: 'candidates must be exactly' },
    {
      name: 'CONTROL marker-forgery trigger removed: an authenticated actor forges the stamp',
      inject: `DROP TRIGGER b_soundoff_retention_marker ON public.guard_soundoffs; DROP TRIGGER b_soundoff_retention_marker ON public.sa_soundoffs; DROP TRIGGER b_soundoff_retention_marker ON public.deployment_soundoffs;`,
      check: forgeryChecks,
      expectError: 'not refused',
    },
    {
      name: 'CONTROL a DTR re-derive trigger that also watches photo_lost_at: the side-effect proof goes red',
      inject: `DROP TRIGGER trg_rederive_dtr_after_update ON public.guard_soundoffs;
        CREATE TRIGGER trg_rederive_dtr_after_update AFTER UPDATE ON public.guard_soundoffs FOR EACH ROW
          WHEN (OLD.photo_lost_at IS DISTINCT FROM NEW.photo_lost_at) EXECUTE FUNCTION public.rederive_dtr_from_soundoff_change();`,
      check: sideEffectChecks,
      expectError: 'the marker UPDATE re-derived the DTR',
    },
    {
      name: 'CONTROL function reopened to authenticated',
      inject: 'GRANT EXECUTE ON FUNCTION public.selfie_retention_preview() TO authenticated;',
      check: grantChecks,
      expectError: 'selfie_retention_preview must be service_role only',
    },
    {
      name: 'CONTROL switch seeded ON',
      payload: mutate(payload, `'low', false, false, ARRAY['in_app']::text[]`, `'low', false, true, ARRAY['in_app']::text[]`, 'switch-on'),
      check: switchChecks,
      expectError: 'must be seeded OFF',
    },

    // ===== #2193: new positive checks (they must pass on the real migration) ============================================================
    { name: '#2193 item 64: mark() scopes by run id and a NULL run id marks every removed retention row', check: markRunScopeChecks, expect: 'pass' },
    { name: '#2193 item 64: mark() touches only removed rows (a claimed row stays claimed, its sound-offs unstamped)', check: markClaimedOnlyChecks, expect: 'pass' },
    { name: '#2193 item 64: a second mark() moves nothing (marked_at kept) and a sound-off row with no photo is never stamped', check: markIdempotentChecks, expect: 'pass' },
    { name: '#2193 item 66: preview cutoff, oldest object and the ledger counts (non-empty ledger)', check: previewExtraChecks, expect: 'pass' },

    // ===== #2193: CONTROLS (each must go RED for its own rule) ==========================================================================
    { name: 'CONTROL #2193 item 58: candidates ignore p_limit (the limit is always 2000)', payload: limitIgnored, check: candidatesChecks, expectError: 'candidates must honour the limit' },
    { name: 'CONTROL #2193 item 58: candidates ignore p_years (always 3 years)', payload: yearsIgnored, check: candidatesChecks, expectError: 'a 10-year cutoff leaves nothing' },
    { name: 'CONTROL #2193 item 58: a future p_now is no longer capped at now()', payload: nowUncapped, check: candidatesChecks, expectError: 'a future p_now must be capped at now()' },
    { name: 'CONTROL #2193 item 58: p_now is ignored (the seam no longer moves the cutoff earlier)', payload: nowIgnored, check: candidatesChecks, expectError: 'an earlier p_now moves the cutoff earlier' },
    { name: 'CONTROL #2193 item 60: the batch cap is not seeded', payload: capKeyGone, check: switchChecks, expectError: 'the batch cap must be seeded' },
    { name: 'CONTROL #2193 item 60: the batch cap is seeded with another value', payload: capValueChanged, check: switchChecks, expectError: 'the batch cap must be seeded' },
    {
      name: 'CONTROL #2193 item 61: a re-apply overwrites an owner\'s ON (ON CONFLICT DO UPDATE on the registry row)',
      setup: ownerSetup, payload: switchOverwritten, check: `${ownerSwitchCheck} ${ownerCapCheck}`, expectError: '#2193 item 61: a re-apply must not switch an owner ON back off',
    },
    {
      name: 'CONTROL #2193 item 61: a re-apply overwrites an owner\'s batch cap (ON CONFLICT DO UPDATE on app_settings)',
      setup: ownerSetup, payload: capOverwritten, check: `${ownerSwitchCheck} ${ownerCapCheck}`, expectError: '#2193 item 61: a re-apply must keep an owner cap',
    },
    { name: 'CONTROL #2193 item 64: mark() ignores the run id', payload: markAnyRun, check: markRunScopeChecks, expectError: '#2193 item 64: another run id marked rows' },
    { name: 'CONTROL #2193 item 64: mark(NULL) marks nothing', payload: markNullRunNone, check: markRunScopeChecks, expectError: '#2193 item 64: a NULL run id must mark every removed retention row' },
    { name: 'CONTROL #2193 item 64: mark() also takes claimed rows (stamps sound-offs before the object is removed)', payload: markNotOnlyRemoved, check: markClaimedOnlyChecks, expectError: '#2193 item 64: mark touched claimed rows that were not removed' },
    { name: 'CONTROL #2193 item 64: mark() takes already-marked rows again', payload: markRemarks, check: markIdempotentChecks, expectError: '#2193 item 64: a second mark moved rows' },
    ...GRANT_FNS_C.map((f) => ({
      name: `CONTROL #2193 item 65: ${fnName(f)} reopened to authenticated`,
      inject: `GRANT EXECUTE ON FUNCTION public.${f} TO authenticated;`, check: grantChecks, expectError: `${fnName(f)} must be service_role only`,
    })),
    { name: 'CONTROL #2193 item 65: selfie_retention_mark reopened to anon', inject: 'GRANT EXECUTE ON FUNCTION public.selfie_retention_mark(uuid) TO anon;', check: grantChecks, expectError: 'selfie_retention_mark must be service_role only' },
    { name: 'CONTROL #2193 item 65: selfie_retention_candidates no longer executable by service_role', inject: 'REVOKE EXECUTE ON FUNCTION public.selfie_retention_candidates(integer,integer,timestamptz) FROM service_role;', check: grantChecks, expectError: 'selfie_retention_candidates must be service_role only' },
    ...READ_PATHS_C.map((f) => ({
      name: `CONTROL #2193 item 65: read path ${fnName(f)} made VOLATILE`,
      inject: `ALTER FUNCTION public.${f} VOLATILE;`, check: grantChecks, expectError: 'the read paths are STABLE',
    })),
    ...['storage_retire_claim(text,text[],text,uuid)', 'selfie_retention_mark(uuid)'].map((f) => ({
      name: `CONTROL #2193 item 65: ${fnName(f)} made STABLE`,
      inject: `ALTER FUNCTION public.${f} STABLE;`, check: grantChecks, expectError: 'claim and mark are VOLATILE',
    })),
    ...DEFINERS_C.map((f) => ({
      name: `CONTROL #2193 item 65: ${fnName(f)} loses its pinned search_path`,
      inject: `ALTER FUNCTION public.${f} SET search_path = public;`, check: grantChecks, expectError: 'definer functions must pin search_path',
    })),
    { name: 'CONTROL #2193 item 65: selfie_retention_preview becomes SECURITY INVOKER', inject: 'ALTER FUNCTION public.selfie_retention_preview() SECURITY INVOKER;', check: grantChecks, expectError: 'definer functions must pin search_path' },
    ...SO_TABLES.map((t) => ({
      name: `CONTROL #2193 item 65: age index of ${t} dropped`,
      inject: `DROP INDEX public.${t}_retention_age_idx;`, check: grantChecks, expectError: 'age indexes',
    })),
    { name: 'CONTROL #2193 item 65: an age index exists but lost its partial predicate (photo_lost_at IS NULL)', setup: 'CREATE INDEX guard_soundoffs_retention_age_idx ON public.guard_soundoffs (submitted_at);', check: grantChecks, expectError: 'age indexes' },
    { name: 'CONTROL #2193 item 66: preview cutoff is computed with another year count', payload: pvCutoff, check: previewExtraChecks, expectError: '#2193 item 66: preview: cutoff' },
    { name: 'CONTROL #2193 item 66: preview eligible count is wrong', payload: pvCount, check: previewChecks, expectError: 'preview: eligible count / bytes' },
    { name: 'CONTROL #2193 item 66: preview eligible bytes are wrong', payload: pvBytes, check: previewChecks, expectError: 'preview: eligible count / bytes' },
    { name: 'CONTROL #2193 item 66: preview eligible_by_year reports wrong bytes', payload: pvYear, check: previewChecks, expectError: 'preview: eligible by year' },
    { name: 'CONTROL #2193 item 66: preview eligible_by_folder reports wrong bytes', payload: pvFolder, check: previewChecks, expectError: 'preview: eligible by folder' },
    { name: 'CONTROL #2193 item 66: preview foreign_references counts one too many', payload: pvForeign, check: previewChecks, expectError: 'preview: foreign references' },
    { name: 'CONTROL #2193 item 66: preview outside_folders also lists paths inside the folders', payload: pvOutside, check: previewChecks, expectError: 'preview: sound-off paths outside the folders' },
    { name: 'CONTROL #2193 item 66: preview missing_objects counts every row as missing', payload: pvMissing, check: previewChecks, expectError: 'preview: missing objects' },
    { name: 'CONTROL #2193 item 66: preview objects_in_folders reports 0 bytes', payload: pvInFolders, check: previewChecks, expectError: 'preview: objects in the folders' },
    { name: 'CONTROL #2193 item 66: preview oldest_object_at reports the newest object', payload: pvOldest, check: previewExtraChecks, expectError: '#2193 item 66: preview: oldest object' },
    { name: 'CONTROL #2193 item 66: preview ledger keys drop the purpose', payload: pvLedger, check: previewExtraChecks, expectError: '#2193 item 66: preview: ledger counts by purpose.state' },
  ],
}
