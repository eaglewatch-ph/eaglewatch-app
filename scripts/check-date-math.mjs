#!/usr/bin/env node
// scripts/check-date-math.mjs — `npm run lint:date-math`
//
// Blocks hand-rolled calendar-date shifts: `.setUTCDate(`, `.setUTCMonth(` and
// `.setUTCFullYear(` in tracked app/ components/ lib/ hooks/ TS/TSX, excluding
// lib/datetime/** (where the helpers live) and test files.
//
// WHY (docs/agent-guide/architecture.md#a5). `new Date(`${d}T12:00:00Z`)` + setUTC* +
// `toISOString()` rolls an impossible day (2026-02-30) into the next month on
// V8 but throws RangeError on JavaScriptCore — every iPhone. `addDaysPHT` /
// `addMonthsPHT` / `addYearsPHT` / `eachDayPHT` / `mondayOfWeekPHT` /
// `dayOfWeekPHT` in lib/datetime/pht.ts give V8's answer on every engine. The
// matcher and its exemptions live in scripts/lib/date-math-matchers.mjs.
//
// NO BASELINE — the ~54 sites were migrated when this guard landed, so it sits
// at zero (same model as check-utc-today.mjs / check-clock-render.mjs).
//
// ANTI-BLINDNESS. A matcher that matches nothing prints the same clean run as
// one that inspected everything, so every default run first proves it can see:
//   (a) a scanned-file floor — a broken `git ls-files` scope is red, not green;
//   (b) a planted in-memory fixture that must yield EXACTLY the expected
//       findings, including decoys that must NOT match.
//
// Opt-out: `// date-math-ok: <reason>` on the line or the comment line directly
// above it. The reason is REQUIRED.
//
// Usage:
//   node scripts/check-date-math.mjs            # scan tracked app/ components/ lib/ hooks/
//   node scripts/check-date-math.mjs <file...>  # scan specific files (positive controls)
// Exit 1 on any finding (or a blind matcher), 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { analyzeSource } from './lib/date-math-matchers.mjs'

const FIX =
  '  Fix: addDaysPHT / addMonthsPHT / addYearsPHT / eachDayPHT / mondayOfWeekPHT /\n' +
  '  dayOfWeekPHT from lib/datetime/pht.ts — same answer as V8 on every engine, no\n' +
  '  RangeError on iPhone for an impossible day (2026-02-30).\n' +
  '  Genuinely needs raw Date arithmetic: `// date-math-ok: <reason>` on the line,\n' +
  '  or the comment line directly above.\n'

/** ~80% of the 4,076 TS/TSX files tracked under app/ components/ lib/ hooks/ at
 *  landing (2026-10-09). Below this, the scan scope is broken. */
const FILE_FLOOR = 3200

/** Planted fixture: 5 hits (the three methods, a multi-statement line, and a
 *  bare marker that must silence nothing) and 5 decoys that must NOT match (a
 *  clock-time setter, a commented-out call, a call after `//`, a call opted out
 *  with a reason on the line, a call opted out by the comment line above). */
const PLANTED = [
  'd.setUTCDate(d.getUTCDate() + 1)', //                          hit
  'x.setUTCMonth(x.getUTCMonth() + 1)', //                        hit
  'y.setUTCFullYear(y.getUTCFullYear() - 1)', //                  hit
  'const d = new Date(x); d.setUTCMonth(1)', //                   hit (multi-statement line)
  'd.setUTCDate(1) // date-math-ok:', //                          hit (bare marker, no reason)
  'd.setUTCHours(0, 0, 0, 0)', //                                 decoy: a clock time
  '// d.setUTCDate(d.getUTCDate() + 1)', //                       decoy: commented out
  'const n = 1 // d.setUTCDate(2)', //                            decoy: after //
  'd.setUTCDate(2) // date-math-ok: engine-specific roll', //     decoy: opted out on the line
  '// date-math-ok: input pre-validated, bounded to one month', // (marker line)
  'd.setUTCFullYear(2000)', //                                    decoy: opted out by the line above
].join('\n')
const PLANTED_EXPECTED = 5

/** Directories, not globs — a git pathspec `lib/**\/*.ts` skips every file
 *  directly in lib/ (see check-timezone-hydration.mjs). */
function trackedFiles() {
  const out = execSync('git ls-files app components lib hooks', { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => !f.startsWith('lib/datetime/'))
    .filter((f) => !f.includes('__tests__') && !/\.(test|spec)\.[tj]sx?$/.test(f))
}

function main() {
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const files = explicit.length ? explicit : trackedFiles()

  if (!explicit.length) {
    if (files.length < FILE_FLOOR) {
      console.error(`✗ date-math guard: scanned only ${files.length} file(s), floor is ${FILE_FLOOR} — the scan scope is broken`)
      process.exit(1)
    }
    const planted = analyzeSource(PLANTED).length
    if (planted !== PLANTED_EXPECTED) {
      console.error(`✗ date-math guard: planted fixture reported ${planted}/${PLANTED_EXPECTED} — the matcher is blind`)
      process.exit(1)
    }
  }

  const errors = []
  for (const f of files) {
    let text
    try {
      text = readFileSync(f, 'utf8')
    } catch {
      continue
    }
    for (const v of analyzeSource(text)) errors.push(`${f}:${v.line}  [${v.kind}]\n    ${v.text}`)
  }

  if (errors.length) {
    console.error(`\n✗ date-math guard: ${errors.length} finding(s)\n`)
    for (const e of errors) console.error(`  ${e}`)
    console.error('\n' + FIX)
    process.exit(1)
  }

  console.log(`✓ date-math guard: no hand-rolled date shifts (${files.length} file(s) scanned)`)
}

main()
