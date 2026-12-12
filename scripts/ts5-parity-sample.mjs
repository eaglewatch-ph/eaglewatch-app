#!/usr/bin/env node
// scripts/ts5-parity-sample.mjs - TEMPORARY (#2992): classify the nightly TS 5.9 parity sample.
//
//   node scripts/ts5-parity-sample.mjs --check-expiry [<utc-day>]     (BEFORE the TS 5.9 run: exit 3 = expired, print the notice, skip the run)
//   node scripts/ts5-parity-sample.mjs <ts5-log-file> <ts5-exit-code> <version-check-exit-code>
//
// The nightly `Typecheck + lints` leg ran TS 7 (the gate) and it passed on this commit; the step then ran the TS 5.9 rollback on the
// SAME commit. This prints one marker line (TS5-PARITY completed:clean | completed:MISMATCH | not-completed:<install|oom|timeout|other>) to the
// log and the job summary and exits 1 ONLY on a confirmed MISMATCH, so the nightly's existing broken-main:checks tripwire opens the issue.
// An OOM is a visible warning ("TS 5.9 fallback no longer fits"), never a silent skip and never a mismatch. After EXPIRES the step
// reports `expired` and does nothing: the step and this file are removed once two `completed` samples exist (or the expiry is
// reported with fewer than two, which is itself an outcome).
import { appendFileSync, readFileSync } from 'node:fs'
import { classifyParity } from './lib/tsc-memory.mjs'

/** First UTC day the sample no longer runs: about 14 days after the merge (the merging session sets the real date). */
export const EXPIRES = '2026-12-26'

/** Exit code of `--check-expiry` when the sample has expired (anything else, even a crash, lets the step carry on and classify). */
export const EXIT_EXPIRED = 3

const [file, code, versionCode] = process.argv.slice(2)
const out = (/** @type {string} */ line) => {
  console.log(line)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`)
}
// utc-today-ok: a CI-only expiry date compared to the runner's UTC clock; no PHT business day is involved
const today = file === '--check-expiry' && code ? code : new Date().toISOString().slice(0, 10)
if (today >= EXPIRES) {
  out(`TS5-PARITY expired (${EXPIRES}): remove the sample step and scripts/ts5-parity-sample.mjs; count the completed samples in earlier nightly summaries`)
  process.exit(file === '--check-expiry' ? EXIT_EXPIRED : 0)
}
if (file === '--check-expiry') process.exit(0)
let log = ''
try { log = readFileSync(file, 'utf8') } catch { /* no log = no result */ }
const r = classifyParity({ log, exitCode: Number(code), versionOk: Number(versionCode) === 0 })
out(r.marker)
if (r.warn) console.log(`::${r.fail ? 'error' : 'warning'} title=TS 5.9 parity sample::${r.warn}`)
process.exit(r.fail ? 1 : 0)
