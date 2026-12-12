#!/usr/bin/env node
// `node scripts/ci-allowance-env-check.mjs` — step in ci-allowance.yml that runs before the allowance check: fails (exit 1)
// unless the `ci-allowance` environment is limited to the branch `main` AND the secret sits only there, not also or
// instead at repository or organisation level (see scripts/lib/ci-allowance-env.mjs).
// Env: GH_TOKEN (the CI_ALLOWANCE_TOKEN secret; needs repo admin, which the classic `repo` scope gives), REPO (owner/name).
// An empty token is skipped here: the check step right after reports it with the setup pointer. Never prints the token.
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { verifyEnvironment } from './lib/ci-allowance-env.mjs'

const repo = process.env.REPO ?? process.env.GITHUB_REPOSITORY ?? ''
if (!process.env.GH_TOKEN) {
  console.log('CI_ALLOWANCE_TOKEN is empty: skipping the environment check (the allowance check reports the missing token).')
  process.exit(0)
}
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.log('::error::REPO is not set to owner/name, so the ci-allowance environment could not be checked.')
  process.exit(1)
}
// `gh api -i` prints the status line and headers even for a non-2xx answer (and exits 1), so the HTTP status is known.
// Each call has its own time limit (CALL_TIMEOUT_MS, overridable for the tests): a stalled call kills gh and becomes a thrown, named
// failure, so the step ends red well inside its step timeout in ci-allowance.yml instead of hanging until the job is cancelled.
const CALL_TIMEOUT_MS = Number(process.env.CI_ALLOWANCE_CALL_TIMEOUT_MS) || 30_000
const ghGet = (apiPath) => {
  const r = spawnSync('gh', ['api', '-i', apiPath], { encoding: 'utf8', timeout: CALL_TIMEOUT_MS, killSignal: 'SIGKILL' })
  const shown = apiPath.split('?')[0]
  const m = /^HTTP\/\S+\s+(\d{3})/.exec(String(r.stdout ?? ''))
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`gh api ${shown} timed out after ${Math.round(CALL_TIMEOUT_MS / 1000)} seconds`)
  if (r.error || !m) {
    const reason = String(r.stderr || r.error?.message || 'no HTTP answer').trim().split('\n')[0]
    throw new Error(`gh api ${shown} failed (${reason})`)
  }
  const rateLimitRemaining = /^x-ratelimit-remaining:\s*(\d+)\s*$/im.exec(String(r.stdout).split(/\r?\n\r?\n/)[0])?.[1]
  const body = String(r.stdout).split(/\r?\n\r?\n/).slice(1).join('\n\n').trim()
  let json = null
  try { json = body ? JSON.parse(body) : null } catch { /* a non-JSON body: the status still counts */ }
  return { status: Number(m[1]), json, rateLimitRemaining }
}
const { ok, kind, problems } = verifyEnvironment(ghGet, repo)
if (ok) {
  console.log('The ci-allowance environment is limited to the branch main, and CI_ALLOWANCE_TOKEN is set only there.')
  process.exit(0)
}
for (const p of problems) console.log(`::error::ci-allowance environment: ${p}`)
// The kind goes to a step output so the job summary names the real cause (a token problem is not an environment problem).
if (process.env.GITHUB_OUTPUT) { try { appendFileSync(process.env.GITHUB_OUTPUT, `kind=${kind}\n`) } catch { /* the summary then names every possible cause */ } }
if (kind === 'token') console.log('::error::The CI_ALLOWANCE_TOKEN secret was refused by GitHub. Rotate the token (.github/workflows/README.md, CI allowance, "Rotation"); the allowance check did not run.')
else if (kind === 'access') console.log('::error::The CI_ALLOWANCE_TOKEN secret cannot reach this repository or its ci-allowance environment. Use a classic token of the owner account with the repo scope, authorised for SSO if the organisation requires it (.github/workflows/README.md, CI allowance, "Credential"); the allowance check did not run.')
else if (kind === 'unreadable') console.log('::error::GitHub did not answer the environment check (network trouble or a timed-out call), so nothing could be confirmed. Re-run the workflow; the allowance check did not run.')
else if (kind === 'busy') console.log('::error::GitHub is busy or rate-limited (a server error, HTTP 429, or a 403 for an exhausted rate limit), so nothing could be confirmed. Nothing is wrong with the token or the environment as far as this check knows; the next run retries (or re-run the workflow); the allowance check did not run.')
else console.log('::error::The CI_ALLOWANCE_TOKEN secret must sit ONLY in an environment whose deployment branches are limited to main (no repository or organisation secret of that name). Fix the environment first (.github/workflows/README.md, CI allowance, "Credential"); the allowance check did not run.')
process.exit(1)
