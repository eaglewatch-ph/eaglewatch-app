#!/usr/bin/env node
// Runs the orphan-photo-reference catalog check (scripts/lib/orphan-photo-ref-invariant.mjs)
// against a live database, and — first — proves that it can still see.
//
//   node scripts/check-orphan-photo-refs.mjs --docker            # auto-find supabase_db_*
//   node scripts/check-orphan-photo-refs.mjs --docker=<container>
//   node scripts/check-orphan-photo-refs.mjs --database-url=postgresql://...
//   node scripts/check-orphan-photo-refs.mjs --print-sql          # paste at prod
//   node scripts/check-orphan-photo-refs.mjs --docker --no-self-test
//   node scripts/check-orphan-photo-refs.mjs --database-url=$SUPABASE_DB_URL \
//     --no-self-test --skip-without-url                            # the weekly prod arm
//
// WHY. The nightly cron app/api/cron/cleanup-orphan-storage permanently deletes every photos-bucket object that
// public.get_orphan_storage_paths() does not see referenced. Three photo columns (deployment_soundoffs.photo_url,
// inspection_answers.photo_url, dar_entries.photo_urls) were never in its list, so on 2026-10-09 the cron had deleted
// referenced photos — four arrival photos among them — and nothing noticed until a person opened the page. Migrations
// 20261008221500 and 20261009103000 fixed the list; this check makes sure the NEXT photo column cannot be forgotten.
// It fails on any column that looks like a storage reference (see NAME_PATTERN) that is neither read by the function nor
// listed in lib/storage/orphan-photo-ref-inventory.json with a reason, on a skipped column that the function also reads,
// on a skipped column that no longer exists, and on a function arm that reads a column that does not exist.
// It also fails (encoded-object-name) on any photos-bucket storage.objects row whose name encodeURI would escape (a space,
// non-ASCII, '%' ...). Since 20261019121500 (#1503) the function compares raw ∪ percent-decoded paths, so such an object is
// no longer deleted while referenced; the check stays as a belt-and-braces tripwire (safe-extension.ts stops new ones,
// production held none on 2026-10-13, other code comparing a URL with an object name may not decode). It reds the day one
// appears (the weekly prod arm reads the count read-only, no DDL).
//
// WHERE. The `replay` job of migration-replay.yml (a from-zero replay, self-test first) and the weekly production arm of
// definer-drift.yml (--no-self-test: the self-test plants DDL, which must never touch a live database; the census floors
// prove the read saw production).
//
// LIMIT. A photo column whose name matches none of the patterns, a column of another type (a uuid pointing at a file row),
// or a reference stored INSIDE jsonb is invisible to this check — review a new photo-bearing column by hand.
//
// 🚨 THE SELF-TEST IS THE POINT, AND IT RUNS BY DEFAULT. A catalog query that sees nothing reports "every column is
// accounted for" over a population of zero. So each shape is MANUFACTURED inside a rolled-back transaction and the check
// must report it; the control case proves it does not report what is not there.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'
import {
  buildCandidatesSql, parseReferencedPairs, parseReferencedArms, parseInventory, compareInventory, censusProblems, encodedObjectFindings,
  registryFindings, registryCensusProblems,
} from './lib/orphan-photo-ref-invariant.mjs'

const argv = process.argv.slice(2)
const arg = (name) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  const eq = hit.indexOf('=')
  return eq === -1 ? true : hit.slice(eq + 1)
}

if (arg('print-sql')) { console.log(buildCandidatesSql()); process.exit(0) }

// Parse the inventory BEFORE any connection logic. It is offline and cheap, and the weekly arm (--skip-without-url)
// exits 0 below when there is no URL: parsing after that point let a malformed inventory pass the arm unread.
// ORPHAN_PHOTO_REF_INVENTORY_FILE is a test seam (scripts/__tests__/check-orphan-photo-refs-order.test.ts).
const inventory = parseInventory(fs.readFileSync(
  process.env.ORPHAN_PHOTO_REF_INVENTORY_FILE ?? new URL('../lib/storage/orphan-photo-ref-inventory.json', import.meta.url),
  'utf8',
))

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------
const dockerArg = arg('docker')
const urlArg = arg('database-url') ?? process.env.DATABASE_URL

let psqlArgv
if (dockerArg) {
  let container = typeof dockerArg === 'string' ? dockerArg : ''
  if (!container) {
    // Prefer THIS repo's project by name. A developer machine routinely has
    // another Supabase project's stack up (supabase_db_<other>), and silently
    // asserting this repo's invariant against someone else's catalog is the
    // most confusing possible failure — it would report findings that are not
    // ours, or a clean run over a database that never replayed our migrations.
    const projectId = (/^\s*project_id\s*=\s*"([^"]+)"/m.exec(
      fs.readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8'),
    ) ?? [])[1]
    if (projectId) {
      const exact = `supabase_db_${projectId}`
      const up = execFileSync('docker', ['ps', '--filter', `name=^${exact}$`, '--format', '{{.Names}}'], {
        encoding: 'utf8',
      }).trim()
      if (up !== exact) {
        console.error(
          `check-orphan-photo-refs: this repo's local stack (${exact}) is not running.\n` +
            "Start it with `supabase start` + `supabase db reset`, or name a database explicitly with " +
            '--docker=<container> / --database-url=... . Refusing to fall back to whatever ' +
            'other supabase_db_* stack happens to be up: asserting this repo invariant against ' +
            'another project catalog reports findings that are not ours, or a clean run over a ' +
            'database that never replayed our migrations.',
        )
        process.exit(2)
      }
      container = exact
    }
  }
  if (!container) {
    const names = execFileSync('docker', ['ps', '--filter', 'name=supabase_db_', '--format', '{{.Names}}'], {
      encoding: 'utf8',
    })
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    if (names.length !== 1) {
      console.error(
        names.length === 0
          ? 'check-orphan-photo-refs: no running supabase_db_* container — start one, or pass --docker=<name> / --database-url=...'
          : `check-orphan-photo-refs: ${names.length} supabase_db_* containers running (${names.join(', ')}) — name one with --docker=<container> rather than guessing`,
      )
      process.exit(2)
    }
    container = names[0]
  }
  psqlArgv = ['docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-']]
} else if (urlArg && urlArg !== true) {
  psqlArgv = ['psql', [urlArg, '-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-']]
} else if (arg('skip-without-url')) {
  // For the SCHEDULED production arm only (.github/workflows/definer-drift.yml).
  // Same bargain audit-definer-drift.mjs already strikes with its two secrets: a
  // weekly job that is red purely because a credential has not been added yet
  // opens a tripwire issue every Monday, and a tripwire nobody believes is worse
  // than no tripwire. Adding the secret is what switches the arm on.
  //
  // Never pass this on a PR path — there a missing connection means the guard
  // did not run, and exit 2 is the correct, loud answer.
  console.log(
    'check-orphan-photo-refs: SKIPPED — no --database-url and no DATABASE_URL in the environment.\n' +
      '  This arm reads live production and cannot run without it. Add SUPABASE_DB_URL as a\n' +
      '  repository secret (see .github/workflows/definer-drift.yml) to switch it on.\n' +
      '  NOTE: this run verified nothing about production.',
  )
  process.exit(0)
} else {
  console.error('check-orphan-photo-refs: pass --docker[=container], --database-url=..., or set DATABASE_URL (or --print-sql)')
  process.exit(2)
}

/** Run SQL, return stdout. Throws with the server error text on failure. */
function run(sql) {
  try {
    return execFileSync(psqlArgv[0], psqlArgv[1], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim()
    throw new Error(out || String(e))
  }
}

/** One round trip: optional planted DDL, then the catalog query, all rolled back. Returns the parsed catalog + function. */
function read(setup = '') {
  const out = run(`BEGIN;\n${setup}\nSELECT coalesce(json_agg(t)::text, '[]') FROM (\n${buildCandidatesSql()}\n) t;\nROLLBACK;`)
  const a = out.indexOf('['), b = out.lastIndexOf(']')
  if (a === -1 || b < a) throw new Error(`check-orphan-photo-refs: psql returned no JSON\n${out}`)
  const rows = JSON.parse(out.slice(a, b + 1))
  const fn = rows.find((r) => r.kind === 'function')
  if (!fn?.def) throw new Error('check-orphan-photo-refs: the query returned no get_orphan_storage_paths body')
  const candidates = rows.filter((r) => r.kind === 'candidate')
  return {
    candidates,
    existing: rows.filter((r) => r.kind === 'candidate' || r.kind === 'column'),
    encoded: encodedObjectFindings(rows),
    fnDef: fn.def,
    referenced: parseReferencedPairs(fn.def),
    arms: parseReferencedArms(fn.def),
    registry: rows.filter((r) => r.kind === 'registry'),
    triggers: rows.filter((r) => r.kind === 'trigger'),
  }
}
const findingsOf = (cat) => [
  ...compareInventory(cat.candidates, cat.referenced, inventory, cat.existing),
  ...registryFindings(cat.arms, cat.registry, cat.triggers),
  ...cat.encoded,
]
const k = (f) => `${f.kind}\t${f.table}\t${f.column}`

// Removes the sa_soundoffs arm from the live function (inside the rolled-back transaction) — the shape of the original bug:
// a function that stopped reading a column that still exists. Raises if the arm text is not found, so the case cannot pass
// vacuously when the function is reformatted.
const dropFunctionArm = `DO $$ DECLARE d text; n text; BEGIN
  d := pg_get_functiondef('public.get_orphan_storage_paths(integer)'::regprocedure);
  n := regexp_replace(d, '\\n[ \\t]*UNION( ALL)? SELECT (regexp_replace\\(photo_url,[^\\n]*|photo_url AS ref )FROM public\\.sa_soundoffs WHERE[^\\n]*', '');
  IF n = d THEN RAISE EXCEPTION 'self-test could not remove the sa_soundoffs arm from get_orphan_storage_paths'; END IF;
  EXECUTE n; END $$;`

function plantObject(name) {
  return `INSERT INTO storage.buckets (id, name) VALUES ('photos', 'photos') ON CONFLICT (id) DO NOTHING;
INSERT INTO storage.objects (bucket_id, name) VALUES ('photos', '${name}');`
}

// Case 3 renames sa_soundoffs.photo_url rather than deployment_soundoffs.photo_url: sa_soundoffs has been read by the function
// since the first version, so the case also proves itself against a database that has not yet replayed the newest migrations.
export const SELF_TEST_CASES = [
  { name: 'new-table-photo-column', why: 'a new table with a photo column must be caught before the cron deletes its photos',
    setup: 'CREATE TABLE public.zz_oprefs_t (photo_url text);',
    expect: [['unreferenced', 'zz_oprefs_t', 'photo_url']] },
  { name: 'new-column-on-referenced-table', why: 'a new column on a table the function already reads is the easiest one to forget',
    setup: 'ALTER TABLE public.guard_soundoffs ADD COLUMN zz_evidence_urls text[];',
    expect: [['unreferenced', 'guard_soundoffs', 'zz_evidence_urls']] },
  { name: 'renamed-referenced-column', why: 'a rename leaves the function reading a column that is gone: the parse must join the catalog',
    setup: 'ALTER TABLE public.sa_soundoffs RENAME COLUMN photo_url TO zz_photo_url;',
    // the barrier trigger's UPDATE OF list follows the rename (attnum), its arguments and the registry still say photo_url
    expect: [['unreferenced', 'sa_soundoffs', 'zz_photo_url'], ['dangling-reference', 'sa_soundoffs', 'photo_url'],
      ['trigger-columns', 'sa_soundoffs', 'photo_url'], ['trigger-columns', 'sa_soundoffs', 'zz_photo_url']] },
  { name: 'function-stops-reading-a-column', why: 'an arm deleted from the function strands a live column — the original bug',
    setup: dropFunctionArm,
    expect: [['unreferenced', 'sa_soundoffs', 'photo_url'], ['registry-extra', 'sa_soundoffs', 'photo_url']] },
  { name: 'dropped-skipped-column', why: 'a skipped entry whose column is gone is stale',
    setup: 'ALTER TABLE public.training_modules DROP COLUMN notebooklm_url CASCADE;',
    expect: [['stale-skipped', 'training_modules', 'notebooklm_url']] },
  // storage.objects needs only bucket_id + name (id defaults). The bucket row is created if a replay has none; all of it rolls back.
  { name: 'object-name-encodeuri-escapes', why: 'getPublicUrl percent-encodes the key; the cleanup now decodes (20261019121500) but a name encodeURI escapes is never expected and means a writer bypassed safeExtension',
    setup: plantObject('guard-soundoffs/selftest/1.my photo'),
    expect: [['encoded-object-name', 'storage.objects', 'photos']] },
  { name: 'object-name-clean', why: 'a plain key must not be reported: the tripwire must not cry wolf on every object',
    setup: plantObject('guard-soundoffs/selftest/1.jpg'), expect: [] },
  // The retirement barrier (20261019121900): a registry table without its trigger, a narrowed trigger, and a registry that drifts from the function.
  { name: 'barrier-trigger-dropped', why: 'a registry table whose barrier trigger is gone lets a retired object be referenced again',
    setup: 'DROP TRIGGER a_storage_ref_not_retired ON public.guard_uirs;',
    expect: [['trigger-missing', 'guard_uirs', '-']] },
  { name: 'barrier-trigger-narrowed', why: 'a trigger that stopped watching a registry column (array photo_urls) is the quiet way to lose coverage',
    setup: `DROP TRIGGER a_storage_ref_not_retired ON public.guard_uirs;
CREATE TRIGGER a_storage_ref_not_retired BEFORE INSERT OR UPDATE OF photo_url ON public.guard_uirs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_storage_ref_not_retired('photo_url', 'scalar', 'photos');`,
    expect: [['trigger-columns', 'guard_uirs', 'photo_urls'], ['trigger-args', 'guard_uirs', 'photo_urls']] },
  { name: 'barrier-trigger-wrong-timing', why: 'an AFTER trigger cannot refuse the write: only a BEFORE ROW INSERT OR UPDATE trigger counts',
    setup: `DROP TRIGGER a_storage_ref_not_retired ON public.guard_uirs;
CREATE TRIGGER a_storage_ref_not_retired AFTER INSERT OR UPDATE OF photo_url, photo_urls ON public.guard_uirs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_storage_ref_not_retired('photo_url', 'scalar', 'photos', 'photo_urls', 'array', 'photos');`,
    expect: [['trigger-type', 'guard_uirs', '-']] },
  { name: 'barrier-on-unregistered-table', why: 'the barrier on a table the registry does not know means the two lists drifted',
    setup: `CREATE TABLE public.zz_oprefs_t2 (photo_url text);
CREATE TRIGGER a_storage_ref_not_retired BEFORE INSERT OR UPDATE OF photo_url ON public.zz_oprefs_t2
  FOR EACH ROW EXECUTE FUNCTION public.enforce_storage_ref_not_retired('photo_url', 'scalar', 'photos');`,
    expect: [['unreferenced', 'zz_oprefs_t2', 'photo_url'], ['trigger-extra', 'zz_oprefs_t2', '-']] },
  { name: 'control', why: 'nothing planted, nothing new reported', setup: '', expect: [] },
]

let failed = 0
const base = read()
const baseline = new Set(findingsOf(base).map(k))
if (arg('no-self-test')) {
  console.log('check-orphan-photo-refs: SELF-TEST SKIPPED (--no-self-test) — a clean result below proves nothing on its own')
} else {
  for (const c of SELF_TEST_CASES) {
    const got = new Set(findingsOf(read(c.setup)).map(k))
    const want = new Set([...baseline, ...c.expect.map((e) => e.join('\t'))])
    const missing = [...want].filter((x) => !got.has(x))
    const extra = [...got].filter((x) => !want.has(x))
    if (missing.length || extra.length) {
      failed += 1
      console.error(`\n✗ self-test ${c.name} — ${c.why}`)
      for (const m of missing) console.error(`    NOT REPORTED (the check is blind to this): ${m.replace(/\t/g, '  ')}`)
      for (const x of extra) console.error(`    REPORTED BUT NOT EXPECTED: ${x.replace(/\t/g, '  ')}`)
    }
  }
  if (!failed) console.log(`check-orphan-photo-refs: self-test ${SELF_TEST_CASES.length}/${SELF_TEST_CASES.length} — every planted shape caught, the control stayed silent`)
}
for (const p of [...censusProblems(base.candidates, base.referenced, base.fnDef), ...registryCensusProblems(base.registry, base.triggers)]) { console.error(`check-orphan-photo-refs: ${p}`); failed += 1 }
const live = findingsOf(base)
if (live.length) {
  console.error(`\norphan-photo-ref inventory VIOLATED — ${live.length} finding(s). The nightly cleanup deletes any photos-bucket object get_orphan_storage_paths() does not read:`)
  console.error('  unreferenced        a photo-like column the function does not read — add an arm in a new migration, or list it in lib/storage/orphan-photo-ref-inventory.json with a reason')
  console.error('  dangling-reference  the function reads a column that does not exist — fix the arm')
  console.error('  registry-*          storage_reference_arms() (the retirement registry, 20261019121900) differs from the arms of get_orphan_storage_paths — a new migration must keep them equal (column and kind)')
  console.error('  trigger-*           a registry table lacks its enabled BEFORE INSERT OR UPDATE OF <columns> a_storage_ref_not_retired trigger, or the trigger watches / carries other columns than the registry')
  console.error('  encoded-object-name a photos-bucket object whose name encodeURI would escape: getPublicUrl() percent-encodes the key. get_orphan_storage_paths() decodes since 20261019121500 (#1503), so the nightly cleanup should still see it as referenced, but no writer should produce such a name (lib/storage/safe-extension.ts) — find the upload path that bypassed safeExtension, and confirm the object is still listed as referenced')
  for (const f of live) {
    console.error(f.kind === 'encoded-object-name'
      ? `  ${f.kind.padEnd(19)} ${f.count} object(s) in bucket photos, e.g. ${f.examples.map((n) => JSON.stringify(n)).join(', ')}`
      : `  ${f.kind.padEnd(19)} ${f.table}.${f.column}`)
  }
  failed += 1
}
if (failed) process.exit(1)
console.log(`check-orphan-photo-refs: ✓ ${base.candidates.length} candidate photo columns, ${base.referenced.length} read by get_orphan_storage_paths, the rest classified in the inventory`)
