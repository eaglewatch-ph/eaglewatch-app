#!/usr/bin/env node
// Static guard: a trigger function that writes to an RLS-enabled table with no
// write policy must be SECURITY DEFINER.
//
// WHY THIS RULE EXISTS
// A trigger function that is *not* SECURITY DEFINER runs its writes under the
// **caller's** RLS. When the target table has RLS on but no policy for that
// command, the write matches **zero rows and returns no error**. Postgres does
// not warn; plpgsql bodies essentially never check `GET DIAGNOSTICS ROW_COUNT`.
//
// `awol_auto_offramp()` shipped that way and its `UPDATE public.awol_cases`
// silently no-opped for ~3 months (PR #1003, 66 cases left open). The reason it
// survived review AND three months of production: `service_role` has
// `rolbypassrls`, so every cron and every `createAdminClient()` path is immune.
// Only human `authenticated` sessions hit it — so the surface looks healthy from
// every automated angle, and the obvious investigation ("check the cron") finds
// nothing wrong.
//
// HOW IT WORKS
// `supabase/migrations/` is replayed in stamp order (see
// `scripts/lib/trigger-rls-matchers.mjs:buildModel`) to derive four facts:
// which tables have RLS on, which have a live write policy, which functions are
// bound as triggers, and what each of those functions writes. Any (invoker
// trigger fn -> writeless RLS table) pair is a finding.
//
// THE FIX when this fires is SECURITY DEFINER **on the function**, never a write
// policy on the table: a policy hands every session a hand-edit path the app
// layer deliberately doesn't have. Keep the `SET search_path` pin (mandatory on
// a definer function) and the `REVOKE EXECUTE … FROM public, anon, authenticated`.
//
// OPT-OUT, in place only, reason mandatory — put it in the migration that
// defines the function:
//   -- trigger-rls-ok: <why this write genuinely cannot be blocked>
// Deliberately narrow: it exempts the *file*, and the only legitimate use is a
// function whose writes are all guarded some other way. If you reach for it,
// say why in the reason — `--list` prints every one.
//
// THE REPO IS NOT THE WHOLE SCHEMA, AND THE GUARD SAYS SO
// This database predates migration discipline. 55 tables have a write policy on
// prod that no `CREATE POLICY` in `supabase/migrations/` declares, and two
// triggers exist with no `CREATE TRIGGER` anywhere — the same gap that forced
// `000_bootstrap_out_of_band.sql` to exist. A pure replay therefore reported 8
// false positives on its first run and buried the rule in noise.
//
// `scripts/lib/trigger-rls-oob.json` records exactly that repo-vs-prod gap (a
// list of known divergences, never a list of answers), with the catalog queries
// that regenerate it. With it applied the model's writeless-RLS set matches the
// live catalog **exactly** — 49/49 as of 2026-08-27 — plus three `_backup_*`
// scratch tables that migrations create and never drop.
//
// VALIDATION — this guard is grep-grade and its bugs are silent, so it is
// cross-checked against the live catalog rather than trusted:
//   * `--stats` prints the model's cardinalities; a collapse to zero of any of
//     them is a broken scan, not a safer schema, and is a hard failure.
//   * `--reconcile` prints the model's writeless-RLS set and its trigger
//     functions, ready to diff against the catalog queries in the JSON file.
//     Re-run it whenever a migration touches RLS, a policy, or a trigger.
//   * any trigger function bound by a migration but *defined* nowhere in one is
//     a hard failure unless it is listed in the JSON — a body the guard cannot
//     read is a hole, and holes must be explicit.
//
// Usage: node scripts/check-trigger-rls-writes.mjs [--stats] [--list] [--reconcile]

import fs from 'node:fs'
import path from 'node:path'
import {
  buildModel,
  writelessRlsTables,
  findOffenders,
  reasonFor,
  OPT_OUT,
} from './lib/trigger-rls-matchers.mjs'

const DIR = path.join(process.cwd(), 'supabase', 'migrations')
const OOB_PATH = path.join(process.cwd(), 'scripts', 'lib', 'trigger-rls-oob.json')

const showStats = process.argv.includes('--stats')
const showList = process.argv.includes('--list')
const showReconcile = process.argv.includes('--reconcile')

const oob = JSON.parse(fs.readFileSync(OOB_PATH, 'utf8'))

const files = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()

const migrations = files.map((file) => ({
  file,
  sql: fs.readFileSync(path.join(DIR, file), 'utf8'),
}))

// Exemptions are read from RAW sql on purpose: the model's SQL is
// comment-stripped, and the marker IS a comment. `check-shell-tap-targets`
// shipped exactly this bug (#953) — the in-tag `tap-ok:` was tested against
// comment-stripped source, so the marker was blanked before it was ever read.
const exempt = new Map()
for (const { file, sql } of migrations) {
  const m = OPT_OUT.exec(sql)
  // A block-comment marker carries its terminator into the capture; trim it so
  // the reported reason reads the same for both spellings.
  if (m) exempt.set(file, m[1].replace(/\s*\*\/\s*$/, '').trim())
}

if (showList) {
  if (exempt.size === 0) console.log('check-trigger-rls-writes: no exemptions')
  for (const [file, reason] of exempt) console.log(`  ${file}: ${reason}`)
  process.exit(0)
}

const model = buildModel(migrations)

// Apply the reconciliation snapshot BEFORE any judging.
// (a) Bindings prod has that no migration declares — these ADD coverage.
for (const [fn, tables] of Object.entries(oob.triggerBindingsOutOfBand ?? {})) {
  if (!model.triggerFns.has(fn)) model.triggerFns.set(fn, new Set())
  for (const t of tables) model.triggerFns.get(fn).add(t)
}
// (b) Tables prod gave a write policy out-of-band — these SUPPRESS findings, so
//     a wrong entry is a permanent blind spot. See the file's own warning.
for (const table of oob.writePolicyOutOfBand ?? []) {
  if (!model.writePolicies.has(table)) model.writePolicies.set(table, new Set())
  model.writePolicies.get(table).add('__out_of_band__')
}

const writeless = writelessRlsTables(model)
const allOffenders = findOffenders(model)
const problems = allOffenders.filter((o) => !exempt.has(o.file))

// A function bound as a trigger whose CREATE FUNCTION is in no migration cannot
// be judged — the guard has no body to read. That is a hole, and the one thing
// this guard must never do is let a hole be silent, so an unlisted one fails the
// build until somebody looks at the catalog and records what they found.
const unjudgeable = [...model.triggerFns.keys()].filter(
  (fn) => !model.functions.has(fn) && !(fn in (oob.functionsBoundButNotDefined ?? {})),
)

if (showReconcile) {
  console.log('# writeless RLS tables per the model (diff vs the catalog query in trigger-rls-oob.json)')
  console.log(JSON.stringify([...writeless].sort(), null, 1))
  console.log('\n# trigger functions per the model — name: DEFINER|invoker|UNKNOWN')
  for (const fn of [...model.triggerFns.keys()].sort()) {
    const def = model.functions.get(fn)
    const flag = !def ? 'UNKNOWN (defined out-of-band)' : def.securityDefiner ? 'DEFINER' : 'invoker'
    console.log(`  ${fn}: ${flag}  [on ${[...model.triggerFns.get(fn)].sort().join(', ')}]`)
  }
  process.exit(0)
}

if (showStats) {
  const invokerTriggerFns = [...model.triggerFns.keys()].filter(
    (fn) => model.functions.get(fn) && !model.functions.get(fn).securityDefiner,
  )
  console.log(`  migrations scanned      ${migrations.length}`)
  console.log(`  tables with RLS on      ${model.rlsEnabled.size}`)
  console.log(`  ... and no write policy ${writeless.size}`)
  console.log(`  functions defined       ${model.functions.size}`)
  console.log(`  bound as triggers       ${model.triggerFns.size}`)
  console.log(`  ... SECURITY INVOKER    ${invokerTriggerFns.length}`)
  console.log(`  out-of-band suppressed  ${(oob.writePolicyOutOfBand ?? []).length} table(s)`)
  console.log(`  exemptions              ${exempt.size}`)
  console.log(`  findings                ${allOffenders.length} (${problems.length} unexempt)`)
}

// A model that saw nothing reports nothing. Every one of these counts is
// non-zero on any checkout of this repo, so a zero means the scan broke — a
// renamed directory, a stripper that ate the files, a matcher that stopped
// matching — not that the codebase got safer.
const sanity = [
  ['migrations', migrations.length],
  ['tables with RLS enabled', model.rlsEnabled.size],
  ['writeless RLS tables', writeless.size],
  ['trigger-bound functions', model.triggerFns.size],
]
for (const [what, count] of sanity) {
  if (count === 0) {
    console.error(
      `check-trigger-rls-writes: FAIL — model found 0 ${what}. The scan is broken, ` +
        `not the schema. Run with --stats.`,
    )
    process.exit(1)
  }
}

if (unjudgeable.length > 0) {
  console.error('check-trigger-rls-writes: FAIL\n')
  for (const fn of unjudgeable) {
    console.error(
      `  • ${fn}() is bound as a trigger (on ${[...model.triggerFns.get(fn)].sort().join(', ')}) ` +
        `but no migration defines it, so this guard cannot read its body. Check the live ` +
        `catalog (prosecdef + does the body write anything) and record the answer under ` +
        `functionsBoundButNotDefined in scripts/lib/trigger-rls-oob.json — or, better, add ` +
        `a migration that takes ownership of the function.`,
    )
  }
  console.error(`\n${unjudgeable.length} unjudgeable trigger function(s).`)
  process.exit(1)
}

if (problems.length > 0) {
  console.error('check-trigger-rls-writes: FAIL\n')
  for (const p of problems) console.error(`  • ${p.file}: ${reasonFor(p)}`)
  console.error(
    `\n${problems.length} problem(s). See scripts/check-trigger-rls-writes.mjs header for the fix pattern.`,
  )
  process.exit(1)
}

console.log(
  `check-trigger-rls-writes: OK (${model.triggerFns.size} trigger functions, ` +
    `${writeless.size} writeless RLS tables, ${exempt.size} exemption(s))`,
)
