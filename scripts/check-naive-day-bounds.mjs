#!/usr/bin/env node
// scripts/check-naive-day-bounds.mjs — `npm run lint:day-bounds`
//
// Enforce the half of docs/agent-guide/architecture.md#a5 that `lint:tz` cannot see: a PHT
// day filtered with a NAIVE bound — `${date}T00:00:00.000Z` / `${date}T23:59:59.999Z`
// / `date + 'T23:59:59'` — reads as UTC midnight, which is 08:00 PHT. The range
// drops the first eight hours of the PHT day and bleeds in eight hours of the
// previous one. The fix is `phtDayBoundsUtc(date)` (lib/datetime/pht.ts) or an
// explicit `+08:00`. The matchers and every exemption live in
// `scripts/lib/naive-day-bounds-matchers.mjs`.
//
// WHY A BASELINE, AND WHY IT IS EXACT. The rule was written in 2026-08 with the
// note "existing naive bounds on server-generated timestamp columns are not
// urgent — but don't add new ones". Nothing enforced the second half, so the
// legacy count sat at 75 sites in 45 files with no pressure in either
// direction. This guard records that legacy per file in
// `scripts/lib/naive-day-bounds-baseline.mjs` and requires the count in every
// file to EQUAL its entry:
//
//   • more than the entry  → a NEW naive bound. Use the helper, or opt out in
//                            place with `// day-bounds-ok: <reason>`.
//   • fewer than the entry → you fixed one (thank you). Lower the entry in the
//                            same PR. This direction is not politeness: a
//                            matcher that goes blind to a shape reports FEWER
//                            hits, and an exact count is the only thing that
//                            makes that visible instead of looking like progress
//                            (the guard family's failure mode — see
//                            eaglewatch-static-guards, "a matcher that matches
//                            nothing prints a clean run").
//   • a file in the baseline that is no longer tracked → remove the entry.
//   • a `-08:00` offset → always red, never baselined (a sign typo).
//
// New code never adds to the baseline. It is a ledger of debt, not an allowlist.
//
// Usage:
//   node scripts/check-naive-day-bounds.mjs                 # scan tracked app/ components/ lib/
//   node scripts/check-naive-day-bounds.mjs <file...>       # scan specific files (no baseline)
//   node scripts/check-naive-day-bounds.mjs --print-baseline # emit the map for the baseline file
// Exit 1 on any finding, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { analyzeSource } from './lib/naive-day-bounds-matchers.mjs'
import { BASELINE } from './lib/naive-day-bounds-baseline.mjs'

const FIX = '  Fix: `phtDayBoundsUtc(date)` from lib/datetime/pht.ts (gte/lte pair), or an explicit `+08:00`\n' +
  '  on the literal. Genuine false positive: `// day-bounds-ok: <reason>` on the line.\n'

/** Directories, not globs — `git ls-files 'lib/**\/*.ts'` skips every file
 *  directly in lib/ (see the same note in check-timezone-hydration.mjs). */
function trackedFiles() {
  const out = execSync('git ls-files app components lib', { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => !f.includes('__tests__') && !/\.(test|spec)\.[tj]sx?$/.test(f))
}

function scan(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return analyzeSource(text)
}

function main() {
  const argv = process.argv.slice(2)
  const printBaseline = argv.includes('--print-baseline')
  const explicit = argv.filter((a) => !a.startsWith('--'))
  const files = explicit.length ? explicit : trackedFiles()

  const byFile = new Map()
  for (const f of files) {
    const v = scan(f)
    if (v.length) byFile.set(f, v)
  }

  if (printBaseline) {
    const entries = [...byFile.entries()]
      .map(([f, v]) => [f, v.filter((x) => x.kind !== 'wrong-offset').length])
      .filter(([, n]) => n > 0)
      .sort(([a], [b]) => (a < b ? -1 : 1))
    console.log('export const BASELINE = {')
    for (const [f, n] of entries) console.log(`  '${f}': ${n},`)
    console.log('}')
    return
  }

  const errors = []
  let legacy = 0

  // Explicit files: report every hit, no baseline (used for positive controls).
  if (explicit.length) {
    for (const [f, v] of byFile) for (const x of v) errors.push(`${f}:${x.line}  [${x.kind}]  ${x.text}`)
  } else {
    const tracked = new Set(files)
    for (const f of Object.keys(BASELINE)) {
      if (!tracked.has(f)) errors.push(`${f}: listed in the baseline but no longer tracked — remove the entry`)
    }
    for (const f of new Set([...byFile.keys(), ...Object.keys(BASELINE)])) {
      const v = byFile.get(f) ?? []
      const wrong = v.filter((x) => x.kind === 'wrong-offset')
      for (const x of wrong) errors.push(`${f}:${x.line}  [wrong-offset]  ${x.text}\n    -08:00 is never Manila time — did you mean +08:00?`)
      const bounds = v.filter((x) => x.kind !== 'wrong-offset')
      const expected = BASELINE[f] ?? 0
      if (bounds.length > expected) {
        errors.push(
          `${f}: ${bounds.length} naive day bound(s), baseline allows ${expected} — a NEW one was added:\n` +
            bounds.map((x) => `    :${x.line}  [${x.kind}]  ${x.text}`).join('\n'),
        )
      } else if (bounds.length < expected) {
        errors.push(
          `${f}: ${bounds.length} naive day bound(s) but the baseline says ${expected} — you fixed one; ` +
            `lower the entry in scripts/lib/naive-day-bounds-baseline.mjs in this PR ` +
            `(an exact count is what keeps this guard honest when a matcher goes blind)`,
        )
      }
      legacy += Math.min(bounds.length, expected)
    }
  }

  if (errors.length) {
    console.error(`\n✗ naive-day-bounds guard: ${errors.length} finding(s)\n`)
    for (const e of errors) console.error(`  ${e}`)
    console.error('\n' + FIX)
    process.exit(1)
  }
  const files_ = Object.keys(BASELINE).length
  console.log(
    explicit.length
      ? `✓ naive-day-bounds guard: no findings in ${files.length} file(s)`
      : `✓ naive-day-bounds guard: no new naive day bounds; ${legacy} legacy site(s) in ${files_} file(s) still match the baseline exactly`,
  )
}

main()
