#!/usr/bin/env node
// Static guard: no migration may append a BARE string literal to an array-typed
// plpgsql variable with `||`.
//
//     problems := problems || 'worker_x has no row';           -- BROKEN
//     problems := problems || format('worker_x has no row');   -- ok
//     problems := problems || 'worker_x has no row'::text;     -- ok
//
// WHY THIS EXISTS. With `problems text[]`, the untyped literal makes Postgres
// resolve `||` as array || array and parse the sentence as an ARRAY LITERAL, so
// the first problem raises `malformed array literal: "worker_x has no row"`. A
// postcondition block exists to LIST every failure; this makes it die on the
// first with an error that names none. It fires only when a check actually
// fails, so CI's replay of the migration (where every check passes) never
// reaches it. The rule, the matcher and its approximations are documented in
// scripts/lib/array-literal-append-matchers.mjs.
//
// WHY A BASELINE, AND WHY IT IS EXACT. Applied migrations already contain this
// shape (the dormant landmine described above). An applied migration records what
// ran and is not edited, so they are ledgered per-file rather than fixed:
//   • more than the entry  → a NEW bare append. Use format('…') or '…'::text,
//     or opt out in place.
//   • fewer than the entry → the MATCHER went blind. That must fail, not read as
//     progress — it is the failure mode every grep-grade guard in this repo has
//     had at least once. The ledgered entries are real text in real files, so
//     they double as the anti-blindness control.
//
// Comments are stripped before scanning, so migrations that DISCUSS the pattern
// are not flagged for talking about it.
//
// Usage:
//   node scripts/check-array-literal-append.mjs
//   node scripts/check-array-literal-append.mjs --print-baseline

import fs from 'node:fs'
import path from 'node:path'
import { findArrayLiteralAppends, optOuts } from './lib/array-literal-append-matchers.mjs'
import { BASELINE } from './lib/array-literal-append-baseline.mjs'

const MIGRATIONS_DIR = path.join('supabase', 'migrations')
const printBaseline = process.argv.includes('--print-baseline')

const files = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => path.join(MIGRATIONS_DIR, f).split(path.sep).join('/'))

const byFile = new Map()
const exempted = []

for (const file of files) {
  const sql = fs.readFileSync(file, 'utf-8')
  const appends = findArrayLiteralAppends(sql)
  if (appends.length === 0) continue
  const exemptions = optOuts(sql)
  if (exemptions.length > 0) {
    exempted.push(`${file} — array-literal-append-ok: ${exemptions.join(', ')}`)
    continue
  }
  byFile.set(file, appends)
}

if (printBaseline) {
  console.log('export const BASELINE = {')
  for (const [file, appends] of [...byFile.entries()].sort()) {
    console.log(`  '${file}': ${appends.length},`)
  }
  console.log('}')
  process.exit(0)
}

const problems = []
let ledgered = 0

for (const file of new Set([...byFile.keys(), ...Object.keys(BASELINE)])) {
  const appends = byFile.get(file) ?? []
  const expected = BASELINE[file] ?? 0

  if (appends.length > expected) {
    const where = appends.map((a) => `      line ${a.line}: ${a.text}  [${a.kind}]`).join('\n')
    problems.push(
      `${file}: ${appends.length} bare-literal array append(s), baseline allows ${expected} — a NEW one was added:\n${where}\n` +
        `      Write format('…') or '…'::text instead of the bare literal. If this one is\n` +
        `      genuinely not an array (the name is reused as text elsewhere in the file), opt\n` +
        `      out in place:  -- array-literal-append-ok: <function> — <why>`,
    )
  } else if (appends.length < expected) {
    problems.push(
      `${file}: ${appends.length} bare-literal array append(s) but the baseline says ${expected}.\n` +
        `      If you removed one, lower the entry in scripts/lib/array-literal-append-baseline.mjs\n` +
        `      (--print-baseline regenerates it). If you did NOT, the matcher has gone blind and\n` +
        `      this run proves nothing — fix scripts/lib/array-literal-append-matchers.mjs.`,
    )
  }
  ledgered += Math.min(appends.length, expected)
}

if (problems.length > 0) {
  console.error(`\nArray bare-literal append guard FAILED (${problems.length} problem(s)):\n`)
  for (const p of problems) console.error(`  • ${p}\n`)
  console.error(
    "Why this matters: `arr := arr || 'some sentence'` makes Postgres read the literal as an ARRAY\n" +
      'literal and raise `malformed array literal: "some sentence"` the first time it runs. In a\n' +
      'postcondition block that only runs when a check FAILS, so CI replay never sees it and the\n' +
      'block dies instead of listing the problems it exists to report.\n',
  )
  process.exit(1)
}

const detail = [
  `${files.length} migrations`,
  `${ledgered} ledgered historical site(s) in ${Object.keys(BASELINE).length} file(s)`,
  exempted.length > 0 ? `${exempted.length} opted out` : null,
]
  .filter(Boolean)
  .join(', ')
console.log(`✓ array bare-literal append guard: no new array || 'literal' appends (${detail})`)
for (const e of exempted) console.log(`  opt-out: ${e}`)
