#!/usr/bin/env node
// scripts/check-timezone-hydration.mjs
//
// Enforce docs/agent-guide/architecture.md#a5 — "PHT (Asia/Manila) timezone everywhere" —
// for `toLocaleDateString` / `toLocaleTimeString` / `toLocaleString` calls on a
// TIMESTAMP that omit `timeZone: 'Asia/Manila'`. Two failure modes, one fix:
//   • In a `'use client'` component: the same timestamp formats in the runtime
//     zone — UTC on the server (SSR), PHT in the browser — so it renders as
//     different TEXT server vs client → React hydration error #418 (+ 8h-off
//     until hydration).
//   • In a Server Component / server action / PDF render: the call runs in the
//     runner's UTC zone and ships a static 8h-off (wrong) value to the user —
//     no hydration error, but plainly incorrect (and off-by-a-day near
//     midnight for date-only renders of a timestamp column).
// The guard covers BOTH (all app source under app/ components/ lib/).
//
// This is a deliberately LIGHTWEIGHT heuristic (grep-grade, no AST). It is
// tuned for near-zero false positives so it can gate every PR without
// blocking legitimate work. It catches the dominant footgun — inline
// `new Date(...).toLocale*()` and bare `<date>.toLocaleDateString()` — and
// trusts the documented-safe patterns below.
//
// EXEMPT (not flagged):
//   • Any call whose options window contains `timeZone` (inline or in a
//     referenced const passed as a named identifier, e.g. `…, ABS_FMT)`).
//     This also covers the deliberate `timeZone: 'UTC'` pin used to render a
//     fake-UTC wall-clock value (e.g. a duty time stored as 1970-01-01T08:00Z).
//   • Date-only renders anchored to noon UTC/local: `new Date(d + 'T12:00:00…')`
//     — same calendar day in either zone (invariant #5).
//   • `(number).toLocaleString()` — numbers are not timezones. `toLocaleString`
//     is only flagged when the receiver is an inline `new Date(...)`.
//   • Tests (`__tests__/`, `*.test.*`, `*.spec.*`) and `e2e/`.
//
// ESCAPE HATCH: append `// tz-ok: <reason>` to a line the heuristic mis-flags
// (e.g. a genuinely client-only, never-SSR'd value, or an intentional non-PHT
// render). A reason is REQUIRED — a bare `// tz-ok` does not silence the
// guard (see `TZ_OK_RE` in `scripts/lib/timezone-hydration-matchers.mjs`).
// Use sparingly.
//
// Usage:
//   node scripts/check-timezone-hydration.mjs            # scan all tracked ts/tsx
//   node scripts/check-timezone-hydration.mjs <file...>  # scan specific files
// Exit code 1 if any violation is found, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { analyzeSource } from './lib/timezone-hydration-matchers.mjs'

/**
 * Every tracked ts/tsx under app/, components/ and lib/.
 *
 * 🚨 This used to be `git ls-files 'lib/**‌/*.ts' …`, which silently skipped
 * every file sitting DIRECTLY in one of those directories — a git pathspec
 * `lib/**‌/*.ts` requires at least one intervening `/`, so `lib/auth.ts`,
 * `lib/dtr-actions.ts`, `lib/audit-log.ts` and 62 other top-level lib modules
 * were never scanned. The guard reported "no violations" and meant "I did not
 * look", which is the failure shape this guard family is least able to notice.
 * Found by positive-controlling the guard (planting a known-bad call and
 * checking it is actually reported) rather than by reading the glob.
 *
 * Pass DIRECTORIES and filter the extension in JS — that has no glob semantics
 * to get wrong, and it cannot silently narrow again.
 */
function trackedFiles() {
  const out = execSync('git ls-files app components lib', { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => !f.includes('__tests__') && !/\.(test|spec)\.[tj]sx?$/.test(f))
}

function scanFile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  return analyzeSource(text).map((v) => ({ path, ...v }))
}

function main() {
  const args = process.argv.slice(2)
  const files = args.length ? args : trackedFiles()
  const all = files.flatMap(scanFile)

  if (all.length === 0) {
    console.log('✓ timezone-hydration guard: no violations')
    process.exit(0)
  }

  console.error(
    `\n✗ timezone-hydration guard: ${all.length} violation(s)\n` +
    `  Calling toLocale* on a timestamp in a 'use client' file without\n` +
    `  timeZone: 'Asia/Manila' risks React hydration #418 (docs/agent-guide/architecture.md#a5).\n` +
    `  Fix: add { timeZone: 'Asia/Manila' } to the options, route through a\n` +
    `  shared lib/*/format.ts helper, or — if the value is truly client-only and\n` +
    `  never SSR'd — append \`// tz-ok\` with a reason.\n`,
  )
  for (const v of all) {
    console.error(`  ${v.path}:${v.line}  [${v.method}]`)
    console.error(`    ${v.text}`)
  }
  console.error('')
  process.exit(1)
}

main()
