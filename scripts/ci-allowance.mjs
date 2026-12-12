#!/usr/bin/env node
// `npm run ci:allowance -- [--apply] [--json] [--standby=<minutes>]`
// Watchdog for the owner's 2026-11-17 reserve rule: the four routed runner groups stay on Ubicloud all month, so the
// enterprise's included Actions credit pays for the jobs that must run on GitHub-hosted runners. It moves a group found
// on GitHub-hosted back to Ubicloud (unless an open issue carries the ci-allowance:hold label; the notice says STALE HOLD once that hold is over 24 h old), reports Ubicloud being
// unreachable, and warns when the credit is projected to run out. Default is a dry run. Two runners, every 3 hours:
// the MAIN one is a launchd job on the owner's Mac (from a `git archive` copy of scripts/ — so
// everything imported here is plain Node, no npm packages); it records a heartbeat (repo variable
// CI_ALLOWANCE_LAST_CHECK) after each successful --apply run. The BACKUP is the GitHub workflow
// ci-allowance.yml, run with --standby=200: it does the same lookups, but acts only when that
// heartbeat is missing or older than 200 minutes. Exit: 0 ok, 1 failed lookup/apply, 2 usage.
import { execFileSync } from 'node:child_process'
import { runCiAllowance } from './lib/ci-allowance-run.mjs'

function gh(args) {
  try {
    return { ok: true, code: 0, out: execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) }
  } catch (e) {
    return { ok: false, code: typeof e.status === 'number' ? e.status : 1, out: e.stdout ? String(e.stdout) : '', err: (e.stderr || '').toString(), message: e.message }
  }
}

const { code } = await runCiAllowance({
  argv: process.argv.slice(2), gh, now: new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
})
process.exit(code)
