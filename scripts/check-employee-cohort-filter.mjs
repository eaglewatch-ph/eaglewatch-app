#!/usr/bin/env node
// Employee view reads must apply the cohort filter: the view includes office
// employees since #1152. This is a file-level reference check, not dataflow:
// it cannot prove that every query in a file applies the referenced helper.
// Mirrors check-csv-injection.mjs: tracked ts/tsx scope, test exclusions,
// optional file arguments, output format and exit codes.
// Usage: node scripts/check-employee-cohort-filter.mjs [file...]
// Exit 1 on violations, 0 otherwise. No advisory/list mode, like lint:csv.
// Permanent controls: scripts/__tests__/employee-cohort-filter.test.ts.
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { analyzeSource } from './lib/employee-cohort-filter-matchers.mjs'

/**
 * Every tracked ts/tsx under app/, components/ and lib/.
 *
 * Directory pathspecs plus a JS extension filter include files directly in
 * each root too; recursive extension globs have missed those in older guards.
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
    console.log('✓ employee-cohort-filter guard: no violations')
    process.exit(0)
  }
  console.error(
    `\n✗ employee-cohort-filter guard: ${all.length} violation(s)\n` +
    `  Reads of v_employees_with_effective_detachment must reference\n` +
    `  applyCohortFilter from lib/employees/list-filter.ts in the same file.\n` +
    `  For an intentional exception, add // cohort-ok: <reason>.\n`,
  )
  for (const v of all) {
    console.error(`  ${v.path}:${v.line}`)
    console.error(`    ${v.text}`)
  }
  console.error('')
  process.exit(1)
}

main()
