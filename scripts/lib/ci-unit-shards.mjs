// Did EVERY Vitest shard of checks.yml really run its unit tests, and did the typecheck leg really run
// tsc? The pure half of scripts/ci-unit-shards-ran.mjs, which the `checks` aggregator job runs to decide
// whether its `Every shard ran its unit tests` and `Typecheck ran tsc --noEmit` steps (the merge gate's
// CI proofs) may succeed.
//
// FAIL CLOSED, the opposite of the workflow's decide step. A docs-only PR or a quiet nightly makes
// every leg pass with its work steps SKIPPED, and a skipped step proves nothing; a missing,
// duplicated, red, cancelled or half-reported leg proves nothing either. So each answer is
// `proven: true` ONLY on positive evidence, and any doubt is `proven: false` with a one-line reason.
// The two answers are independent: tsc can be proven while a shard is not, and vice versa.
//
// PARTIAL RE-RUNS (#1621). Input is the job objects of
// GET /repos/{repo}/actions/runs/{id}/jobs?filter=all, one JSON object per line (what
// `gh api --paginate … --jq '.jobs[] | tojson'` prints), and the aggregator's OWN attempt. After
// "Re-run failed jobs" the aggregator re-runs (it `needs` the matrix) but a leg that passed is NOT
// re-run and keeps its old `run_attempt`, which the merge gate would never accept as a proof by
// itself. So per wanted job name this takes every row, refuses any row from a FUTURE attempt or with
// no usable attempt, keeps the rows at the HIGHEST attempt (a newer failure or cancellation always
// overrides an older success), collapses rows with the same job id (GitHub may list a carried-over job
// twice), and demands exactly one distinct job to remain.

export const UNIT_JOB_PREFIX = 'Vitest (shard '
export const UNIT_STEP_NAME = 'Run unit tests'
export const TYPECHECK_JOB_NAME = 'Typecheck + lints'
export const TYPECHECK_STEP_NAME = 'tsc --noEmit'

const SHARD_NAME = /^Vitest \(shard (\d+)\/(\d+)\)$/

/**
 * Both proofs at once, sharing the parse. Any input problem (not text, no rows, bad attempt) is "not proven" for both.
 * @returns {{ unit: { proven: boolean, reason: string }, typecheck: { proven: boolean, reason: string } }}
 */
export function ciProof(input, shards, attempt) {
  const jobs = parseJobs(input)
  if (typeof jobs === 'string') return { unit: no(jobs), typecheck: no(jobs) }
  if (!Number.isInteger(attempt) || attempt < 1) {
    const reason = `--attempt must be a positive integer, got ${String(attempt)}`
    return { unit: no(reason), typecheck: no(reason) }
  }
  return { unit: unitProof(jobs, shards, attempt), typecheck: typecheckFrom(jobs, attempt) }
}

/** @returns {{ proven: boolean, reason: string }} */
export function unitShardsProof(input, shards, attempt) {
  return ciProof(input, shards, attempt).unit
}

/** @returns {{ proven: boolean, reason: string }} */
export function typecheckProof(input, attempt) {
  return ciProof(input, 1, attempt).typecheck
}

/** The rows as objects, or a one-line reason string when the input is unusable. */
function parseJobs(input) {
  if (typeof input !== 'string') return 'the jobs list is not text'
  const jobs = []
  for (const line of input.split('\n')) {
    const text = line.trim()
    if (text === '') continue
    let row
    try {
      row = JSON.parse(text)
    } catch {
      return `a line of the jobs list is not JSON: ${text.slice(0, 120)}`
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return `a jobs-list row is not an object: ${text.slice(0, 120)}`
    jobs.push(row)
  }
  if (jobs.length === 0) return 'the jobs list is empty'
  return jobs
}

function unitProof(jobs, shards, attempt) {
  if (!Number.isInteger(shards) || shards < 1) return no(`--shards must be a positive integer, got ${String(shards)}`)

  // Every job that LOOKS like a shard must be one of ours: a shard of another N, or number 0 or
  // beyond N, means the matrix and `--shards` disagree.
  for (const job of jobs) {
    if (typeof job.name !== 'string') continue
    if (!job.name.startsWith(UNIT_JOB_PREFIX)) continue
    const m = SHARD_NAME.exec(job.name)
    if (!m) return no(`a job is named like a shard but not in the expected shape: "${job.name}"`)
    const i = Number(m[1])
    const n = Number(m[2])
    if (n !== shards || i < 1 || i > shards) return no(`unexpected shard "${job.name}" (expected shards 1..${shards} of ${shards})`)
  }

  for (let i = 1; i <= shards; i++) {
    const label = `Vitest (shard ${i}/${shards})`
    const verdict = legProof(jobs, label, UNIT_STEP_NAME, attempt)
    if (!verdict.proven) return verdict
  }
  return { proven: true, reason: `all ${shards} shards ran "${UNIT_STEP_NAME}" and passed` }
}

function typecheckFrom(jobs, attempt) {
  const verdict = legProof(jobs, TYPECHECK_JOB_NAME, TYPECHECK_STEP_NAME, attempt)
  if (!verdict.proven) return verdict
  return { proven: true, reason: `"${TYPECHECK_JOB_NAME}" ran "${TYPECHECK_STEP_NAME}" and passed` }
}

/** One wanted job: the newest attempt's single job must be completed/success with exactly one named step completed/success. */
function legProof(jobs, label, stepName, attempt) {
  const rows = jobs.filter((j) => j.name === label)
  if (rows.length === 0) return no(`no job named "${label}"`)
  for (const row of rows) {
    if (!Number.isInteger(row.run_attempt) || row.run_attempt < 1) {
      return no(`"${label}" has no usable run_attempt (${String(row.run_attempt)})`)
    }
    if (row.run_attempt > attempt) return no(`"${label}" is from attempt ${row.run_attempt}, newer than this attempt ${attempt}`)
  }
  const top = Math.max(...rows.map((r) => r.run_attempt))
  const newest = rows.filter((r) => r.run_attempt === top)
  const ids = new Set()
  for (const row of newest) {
    if (row.id === undefined || row.id === null) return no(`"${label}" attempt ${top} has a row with no job id`)
    ids.add(row.id)
  }
  if (ids.size !== 1) return no(`${ids.size} distinct jobs named "${label}" at attempt ${top} (expected exactly one)`)
  const job = newest[0]
  if (job.status !== 'completed' || job.conclusion !== 'success') {
    return no(`"${label}" is ${String(job.status)}/${String(job.conclusion)} at attempt ${top}, not completed/success`)
  }
  if (!Array.isArray(job.steps)) return no(`"${label}" lists no steps`)
  const steps = job.steps.filter((s) => s && typeof s === 'object' && s.name === stepName)
  if (steps.length !== 1) return no(`"${label}" has ${steps.length} "${stepName}" steps (expected exactly one)`)
  const step = steps[0]
  if (step.status !== 'completed' || step.conclusion !== 'success') {
    return no(`"${label}" step "${stepName}" is ${String(step.status)}/${String(step.conclusion)}, not completed/success`)
  }
  return { proven: true, reason: '' }
}

function no(reason) {
  return { proven: false, reason }
}
