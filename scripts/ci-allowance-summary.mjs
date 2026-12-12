#!/usr/bin/env node
// `node scripts/ci-allowance-summary.mjs <result.json>` — prints the job-summary Markdown for ci-allowance.yml.
// Env: CI_ALLOWANCE_EXIT (the tool's exit code), CI_ALLOWANCE_APPLY ('true' | 'false'), CI_ALLOWANCE_CHECK (the check step's
// conclusion; 'skipped' means it never started), CI_ALLOWANCE_STARTED ('false' = the step stopped before calling the tool), CI_ALLOWANCE_ENVCHECK_KIND (why the environment check failed: token | access | unreadable | busy | environment; empty otherwise). Plain Node, never fails the step.
import { readFileSync } from 'node:fs'
import { summaryMarkdown } from './lib/ci-allowance-summary.mjs'

let result = null
try {
  const lines = readFileSync(process.argv[2], 'utf8').trim().split('\n').filter(Boolean)
  result = JSON.parse(lines[lines.length - 1])
} catch { /* no usable result: the summary says so */ }
const apply = process.env.CI_ALLOWANCE_APPLY === 'true' ? true : process.env.CI_ALLOWANCE_APPLY === 'false' ? false : null
const checkRan = process.env.CI_ALLOWANCE_CHECK === 'skipped' ? false : null
const toolStarted = process.env.CI_ALLOWANCE_STARTED === 'false' ? false : null
process.stdout.write(summaryMarkdown(result, { exitCode: process.env.CI_ALLOWANCE_EXIT ?? null, apply, checkRan, toolStarted, envCheckKind: process.env.CI_ALLOWANCE_ENVCHECK_KIND || null }))
