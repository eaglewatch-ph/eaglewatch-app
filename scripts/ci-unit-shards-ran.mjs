#!/usr/bin/env node
// Did every Vitest shard of checks.yml really run its unit tests, and did the typecheck leg really run
// tsc? The CLI behind the `Did every shard run its unit tests?` step of the `Typecheck + Vitest`
// aggregator job — a thin shell around ciProof() in scripts/lib/ci-unit-shards.mjs (the rule and the why,
// including how a partial "Re-run failed jobs" is read, #1621).
//
// USAGE
//   gh api --paginate "repos/$REPO/actions/runs/$RUN_ID/jobs?filter=all" --jq '.jobs[] | tojson' \
//     | node scripts/ci-unit-shards-ran.mjs --shards 4 --attempt "$GITHUB_RUN_ATTEMPT"
//
// stdin        one job object per line.
// --shards N   the shard count (a positive integer, REQUIRED); must match checks.yml's matrix.
// --attempt A  the aggregator's own run attempt (a positive integer, REQUIRED): the newest attempt a
//              leg may come from. A missing or bad value proves nothing.
//
// Writes `proven=true|false` (the Vitest shards) and `typecheck_proven=true|false` (the tsc leg) to the
// file named by $GITHUB_OUTPUT (when set) and prints both reasons. Exits 0 whenever it could write the
// answers — "not proven" is an answer, not a failure (the workflow step is continue-on-error and the
// anchor steps are gated on the outputs). Fail closed: any error, a bad argument or unreadable stdin
// included, writes both as false, never true.

import { appendFileSync, readFileSync } from 'node:fs'
import { ciProof } from './lib/ci-unit-shards.mjs'

function parseCount(argv, flag) {
  const at = argv.indexOf(flag)
  const raw = at === -1 ? argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1) : argv[at + 1]
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN
}

const bad = (reason) => ({ proven: false, reason })
let result
try {
  const argv = process.argv.slice(2)
  const shards = parseCount(argv, '--shards')
  const attempt = parseCount(argv, '--attempt')
  if (!Number.isInteger(shards) || shards < 1) {
    const r = bad('--shards <N> is required and must be a positive integer')
    result = { unit: r, typecheck: r }
  } else if (!Number.isInteger(attempt) || attempt < 1) {
    const r = bad('--attempt <A> is required and must be a positive integer')
    result = { unit: r, typecheck: r }
  } else {
    result = ciProof(readFileSync(0, 'utf8'), shards, attempt)
  }
} catch (err) {
  const r = bad(`could not read the jobs list: ${err.message}`)
  result = { unit: r, typecheck: r }
}

const say = (what, r) => console.log(`ci-unit-shards-ran: ${what} ${r.proven ? 'PROVEN' : 'not proven'} — ${r.reason}`)
say('unit', result.unit)
say('typecheck', result.typecheck)
if (process.env.GITHUB_OUTPUT) {
  try {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `proven=${result.unit.proven ? 'true' : 'false'}\ntypecheck_proven=${result.typecheck.proven ? 'true' : 'false'}\n`,
    )
  } catch (err) {
    console.error(`ci-unit-shards-ran: could not write $GITHUB_OUTPUT: ${err.message}`)
    process.exit(1)
  }
}
