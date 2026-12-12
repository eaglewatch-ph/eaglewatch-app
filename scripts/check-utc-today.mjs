#!/usr/bin/env node
// scripts/check-utc-today.mjs — `npm run lint:utc-today`
//
// Blocks a NEW "today" computed in UTC (in the app AND in scripts/: a script that stamps a file name or
// picks a "today" default from the UTC date is wrong for the same eight hours). `new Date().toISOString().slice(0, 10)`
// is the UTC calendar date, which from 00:00 to 08:00 PHT is YESTERDAY in
// Manila (CLAUDE.md invariant: all dates are Asia/Manila). Before this guard
// 55 such sites had shipped — DAR "today" redirects, the current payroll-period
// pick (copied six times), trend windows, the DAR-status derivation and ~20
// export filenames — all a day behind for eight hours of every day.
//
//   U1 — `new Date()` sliced straight to a date
//   U2 — `new Date(Date.now() ± N)` sliced to a date, without the +8h PHT term
//   U3 — a `const d = new Date()` local (or a copy of one) later sliced to a date
//   U4 — a calendar piece (`getFullYear/getMonth/getDate/getDay/getHours`,
//        UTC or host-zone) read off a now-Date: the UTC calendar on a server
//
// The rules, the PHT-idiom exemption and what the guard CANNOT see live in
// scripts/lib/utc-today-matchers.mjs — read its header before trusting a green
// run (a matcher that matches nothing prints the same clean run as one that
// inspected everything).
//
// NO BASELINE — PR fix/utc-today-sweep swept every site, so this sits at zero
// (same model as check-clock-render.mjs).
//
// Opt-out: `// utc-today-ok: <reason>` on the violating line or the comment
// line directly above it. The reason is REQUIRED.
//
// Usage:
//   node scripts/check-utc-today.mjs            # scan tracked app/ components/ lib/ hooks/ scripts/
//   node scripts/check-utc-today.mjs <file...>  # scan specific files
//   node scripts/check-utc-today.mjs --list     # print the tracked files it would scan, then exit
// Exit 1 on any finding, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { findUtcTodayViolations } from './lib/utc-today-matchers.mjs'

const FIX =
  '  Fix: todayPHT() or addDaysPHT(todayPHT(), n) from lib/datetime/pht.ts on the\n' +
  '  server or inside an event handler; useToday() from lib/datetime/today-context.tsx\n' +
  '  in client RENDER (a render-time clock read is a hydration #418 — lint:clock-render).\n' +
  '  U4: read the pieces off the PHT string — Number(todayPHT().slice(0, 4)),\n' +
  '  ageOnDate(birth, todayPHT()) (lib/screening/age.ts).\n' +
  '  Genuinely UTC by contract: `// utc-today-ok: <reason>` on the line, or the\n' +
  '  comment line directly above.\n'

/** Directories, not globs — a git pathspec `lib/**\/*.ts` skips every file
 *  directly in lib/ (see check-timezone-hydration.mjs). */
function trackedFiles() {
  const out = execSync('git ls-files app components lib hooks scripts', { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))
    .filter((f) => !f.includes('__tests__') && !/\.(test|spec)\.[tj]sx?$/.test(f))
}

function main() {
  if (process.argv.includes('--list')) {
    console.log(trackedFiles().join('\n'))
    return
  }
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const files = explicit.length ? explicit : trackedFiles()

  const errors = []
  const byRule = { U1: 0, U2: 0, U3: 0, U4: 0 }
  for (const f of files) {
    let text
    try {
      text = readFileSync(f, 'utf8')
    } catch {
      continue
    }
    for (const v of findUtcTodayViolations(text)) {
      byRule[v.rule]++
      errors.push(`${f}:${v.line}  [${v.rule}]\n    ${v.text}`)
    }
  }

  if (errors.length) {
    console.error(
      `\n✗ utc-today guard: ${errors.length} finding(s) (${byRule.U1} U1, ${byRule.U2} U2, ${byRule.U3} U3, ${byRule.U4} U4)\n`,
    )
    for (const e of errors) console.error(`  ${e}`)
    console.error('\n' + FIX)
    process.exit(1)
  }

  console.log(`✓ utc-today guard: no violations (${files.length} file(s) scanned)`)
}

main()
