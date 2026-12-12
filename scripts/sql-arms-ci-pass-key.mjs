#!/usr/bin/env node
// May a pull_request run skip a SQL-arms shard that already passed on these exact inputs? (migration-replay.yml: job
// `sql-arms-pass` looks up, each `sql-arms-shard` job prints its digest and obeys.)
//
// WHY. Once a PR touches any SQL-arms input, every later push re-runs every shard (~17 min each on a managed runner),
// even when the push changed only app code: the workflow's `paths:` filter judges the whole PR diff, not the push. The
// answer of a shard depends only on the files in SQL_ARMS_DEP_GLOBS (scripts/lib/sql-arms-deps.mjs, proven complete by
// scripts/__tests__/sql-arms-deps-completeness.test.ts) and the Node it runs on, so one digest over those names the inputs.
//
// THE PROOF IS GITHUB'S OWN RECORD, NEVER A CACHE ENTRY. An Actions-cache key would be forgeable: any code a PR runs in any
// job (a test file, a spec) can read the runner's cache token and save `sql-arms-pass-<digest>` itself, and a required
// check would then pass without running. So a skip needs an earlier job of THIS PR's migration-replay.yml runs that GitHub
// reports as
//   - named `SQL arms (shard i/n)`, conclusion success, on the same runner label, whose runner step (one of the two
//     "SQL arms (this shard's specs, …)" steps) concluded success — it really ran the arms, it was not itself a skip;
//   - whose job log's FIRST `sql-arms-ci-pass-key: digest <hex>` line is this run's digest. This step prints that line
//     before anything a PR controls runs in the job (only checkout and setup-node precede it), so a spec printing a fake
//     line later cannot be the first one;
//   - not revoked: NO job of this shard in the PR's last runs (any attempt) failed on this digest — see REVOCATION in findPass;
//   - run on a head whose TRUST_FILES (this workflow, this script, the dependency list it imports) are byte-identical to
//     this checkout's (git blob ids). Without that, an earlier commit of the PR could have carried a workflow that prints a
//     precomputed digest and passes without running anything, then been reverted.
// Each of those facts comes from the GitHub API (runs, jobs with steps, job logs, contents), which no PR code can write.
//
// WHAT IT DOES NOT COVER, ON PURPOSE. The Postgres image is a floating tag (`postgres:17-alpine`). The Monday
// schedule, workflow_dispatch and the merge queue never call this, so a new image (or anything else outside the repo) is still proven on
// main within a week; only pull_request runs skip. A PR whose base changed one of the TRUST_FILES since an earlier run
// simply misses (the blobs at that run's head differ) and runs: safe.
//
// FAIL CLOSED. Any doubt prints `hit=false` (the reason on stderr): no digest, a git or API error, a missing token, an
// unexpected response shape, nothing found. Exit status is 0 either way, so a problem here never turns into a red shard
// or, worse, a skip.
//
// USAGE (CI)
//   --print  in each SHARD job (managed runner, no token): `digest=<hex>` on stdout, the DIGEST_LINE on stderr (the log)
//   --find   in the hosted `sql-arms-pass` job (the token may not go to a managed runner: lint:runner-policy's permission
//            ceiling): `digest=<hex>` and `hit_<i>=true|false` for every shard on stdout ($GITHUB_OUTPUT)
//            env: GH_TOKEN (actions: read, contents: read), GITHUB_REPOSITORY, GITHUB_HEAD_REF, GITHUB_API_URL (runner
//            defaults), PR (the PR number), SHARDS (n), RUNNER (the shards' runs-on label), FULL_ONLY ('false' only while
//            SQLARMS_SKIP_FROZEN is not 'off'; anything else, unset included, demands a full-run proof)
// A shard skips only when its own --print digest equals the lookup's digest and its hit_<i> is true.
//
// Self-contained on purpose (node builtins + the dependency list only): every file that can change what this prints is a
// TRUST_FILE, so the list must stay short. It is itself in SQL_ARMS_DEP_GLOBS, so editing it changes every digest.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { SQL_ARMS_DEP_GLOBS, matchesDep } from './lib/sql-arms-deps.mjs'

// Bump to invalidate every earlier proof at once (a change in what a digest means).
export const PASS_KEY_FORMAT = 1
export const WORKFLOW = '.github/workflows/migration-replay.yml'
/** Every file that decides what a shard job runs and what digest it prints. */
export const TRUST_FILES = Object.freeze([WORKFLOW, 'scripts/sql-arms-ci-pass-key.mjs', 'scripts/lib/sql-arms-deps.mjs'])
export const DIGEST_LINE = 'sql-arms-ci-pass-key: digest '
const RUNNER_STEP = /^SQL arms \(this shard's specs, /
// With SQLARMS_SKIP_FROZEN off the current run would execute EVERY spec, so only a proof that did the same counts: a run that
// frozen-skipped some specs proves less than what is asked (the switch is outside the digest).
const FULL_RUNNER_STEP = /^SQL arms \(this shard's specs, nothing skipped\)$/
const MAX_RUNS = 10

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/**
 * The digest over the dependency files among `tracked`, or why there is none.
 * @param {{ root: string, tracked: readonly string[], node: string }} input
 * @returns {{ digest: string, files: number } | { digest: '', why: string }}
 */
export function passDigest({ root, tracked, node }) {
  const deps = [...new Set(tracked)].filter((p) => SQL_ARMS_DEP_GLOBS.some((g) => matchesDep(g, p))).sort()
  if (deps.length === 0) return { digest: '', why: 'no tracked file matches SQL_ARMS_DEP_GLOBS' }
  const h = createHash('sha256').update(`format ${PASS_KEY_FORMAT}\nnode ${node}\n`)
  for (const p of deps) {
    let bytes
    try {
      bytes = fs.readFileSync(path.join(root, p))
    } catch {
      return { digest: '', why: `a dependency file is missing or unreadable: ${p}` }
    }
    h.update(`${p}\0${sha256(bytes)}\n`)
  }
  return { digest: h.digest('hex'), files: deps.length }
}

/** The first digest line in a job log, or null. @param {string} log */
export function firstDigest(log) {
  const m = log.match(/sql-arms-ci-pass-key: digest ([0-9a-f]{64})\b/)
  return m ? m[1] : null
}

/**
 * Find an earlier green, really-run job of this shard on identical inputs (rules in the header), unless ANY job of this shard
 * failed on the same digest (revocation, below). `api(path)` returns parsed
 * JSON for API paths and text for `/logs`; it throws on any HTTP error, which ends the search with a miss.
 * `fullOnly` (the current run executes every spec: SQLARMS_SKIP_FROZEN is off) accepts only a proof job whose "nothing skipped"
 * runner step ran; otherwise either runner step will do (a full run proves at least as much as a frozen-skip one).
 * @param {{ digest: string, pr: number, shard: number, shards: number, runner: string, branch: string, blobs: Record<string, string>,
 *           fullOnly?: boolean, api: (p: string) => Promise<any> }} input
 * @returns {Promise<{ hit: true, proof: string } | { hit: false, why: string }>}
 */
export async function findPass({ digest, pr, shard, shards, runner, branch, blobs, fullOnly = false, api }) {
  const ranArms = fullOnly ? FULL_RUNNER_STEP : RUNNER_STEP
  if (!/^[0-9a-f]{64}$/.test(digest)) return { hit: false, why: 'no digest' }
  if (!Number.isInteger(pr) || pr < 1 || !Number.isInteger(shard) || !Number.isInteger(shards) || !runner || !branch) {
    return { hit: false, why: 'missing PR, shard, runner or branch' }
  }
  for (const f of TRUST_FILES) if (!/^[0-9a-f]{40}$/.test(blobs[f] ?? '')) return { hit: false, why: `no local blob for ${f}` }
  const jobName = `SQL arms (shard ${shard}/${shards})`
  const list = await api(`/actions/workflows/${path.basename(WORKFLOW)}/runs?event=pull_request&branch=${encodeURIComponent(branch)}&per_page=${MAX_RUNS}`)
  const runs = (Array.isArray(list?.workflow_runs) ? list.workflow_runs : [])
    .filter((r) => r?.path === WORKFLOW && r.event === 'pull_request' && Array.isArray(r.pull_requests) && r.pull_requests.some((p) => p?.number === pr))
  // REVOCATION (no ordering, deliberately). The inputs of two executions with one digest are identical, so a failure on this
  // digest can only be a flake or image/runner drift, never a code defect, and it still must not be papered over by an
  // earlier green run: a failing job (or a runner step that failed, even in a job `cancel-in-progress` later ended as
  // `cancelled`) revokes the pass whatever ran before or after it, in any run or attempt. After one, that shard runs in full
  // until its inputs change (CI minutes only; the gate still gets a real run). Revoking needs neither the head trust files nor
  // the runner label: it fails closed. A failed job whose log has no digest line died before the key step and proves nothing.
  const logs = new Map()
  const logOf = async (id) => {
    if (!logs.has(id)) logs.set(id, await api(`/actions/jobs/${id}/logs`))
    return logs.get(id)
  }
  const shardJobs = []
  for (const run of runs) {
    const jobs = await api(`/actions/runs/${run.id}/jobs?filter=all&per_page=100`)
    // One page of 100 is all it reads: a listing that says it holds more (or says nothing sound) could hide a same-digest failure.
    const listed = Array.isArray(jobs?.jobs) ? jobs.jobs : []
    if (!Number.isInteger(jobs?.total_count) || jobs.total_count !== listed.length) return { hit: false, why: `run ${run.id} jobs listing incomplete` }
    for (const job of listed) {
      if (job?.name !== jobName) continue
      shardJobs.push({ run, job })
      const steps = Array.isArray(job.steps) ? job.steps : []
      const failed = job.conclusion === 'failure' || job.conclusion === 'timed_out' ||
        steps.some((s) => (RUNNER_STEP.test(s?.name ?? '') || FULL_RUNNER_STEP.test(s?.name ?? '')) && s.conclusion === 'failure')
      if (!failed) continue
      const log = await logOf(job.id)
      if (typeof log === 'string' && firstDigest(log) === digest) return { hit: false, why: `run ${run.id} attempt ${job.run_attempt} failed on this digest` }
    }
  }
  const headOk = new Map()
  for (const { run, job } of shardJobs) {
    if (!(job.conclusion === 'success' && Array.isArray(job.labels) && job.labels.includes(runner) &&
      Array.isArray(job.steps) && job.steps.some((s) => ranArms.test(s?.name ?? '') && s.conclusion === 'success'))) continue
    if (!headOk.has(run.head_sha)) {
      let same = typeof run.head_sha === 'string' && /^[0-9a-f]{40}$/.test(run.head_sha)
      for (const f of TRUST_FILES) {
        if (!same) break
        const c = await api(`/contents/${f}?ref=${run.head_sha}`)
        same = c?.sha === blobs[f]
      }
      headOk.set(run.head_sha, same)
    }
    if (!headOk.get(run.head_sha)) continue
    const log = await logOf(job.id)
    if (typeof log === 'string' && firstDigest(log) === digest) return { hit: true, proof: `run ${run.id} job ${job.id} (head ${run.head_sha.slice(0, 12)})` }
  }
  return { hit: false, why: `no green ${jobName} on ${runner} with this digest among the PR's last ${MAX_RUNS} runs` }
}

/**
 * `api` with each path fetched once: the lookup asks about every shard, and without this each shard would refetch the same
 * run list, job lists, logs and trust-file blobs (8 shards x ~11 listings) inside the lookup job's timeout. Failures are
 * remembered too, so a broken endpoint is a miss for every shard after one attempt. Proof and revocation stay per shard
 * (findPass decides them from what it reads); only the reads are shared.
 * @param {(p: string) => Promise<any>} api
 */
export function memoApi(api) {
  const seen = new Map()
  return (p) => {
    if (!seen.has(p)) seen.set(p, api(p))
    return seen.get(p)
  }
}

/** Every tracked path in the checkout (`git ls-files -z`), or null on any git problem. @param {string} root */
export function trackedFiles(root) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error || r.status !== 0) return null
  return r.stdout.split('\0').filter((p) => p !== '')
}

/** Git blob ids of TRUST_FILES at HEAD. @param {string} root */
function headBlobs(root) {
  const out = {}
  for (const f of TRUST_FILES) {
    const r = spawnSync('git', ['rev-parse', `HEAD:${f}`], { cwd: root, encoding: 'utf8' })
    out[f] = r.status === 0 ? r.stdout.trim() : ''
  }
  return out
}

/** GitHub REST client over fetch; text for job logs, JSON otherwise; throws on a non-2xx. */
function githubApi(env) {
  const base = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`
  return async (p) => {
    const res = await fetch(base + p, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`GET ${p}: HTTP ${res.status}`)
    return p.endsWith('/logs') ? res.text() : res.json()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.env
  const root = process.cwd()
  const mode = process.argv[2]
  if (mode !== '--print' && mode !== '--find') {
    console.error('usage: node scripts/sql-arms-ci-pass-key.mjs --print | --find')
    process.exit(2)
  }
  const tracked = trackedFiles(root)
  const d = tracked === null ? { digest: '', why: 'git ls-files failed (not a checkout?)' } : passDigest({ root, tracked, node: process.version })
  console.log(`digest=${d.digest}`)
  if (mode === '--print') {
    // In the SHARD job, the first step after checkout and setup-node: a later run's lookup reads this line as the job's digest.
    if (d.digest === '') console.error(`sql-arms-ci-pass-key: no digest — ${d.why}; the shard runs`)
    else console.error(`${DIGEST_LINE}${d.digest} (${d.files} dependency files, node ${process.version})`)
    process.exit(0)
  }
  // --find, in the hosted lookup job: one verdict per shard (hit_<i>). Deliberately NOT the DIGEST_LINE wording.
  console.error(d.digest === '' ? `sql-arms-ci-pass-key: lookup has no digest — ${d.why}` : `sql-arms-ci-pass-key: looking up digest=${d.digest}`)
  const shards = Number(env.SHARDS)
  const api = memoApi(githubApi(env)) // one set of GitHub reads for all shards
  for (let shard = 1; shard <= (Number.isInteger(shards) && shards > 0 && shards <= 8 ? shards : 0); shard++) {
    let result
    try {
      if (!env.GH_TOKEN || !env.GITHUB_REPOSITORY) throw new Error('GH_TOKEN / GITHUB_REPOSITORY not set')
      result = await findPass({
        digest: d.digest, pr: Number(env.PR), shard, shards, runner: env.RUNNER ?? '',
        branch: env.GITHUB_HEAD_REF ?? '', blobs: headBlobs(root), fullOnly: env.FULL_ONLY !== 'false', api,
      })
    } catch (e) {
      result = { hit: false, why: `lookup failed: ${e instanceof Error ? e.message : String(e)}` }
    }
    console.error(result.hit ? `shard ${shard}/${shards}: HIT — already passed on identical inputs: ${result.proof}` : `shard ${shard}/${shards}: miss — ${result.why}`)
    console.log(`hit_${shard}=${result.hit ? 'true' : 'false'}`)
  }
}
