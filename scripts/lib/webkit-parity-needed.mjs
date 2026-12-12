// Does a PR need the macOS WebKit date+time parity run? — the pure rule behind the `decide` job of
// .github/workflows/datetime-webkit.yml (CLI: scripts/webkit-parity-needed.mjs), plus the verdict of that
// workflow's REPORTER job. No I/O: the CLI reads stdin / files and hands text in.
//
// WHY THE CHECK IS SPLIT IN THREE JOBS. The parity run is on `macos-15` (~10x the Linux price, because only Apple ICU
// prints Safari's " at " join), and its `paths:` carried package.json + package-lock.json so a Playwright bump would
// re-prove the WebKit build. Measured over a month: 29 dependency PRs paid ~2-3 macOS minutes each and not one of them
// changed Playwright. So the macOS job now runs on a dependency PR only when Playwright's resolved version moved.
//
// A skipped JOB reports `skipping`, which the merge gate refuses for an OBLIGED check (scripts/lib/expected-checks.mjs
// registers `WebKit date+time parity` for every PR the workflow's paths cover, and a lockfile-only PR still triggers the
// workflow). So the skip must never sit on the job that carries the registered name:
//   decide (ubuntu, ~10s)  ->  macOS job (skipped when run=false; its name is NOT registered)
//                          ->  reporter, named `WebKit date+time parity`, ALWAYS runs and passes or fails by
//                              webkitParityVerdict() below.
//
// FAIL CLOSED. Every way this rule can fail to be sure answers "run the macOS job": a non-PR event, a file list that
// is empty or shorter than the PR's own count (the files endpoint stops at 3000), a trigger that cannot be explained,
// a lockfile that is unreadable, unparseable or has none of the Playwright packages. Only a positive, complete answer
// skips. The CLI runs from the BASE branch's copy (the same trick as checks.yml's docs-only decide step), so a PR
// cannot rewrite its own skip rule; the PR that introduces the script has no base copy and therefore runs the job.

import { EXPECTED_CHECKS, matchesPath } from './expected-checks.mjs'

export const WEBKIT_CHECK_NAME = 'WebKit date+time parity'
// What pins the WebKit build the parity run drives. A change in any resolved version re-proves it.
export const PLAYWRIGHT_LOCK_KEYS = ['node_modules/playwright', 'node_modules/playwright-core', 'node_modules/@playwright/test']
export const LOCKFILE = 'package-lock.json'

/**
 * The paths that mean "the date+time code or the parity harness changed": the registered check's own `paths`, minus the
 * lockfile (which is judged by its CONTENT below). Derived from the registry so there is one list to keep in step
 * (Direction 7 of lint:checks already mirrors it to the workflow's `pull_request.paths`). Throws when the
 * registration is gone — the CLI turns a throw into "run the job".
 */
export function parityPaths(checks = EXPECTED_CHECKS) {
  const check = checks.find((c) => c.name === WEBKIT_CHECK_NAME)
  if (!check || !Array.isArray(check.paths) || check.paths.length === 0) {
    throw new Error(`no path-obliged registration named "${WEBKIT_CHECK_NAME}" in expected-checks.mjs`)
  }
  return check.paths.filter((p) => p !== LOCKFILE)
}

/**
 * The resolved Playwright versions in a package-lock.json text: `{ key: version | null }` for each of
 * PLAYWRIGHT_LOCK_KEYS, or null when the text cannot be trusted (not JSON, no `packages` map, or none of the three
 * packages present — a lockfile without Playwright at all is a reader gone blind, not a repo without Playwright).
 * @param {string | null | undefined} lockText
 */
export function playwrightVersions(lockText) {
  if (typeof lockText !== 'string' || lockText.trim() === '') return null
  let lock
  try {
    lock = JSON.parse(lockText)
  } catch {
    return null
  }
  const packages = lock && typeof lock === 'object' ? lock.packages : null
  if (!packages || typeof packages !== 'object') return null
  const out = {}
  let found = 0
  for (const key of PLAYWRIGHT_LOCK_KEYS) {
    const version = packages[key]?.version
    out[key] = typeof version === 'string' && version !== '' ? version : null
    if (out[key] !== null) found++
  }
  return found === 0 ? null : out
}

/**
 * @param {object} args
 * @param {string} args.eventName  github.event_name
 * @param {{ filename: string, previous_filename?: string | null }[] | null} args.files  the PR's changed files; null = unreadable
 * @param {number} args.expectCount  the PR payload's changed_files (a shorter list is truncated)
 * @param {string | null} args.baseLockText  package-lock.json at the PR's base sha; null = unreadable
 * @param {string | null} args.headLockText  package-lock.json at the PR's head sha; null = unreadable
 * @param {string[]} [args.paths]  override for tests; default parityPaths()
 * @returns {{ run: boolean, why: string }}  run=false is the ONLY answer that skips the macOS job
 */
export function webkitParityNeeded({ eventName, files, expectCount, baseLockText, headLockText, paths = parityPaths() }) {
  if (eventName !== 'pull_request') return { run: true, why: `event is "${eventName}", not a pull request — the macOS parity run is not skipped.` }
  if (!Array.isArray(files) || files.length === 0) return { run: true, why: 'the changed-file list is missing or empty — running.' }
  if (!Number.isSafeInteger(expectCount) || files.length !== expectCount) {
    return { run: true, why: `the file list has ${files.length} entries but the PR changed ${expectCount} — truncated or unreadable, running.` }
  }

  const names = (f) => [f.filename, f.previous_filename].filter((n) => typeof n === 'string' && n !== '')
  for (const f of files) {
    if (names(f).length === 0) return { run: true, why: 'a changed-file row has no filename — running.' }
    for (const n of names(f)) {
      const hit = paths.find((p) => matchesPath(p, n))
      if (hit) return { run: true, why: `"${n}" is in the parity path list (${hit}) — running.` }
    }
  }

  // Nothing in the date+time / harness list moved. The only other way into the workflow is the lockfile.
  if (!files.some((f) => names(f).includes(LOCKFILE))) {
    return { run: true, why: `no changed file is in the parity path list or is ${LOCKFILE} — unexpected for a run of this workflow, running.` }
  }
  const base = playwrightVersions(baseLockText)
  const head = playwrightVersions(headLockText)
  if (!base || !head) {
    return { run: true, why: `the ${!base ? 'base' : 'head'} ${LOCKFILE} is unreadable or lists no Playwright package — running.` }
  }
  const moved = PLAYWRIGHT_LOCK_KEYS.filter((k) => base[k] !== head[k])
  if (moved.length > 0) {
    return { run: true, why: `Playwright moved in ${LOCKFILE}: ${moved.map((k) => `${k} ${base[k] ?? 'absent'} -> ${head[k] ?? 'absent'}`).join(', ')} — running.` }
  }
  return {
    run: false,
    why: `only ${LOCKFILE} changed and Playwright is unchanged (${PLAYWRIGHT_LOCK_KEYS.map((k) => `${k.replace('node_modules/', '')} ${head[k] ?? 'absent'}`).join(', ')}) — the macOS parity run is skipped.`,
  }
}

/**
 * What the REPORTER job (the one carrying the registered check name) must answer. Pure.
 *
 * Passes only when decide succeeded AND (decide said the macOS run is not needed, OR the macOS run succeeded). Anything
 * else fails: a failed / cancelled / skipped decide, and — the case that matters — a macOS job that was needed but
 * ended failure, cancelled or skipped. `run` is compared to the exact string 'false'; an empty output (the decide step
 * died before writing it) is "needed".
 *
 * @param {{ decideResult: string, run: string, macosResult: string }} args  the `needs.<job>.result` strings and decide's output
 * @returns {{ ok: boolean, why: string }}
 */
export function webkitParityVerdict({ decideResult, run, macosResult }) {
  if (decideResult !== 'success') {
    return { ok: false, why: `the decide job ended "${decideResult}", so nobody established whether the macOS parity run was needed.` }
  }
  if (run === 'false') return { ok: true, why: 'decide: the macOS parity run is not needed for this PR.' }
  if (macosResult === 'success') return { ok: true, why: 'the macOS parity run passed.' }
  return { ok: false, why: `the macOS parity run was needed (decide output "${run}") but ended "${macosResult}".` }
}
