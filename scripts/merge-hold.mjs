#!/usr/bin/env node
// Cooperative merge lock, session side: take, release or list the `merge-hold` label.
//
//   npm run merge-hold -- <pr>                          # take (or keep) the hold on a PR
//   npm run merge-hold -- <pr> --release --reason "…"   # remove it (only from the PR's own branch, or a detached checkout exactly at its head sha; others wait for expiry or the owner)
//   npm run merge-hold -- --status [<pr>]               # list the holds, read only
//   npm run merge-hold -- --status <pr> --json          # one JSON line {"pr":N,"blockedBy":[…]} for tools
//
// A session that hands the owner a hard-stop PR's `npm run merge` line runs the first form right
// before, and reports its "confirmed" / "NOT confirmed" line. While the hold is active (90 min) other
// PRs' `npm run merge` refuse, so the waiting PR is not made stale by merges in between.
//
// This NEVER merges and is not the owner-reserved merge command. The lock is cooperative and
// best-effort, not exclusion: see scripts/lib/merge-hold.mjs for what it can and cannot do.
// Exit codes: 0 done · 1 refused (closed / draft PR, or a release from another branch / sha) or NOT confirmed · 2 usage/environment error.

import { execFileSync } from 'node:child_process'
import { execGh } from './lib/merge-gate.mjs'
import { runMergeHold } from './lib/merge-hold.mjs'

const gh = execGh(execFileSync)

const clock = {
  now: () => Date.now(),
  sleepSync: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
}

function currentBranch() {
  try {
    const b = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return b && b !== 'HEAD' ? b : null
  } catch {
    return null
  }
}

// This checkout's HEAD commit (40-hex, lowercase), or null when it cannot be read. Only a detached checkout is judged by it.
function currentHead() {
  try {
    const h = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return /^[0-9a-f]{40}$/.test(h) ? h : null
  } catch {
    return null
  }
}

const { code } = runMergeHold({ argv: process.argv.slice(2), gh, clock, io: console, currentBranch, currentHead })
process.exitCode = code
