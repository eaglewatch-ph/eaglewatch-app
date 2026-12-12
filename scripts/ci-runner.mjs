#!/usr/bin/env node
// `npm run ci:runner -- <status | set <group|all> <label> | hosted <group|all> [--requeue] [--dry-run]>`
// Switch eaglewatch CI job groups between Ubicloud and GitHub-hosted runners.
// Runbook: .github/workflows/README.md → Runners.
import { execFileSync } from 'node:child_process'
import { execGh } from './lib/merge-gate.mjs'
import { runCiRunner } from './lib/ci-runner.mjs'

const gh = execGh(execFileSync)
const { code } = await runCiRunner({ argv: process.argv.slice(2), gh, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
process.exit(code)
