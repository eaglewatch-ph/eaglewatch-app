#!/usr/bin/env node
// Static guard: no migration may add a RAISE that hands a RETRYABLE SQLSTATE
// (40001 serialization_failure / 40P01 deadlock_detected) to its caller.
//
// WHY THIS EXISTS. `dar_save_entry_locked` reported an optimistic-lock conflict
// with `RAISE … USING ERRCODE = '40001'`. That is the code the docs tell clients
// to retry on, and PostgREST retried it WITHOUT BOUND: eleven of its backends
// re-issued the statement in fresh transactions ~13ms apart and kept going for
// SIX DAYS after the browser that started them had gone — production CPU pinned,
// 98.5% of every transaction on the database a rollback (304.6M rollbacks vs
// 4.8M commits), the whole PostgREST pool held. The application had made about
// fifteen requests. Only this SQLSTATE class loops.
//
// A serialization failure raised by POSTGRES is normal and is what the code is
// for. This guard is about the hand-written RAISE: an optimistic lock should
// return a conflict FLAG on a committed transaction, which is what
// 20260911090000 changed this one to. Zero functions in the database raise it
// today (measured on prod 2026-09-11) — the point is to keep it that way.
//
// WHY A BASELINE, AND WHY IT IS EXACT. Three applied migrations contain the old
// raise. An applied migration records what ran and is not edited, so they are
// ledgered per-file rather than fixed:
//   • more than the entry  → a NEW raise. Fix it, or opt out in place.
//   • fewer than the entry → the MATCHER went blind. That must fail, not read as
//     progress — it is the failure mode every grep-grade guard in this repo has
//     had at least once. Those three entries are therefore also the
//     anti-blindness control: real ERRCODE text that must keep being found.
//
// Comments are stripped before scanning, so the several migrations that DISCUSS
// the incident are not flagged for talking about it — including 20260911090000,
// which quotes the old RAISE verbatim in its header.
//
// Usage:
//   node scripts/check-serialization-raise.mjs
//   node scripts/check-serialization-raise.mjs --print-baseline

import fs from 'node:fs'
import path from 'node:path'
import { findRetryableRaises, optOuts } from './lib/serialization-raise-matchers.mjs'
import { BASELINE } from './lib/serialization-raise-baseline.mjs'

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
  const raises = findRetryableRaises(sql)
  if (raises.length === 0) continue
  const exemptions = optOuts(sql)
  if (exemptions.length > 0) {
    exempted.push(`${file} — serialization-raise-ok: ${exemptions.join(', ')}`)
    continue
  }
  byFile.set(file, raises)
}

if (printBaseline) {
  console.log('export const BASELINE = {')
  for (const [file, raises] of [...byFile.entries()].sort()) {
    console.log(`  '${file}': ${raises.length},`)
  }
  console.log('}')
  process.exit(0)
}

const problems = []
let ledgered = 0

for (const file of new Set([...byFile.keys(), ...Object.keys(BASELINE)])) {
  const raises = byFile.get(file) ?? []
  const expected = BASELINE[file] ?? 0

  if (raises.length > expected) {
    const where = raises.map((r) => `      line ${r.line}: ${r.text}  [${r.kind}]`).join('\n')
    problems.push(
      `${file}: ${raises.length} retryable-SQLSTATE raise(s), baseline allows ${expected} — a NEW one was added:\n${where}\n` +
        `      Return a conflict flag on a committed transaction instead of raising, the way\n` +
        `      20260911090000 reshaped dar_save_entry_locked. If this raise is genuinely\n` +
        `      deliberate, opt out in place:  -- serialization-raise-ok: <function> — <why>`,
    )
  } else if (raises.length < expected) {
    problems.push(
      `${file}: ${raises.length} retryable-SQLSTATE raise(s) but the baseline says ${expected}.\n` +
        `      If you removed one, lower the entry in scripts/lib/serialization-raise-baseline.mjs\n` +
        `      (--print-baseline regenerates it). If you did NOT, the matcher has gone blind and\n` +
        `      this run proves nothing — fix scripts/lib/serialization-raise-matchers.mjs.`,
    )
  }
  ledgered += Math.min(raises.length, expected)
}

if (problems.length > 0) {
  console.error(`\nRetryable-SQLSTATE raise guard FAILED (${problems.length} problem(s)):\n`)
  for (const p of problems) console.error(`  • ${p}\n`)
  console.error(
    'Why this matters: 40001 / 40P01 tell every layer above Postgres "transient, retry me".\n' +
      'PostgREST retries them without bound and the retry OUTLIVES the HTTP request — that is how\n' +
      'one wedged browser tab pinned production CPU for six days with ~15 requests.\n' +
      'See scripts/lib/serialization-raise-matchers.mjs for the rule.\n',
  )
  process.exit(1)
}

const detail = [
  `${files.length} migrations`,
  `${ledgered} ledgered historical raise(s) in ${Object.keys(BASELINE).length} file(s)`,
  exempted.length > 0 ? `${exempted.length} opted out` : null,
]
  .filter(Boolean)
  .join(', ')
console.log(`✓ retryable-SQLSTATE raise guard: no new 40001/40P01 raises (${detail})`)
for (const e of exempted) console.log(`  opt-out: ${e}`)
