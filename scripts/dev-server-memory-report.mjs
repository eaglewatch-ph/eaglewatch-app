#!/usr/bin/env node
// scripts/dev-server-memory-report.mjs — report the e2e server's memory
// restarts and the runner's memory for a Playwright CI step.
//
//   node scripts/dev-server-memory-report.mjs <playwright-log> [<sampler-log>]
//
// Prints a ::warning:: when the server (next dev, or next start under
// E2E_SERVER=start) restarted itself over its heap threshold
// (or the runner ran low on RAM), and appends one line to the job summary.
// ALWAYS exits 0: the suite's own exit code is the verdict, and a reporting
// bug must never fail or mask it. Why: scripts/lib/dev-server-memory.mjs.

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { annotation, devServerVerdict } from './lib/dev-server-memory.mjs'

try {
  const [logFile, samplesFile] = process.argv.slice(2)
  const verdict = devServerVerdict({
    log: readFileSync(logFile, 'utf8'),
    samples: samplesFile && existsSync(samplesFile) ? readFileSync(samplesFile, 'utf8') : '',
    nodeOptions: process.env.NODE_OPTIONS,
    // playwright.config.ts boots next start when E2E_SERVER=start (e2e.yml).
    server: process.env.E2E_SERVER === 'start' ? 'start' : 'dev',
  })
  console.log(verdict.message)
  const cmd = annotation(verdict)
  if (cmd) console.log(cmd)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${verdict.summary}\n`)
} catch (err) {
  console.log(`dev-server-memory-report: could not report (${err instanceof Error ? err.message : err})`)
}
