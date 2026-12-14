#!/usr/bin/env node
// scripts/check-csv-injection.mjs
//
// Enforce that ALL CSV output routes through the canonical escaper
// `escapeCsvCell` in lib/csv.ts (which neutralizes OWASP formula injection:
// cells beginning with = + - @ \t \r are prefixed with a single quote). A
// hand-rolled CSV escaper or a raw inline CSV builder can silently reintroduce
// the vulnerability; this guard fails CI when one appears.
//
// Two grep-grade rules (no AST), tuned for near-zero false positives:
//   RULE A — a file outside lib/csv.ts contains the quote-doubling fingerprint
//            `replace(/"/g, '""')` of a hand-rolled CSV escaper.
//   RULE B — a file emits CSV (a `text/csv` MIME or `csvResponse(`) AND a
//            `.join(',')` row-join site is not routed through a shared escaper.
//            Checked PER SITE on the join's own input (its receiver expression,
//            a binding it names, or a same-file escaping helper it calls), so
//            one correct export cannot cover a second hand-rolled one in the
//            same file or the same function. Shapes it cannot follow are
//            reported, never passed (see csv-injection-matchers.mjs).
//
// EXEMPT:
//   • lib/csv.ts — the canonical home of the escaper (the one allowed
//     `replace(/"/g, '""')`).
//   • Tests (`__tests__/`, `*.test.*`, `*.spec.*`) and e2e/.
//   • A site carrying `// csv-ok: <reason>` on its line or in the comment block
//     directly above it (escape hatch; reason required; per site, not per file).
//
// XLSX exports (ExcelJS) use neither `text/csv` nor the quote-doubling
// fingerprint, so they are not flagged. (XLSX formula injection is a separate,
// untracked concern.)
//
// The matchers (regexes, the canonical-file check, the comment/string-aware
// import scan, and the pure `analyzeSource`) live in
// `scripts/lib/csv-injection-matchers.mjs` — see its docblock for why they're
// split out and the two silent bugs found doing so. This file owns only file
// discovery, reading, and reporting.
//
// Usage: node scripts/check-csv-injection.mjs [file...]   (default: all tracked ts/tsx)
// Exit 1 on any violation, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { analyzeSource } from './lib/csv-injection-matchers.mjs'

/**
 * Every tracked ts/tsx under app/, components/ and lib/.
 *
 * 🚨 Same silent narrowing this guard shared with check-timezone-hydration.mjs:
 * a git pathspec `lib/**‌/*.ts` requires at least one intervening `/`, so every
 * file sitting DIRECTLY in app/, components/ or lib/ was skipped — 65 top-level
 * lib modules among them. Directory pathspecs plus a JS extension filter have
 * no glob semantics to get wrong. See that file for the full note.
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
  return analyzeSource(path, text)
}

function main() {
  const args = process.argv.slice(2)
  const files = args.length ? args : trackedFiles()
  const all = files.flatMap(scanFile)

  if (all.length === 0) {
    console.log('✓ csv-injection guard: no violations')
    process.exit(0)
  }
  console.error(
    `\n✗ csv-injection guard: ${all.length} violation(s)\n` +
    `  All CSV output must route through escapeCsvCell (lib/csv.ts), which\n` +
    `  neutralizes spreadsheet formula injection. Replace any hand-rolled CSV\n` +
    `  escaper with \`import { escapeCsvCell } from '@/lib/csv'\`. If a match is\n` +
    `  genuinely not CSV, append \`// csv-ok: <reason>\`.\n`,
  )
  for (const v of all) {
    console.error(`  ${v.path}:${v.line}  [rule ${v.rule}]`)
    console.error(`    ${v.text}`)
  }
  console.error('')
  process.exit(1)
}

main()
