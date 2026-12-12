#!/usr/bin/env node
// Runs the placeholder-history catalog check (scripts/lib/placeholder-history-invariant.mjs)
// against a live database, and — first — proves that it can still see.
//
//   node scripts/check-placeholder-history.mjs --docker            # auto-find supabase_db_*
//   node scripts/check-placeholder-history.mjs --docker=<container>
//   node scripts/check-placeholder-history.mjs --database-url=postgresql://...
//   node scripts/check-placeholder-history.mjs --print-sql          # paste at prod
//   node scripts/check-placeholder-history.mjs --docker --no-self-test
//   node scripts/check-placeholder-history.mjs --database-url=$SUPABASE_DB_URL \
//     --no-self-test --skip-without-url                            # the weekly prod arm
//
// WHY. addFreeTextGuardToDmc (lib/dmc-add-guard.ts) reuses an orphan same-name placeholder
// employee ONLY when it appears in none of the guard-history tables listed in
// lib/dmc/placeholder-history-inventory.json. A new table with a foreign key into employees
// that nobody classifies silently escapes that reuse check: a placeholder with real history
// in it would be handed to a new same-name person. This check fails on any FK column into
// public.employees that is in neither the `checked` nor the `skipped` list, on any listed
// pair that no longer has an FK, and on any pair listed twice or in both lists.
//
// WHERE. The `replay` job of migration-replay.yml (a from-zero replay, self-test first) and
// the weekly production arm of definer-drift.yml (--no-self-test: the self-test plants DDL,
// which must never touch a live database; the census floor proves the read saw production).
//
// LIMIT. A guard-keyed uuid column with NO foreign key is invisible to a catalog query over
// pg_constraint. This check cannot find it; review a new guard-keyed column by hand.
//
// 🚨 THE SELF-TEST IS THE POINT, AND IT RUNS BY DEFAULT. A catalog query that sees nothing
// reports "every FK classified" over a population of zero. So each shape is MANUFACTURED
// inside a rolled-back transaction and the check must report it; the control case proves
// it does not report what is not there.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'
import { buildFkSql, parseInventory, compareInventory, censusProblems } from './lib/placeholder-history-invariant.mjs'

const argv = process.argv.slice(2)
const arg = (name) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  const eq = hit.indexOf('=')
  return eq === -1 ? true : hit.slice(eq + 1)
}

if (arg('print-sql')) { console.log(buildFkSql()); process.exit(0) }

// Parse the inventory BEFORE any connection logic. It is offline and cheap, and the weekly arm (--skip-without-url)
// exits 0 below when there is no URL: parsing after that point let a malformed inventory pass the arm unread.
// PLACEHOLDER_HISTORY_INVENTORY_FILE is a test seam (scripts/__tests__/check-placeholder-history-order.test.ts).
const inventory = parseInventory(fs.readFileSync(
  process.env.PLACEHOLDER_HISTORY_INVENTORY_FILE ?? new URL('../lib/dmc/placeholder-history-inventory.json', import.meta.url),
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
          `check-placeholder-history: this repo's local stack (${exact}) is not running.\n` +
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
          ? 'check-placeholder-history: no running supabase_db_* container — start one, or pass --docker=<name> / --database-url=...'
          : `check-placeholder-history: ${names.length} supabase_db_* containers running (${names.join(', ')}) — name one with --docker=<container> rather than guessing`,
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
    'check-placeholder-history: SKIPPED — no --database-url and no DATABASE_URL in the environment.\n' +
      '  This arm reads live production and cannot run without it. Add SUPABASE_DB_URL as a\n' +
      '  repository secret (see .github/workflows/definer-drift.yml) to switch it on.\n' +
      '  NOTE: this run verified nothing about production.',
  )
  process.exit(0)
} else {
  console.error('check-placeholder-history: pass --docker[=container], --database-url=..., or set DATABASE_URL (or --print-sql)')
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

function query(setup = '') {
  const out = run(`BEGIN;\n${setup}\nSELECT coalesce(json_agg(t)::text, '[]') FROM (\n${buildFkSql()}\n) t;\nROLLBACK;`)
  const a = out.indexOf('['), b = out.lastIndexOf(']')
  if (a === -1 || b < a) throw new Error(`check-placeholder-history: psql returned no JSON\n${out}`)
  return JSON.parse(out.slice(a, b + 1))
}
const k = (f) => `${f.kind}\t${f.table}\t${f.column}`
const dropFk = (table) => `DO $$ DECLARE n text; BEGIN
  SELECT conname INTO n FROM pg_constraint
   WHERE conrelid = 'public.${table}'::regclass AND contype = 'f' AND confrelid = 'public.employees'::regclass LIMIT 1;
  EXECUTE format('ALTER TABLE public.${table} DROP CONSTRAINT %I', n); END $$;`

export const SELF_TEST_CASES = [
  { name: 'new-unclassified-fk', why: 'a new guard-keyed FK must be caught before it escapes the reuse check',
    setup: 'CREATE TABLE public.zz_phist_t (x uuid REFERENCES public.employees(id));',
    expect: [['unclassified', 'zz_phist_t', 'x']] },
  { name: 'dropped-checked-fk', why: 'a checked entry whose FK is gone is stale', setup: dropFk('dmc_added_guards'),
    expect: [['stale-checked', 'dmc_added_guards', 'guard_id']] },
  { name: 'dropped-skipped-fk', why: 'a skipped entry whose FK is gone is stale', setup: dropFk('employees_status_audit'),
    expect: [['stale-skipped', 'employees_status_audit', 'employee_id']] },
  { name: 'control', why: 'nothing planted, nothing new reported', setup: '', expect: [] },
]

let failed = 0
const baseRows = query()
const baseline = new Set(compareInventory(baseRows, inventory).map(k))
if (arg('no-self-test')) {
  console.log('check-placeholder-history: SELF-TEST SKIPPED (--no-self-test) — a clean result below proves nothing on its own')
} else {
  for (const c of SELF_TEST_CASES) {
    const got = new Set(compareInventory(query(c.setup), inventory).map(k))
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
  if (!failed) console.log(`check-placeholder-history: self-test ${SELF_TEST_CASES.length}/${SELF_TEST_CASES.length} — every planted shape caught, the control stayed silent`)
}
for (const p of censusProblems(baseRows)) { console.error(`check-placeholder-history: ${p}`); failed += 1 }
const live = compareInventory(baseRows, inventory)
if (live.length) {
  console.error(`\nplaceholder-history inventory VIOLATED — ${live.length} finding(s) (classify each in lib/dmc/placeholder-history-inventory.json):`)
  for (const f of live) console.error(`  ${f.kind.padEnd(14)} ${f.table}.${f.column}`)
  failed += 1
}
if (failed) process.exit(1)
console.log(`check-placeholder-history: ✓ ${new Set(baseRows.map((r) => `${r.table}.${r.column}`)).size} FK columns into employees, every one classified exactly once`)
