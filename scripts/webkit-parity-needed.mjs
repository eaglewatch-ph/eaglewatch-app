#!/usr/bin/env node
// CLI behind datetime-webkit.yml's `decide` job and its reporter job — a thin shell around
// scripts/lib/webkit-parity-needed.mjs, which holds the rules and the reasoning.
//
//   decide:   gh api --paginate repos/$REPO/pulls/$PR/files --jq '.[] | {filename, previous_filename} | tojson' \
//               | node .base-classifier/scripts/webkit-parity-needed.mjs --event "$EVENT_NAME" \
//                   --expect-count "$CHANGED_FILES" --base-lock .base-classifier/package-lock.json \
//                   --head-lock .head-lock/package-lock.json
//             exit 0 = the macOS run may be SKIPPED; exit 1 = run it; exit 2 = usage / unreadable input (also "run it").
//             The workflow treats anything but 0 as run=true, exactly like ci-docs-only.mjs. It runs out of a sparse
//             checkout of the PR's BASE sha, never the PR's tree.
//   reporter: node scripts/webkit-parity-needed.mjs --verdict --decide-result "$R" --run "$RUN" --macos-result "$M"
//             exit 0 = pass, 1 = fail. Prints one line saying why.

import { readFileSync } from 'node:fs'
import { webkitParityNeeded, webkitParityVerdict } from './lib/webkit-parity-needed.mjs'

function die(message) {
  console.error(`webkit-parity-needed: ${message}`)
  process.exit(2)
}

const argv = process.argv.slice(2)
function opt(name) {
  const at = argv.indexOf(`--${name}`)
  if (at !== -1) return argv[at + 1]
  return argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
}

if (argv.includes('--verdict')) {
  const { ok, why } = webkitParityVerdict({
    decideResult: opt('decide-result') ?? '',
    run: opt('run') ?? '',
    macosResult: opt('macos-result') ?? '',
  })
  console.log(`${ok ? 'pass' : 'FAIL'}: ${why}`)
  process.exit(ok ? 0 : 1)
}

const eventName = opt('event')
if (!eventName) die('--event <github.event_name> is required')
const rawCount = opt('expect-count')
if (rawCount === undefined || !/^\d+$/.test(rawCount)) die('--expect-count <N> is required (the PR payload\'s changed_files)')

const readText = (p) => {
  try {
    return p ? readFileSync(p, 'utf8') : null
  } catch {
    return null
  }
}

let files = null
try {
  const rows = []
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    const text = line.trim()
    if (text === '') continue
    const row = JSON.parse(text)
    if (!row || typeof row !== 'object' || typeof row.filename !== 'string' || row.filename === '') {
      throw new Error(`a file-list row has no string \`filename\`: ${text.slice(0, 200)}`)
    }
    rows.push({ filename: row.filename, previous_filename: row.previous_filename ?? null })
  }
  files = rows
} catch (err) {
  console.log(`the file list could not be read (${err.message}) — running.`)
  process.exit(1)
}

let answer
try {
  answer = webkitParityNeeded({
    eventName,
    files,
    expectCount: Number(rawCount),
    baseLockText: readText(opt('base-lock')),
    headLockText: readText(opt('head-lock')),
  })
} catch (err) {
  console.log(`the rule could not be evaluated (${err.message}) — running.`)
  process.exit(1)
}
console.log(answer.why)
process.exit(answer.run ? 1 : 0)
