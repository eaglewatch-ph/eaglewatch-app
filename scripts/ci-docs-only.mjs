#!/usr/bin/env node
// Is this PR docs-only? The CLI behind the `decide` step at the top of checks.yml's
// `Typecheck + Vitest` job — a thin shell around isDocsOnly() in
// scripts/lib/expected-checks.mjs, the one definition of "docs-only".
//
// WHY A SCRIPT AND NOT A SHELL `case` IN THE WORKFLOW. checks.yml skips the steps
// of its one job on a docs-only PR (it can no longer path-filter: the check is
// going to be a REQUIRED one, and a required check behind a path filter never
// reports on a PR outside the filter, which blocks that PR forever). If the rule
// lived twice — once in expected-checks.mjs and once in shell — the two would
// drift, and a code PR the workflow skipped because the shell rule was too loose
// would run no suite at all behind a green check. One function, imported, leaves
// nothing to drift. Direction 8 of check-expected-checks.mjs checks the workflow
// still calls this file and gates every later step on its answer.
//
// WHERE IT RUNS. Out of a checkout of the PR's BASE sha into `.base-classifier/`
// (trusted code, sparse: this file and scripts/lib/expected-checks.mjs only),
// never the PR's own tree — the decide step must not execute code a PR author
// wrote. Consequence worth knowing: the PR that FIRST adds this file has no copy on
// its base, so `node` fails to find it and the step answers "run the suite". That
// is the correct failure — every error here, including this one, means "do not skip".
//
// USAGE
//   gh api --paginate repos/$REPO/pulls/$PR/files \
//     --jq '.[] | {filename, previous_filename}' \
//     | node .base-classifier/scripts/ci-docs-only.mjs --expect-count "$CHANGED_FILES"
//
// stdin  one compact JSON object per line (what the jq above prints), one per
//        changed file; `previous_filename` is present for a rename.
// --expect-count N  the number of files the PR changed per the PR event payload
//        (github.event.pull_request.changed_files). REQUIRED. The files endpoint
//        stops at 3000 entries; a list shorter than the PR's own count is a
//        TRUNCATED list, and a truncated list that happens to start with docs
//        would otherwise read as docs-only. Mismatch = not docs-only.
//
// Exit codes (the workflow treats anything but 0 as "run the suite"):
//   0  docs-only — the suite may be skipped
//   1  not docs-only (or the list cannot be trusted: empty, truncated)
//   2  usage error / unreadable input
//
// Prints one line saying which, so the decide step's log shows its reasoning.

import { readFileSync } from 'node:fs'
import { isDocsOnly, isDocsPath } from './lib/expected-checks.mjs'

function die(message) {
  console.error(`ci-docs-only: ${message}`)
  process.exit(2)
}

const argv = process.argv.slice(2)
const countAt = argv.indexOf('--expect-count')
const rawCount = countAt === -1 ? argv.find((a) => a.startsWith('--expect-count='))?.slice('--expect-count='.length) : argv[countAt + 1]
if (rawCount === undefined || !/^\d+$/.test(rawCount)) {
  die('--expect-count <N> is required (the PR payload\'s changed_files) and must be a non-negative integer')
}
const expected = Number(rawCount)

let input
try {
  input = readFileSync(0, 'utf8')
} catch (err) {
  die(`could not read stdin: ${err.message}`)
}

const files = []
for (const line of input.split('\n')) {
  const text = line.trim()
  if (text === '') continue
  let row
  try {
    row = JSON.parse(text)
  } catch {
    die(`could not parse a line of the file list: ${text.slice(0, 200)}`)
  }
  if (!row || typeof row !== 'object' || typeof row.filename !== 'string' || row.filename === '') {
    die(`a file-list row has no string \`filename\`: ${text.slice(0, 200)}`)
  }
  files.push({ filename: row.filename, previous_filename: row.previous_filename ?? null })
}

if (files.length !== expected) {
  console.log(
    `code: the file list has ${files.length} entries but the PR changed ${expected} — a truncated or ` +
      `unreadable list is never docs-only, so the suite runs.`,
  )
  process.exit(1)
}

if (isDocsOnly(files)) {
  console.log(`docs-only: all ${files.length} changed file(s) (and every rename source) are under docs/ or end in .md.`)
  process.exit(0)
}

const firstCode = files.find((f) => !isDocsPath(f.filename) || (f.previous_filename != null && !isDocsPath(f.previous_filename)))
console.log(
  files.length === 0
    ? 'code: the PR lists no changed files — an empty diff is never docs-only, so the suite runs.'
    : `code: ${firstCode ? `"${firstCode.filename}"${firstCode.previous_filename ? ` (renamed from "${firstCode.previous_filename}")` : ''}` : 'a changed file'} is not docs — the suite runs.`,
)
process.exit(1)
