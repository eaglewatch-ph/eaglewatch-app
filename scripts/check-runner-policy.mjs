#!/usr/bin/env node
// scripts/check-runner-policy.mjs — `npm run lint:runner-policy`
//
// Managed runners (Ubicloud) are reached ONLY through vars.CI_RUNNER_<GROUP> with
// the group's hosted fallback (runner-groups.mjs: 'ubuntu-latest', BROWSER 'ubuntu-24.04'),
// only by jobs that hold no secrets, and only with
// permissions ⊆ { contents: read, issues: write, pull-requests: read }. Secret-bearing jobs stay on
// GitHub-hosted labels. Rules + why: scripts/lib/runner-policy.mjs and
// docs/superpowers/specs/2026-10-08-ci-managed-runners-design.md §5.
//
// ANTI-BLINDNESS: (a) the census inside runnerPolicyFindings (every routed job
// and every required-hosted job must be FOUND); (b) a planted fixture with
// exactly 4 violations must report exactly 4 before the real scan counts.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runnerPolicyFindings } from './lib/runner-policy.mjs'

const DIR = '.github/workflows'
const FIXTURE = 'scripts/__fixtures__/runner-policy/planted.yml'
const PLANTED = 4

function main() {
  const real = new Map(
    fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => [f, fs.readFileSync(path.join(DIR, f), 'utf8')]),
  )
  const baseline = runnerPolicyFindings(real)
  const withPlant = runnerPolicyFindings(new Map(real).set('planted.yml', fs.readFileSync(FIXTURE, 'utf8')))
  const planted = withPlant.filter((f) => f.startsWith('planted.yml'))
  if (planted.length !== PLANTED) {
    console.error(`runner-policy: planted fixture reported ${planted.length}/${PLANTED} — the guard is blind:\n  ${planted.join('\n  ')}`)
    process.exit(1)
  }
  if (baseline.length) {
    for (const f of baseline) console.error(`  ${f}`)
    console.error(`\nrunner-policy: ${baseline.length} finding(s). See .github/workflows/README.md → Runners.`)
    process.exit(1)
  }
  console.log(`✓ runner-policy: ${real.size} workflows, routed + hosted census complete, 0 findings (planted fixture ${PLANTED}/${PLANTED})`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
