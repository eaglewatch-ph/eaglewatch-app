#!/usr/bin/env node
// Static guard: vercel.json ↔ lib/cron-health/registry.ts lockstep.
//
// The cron-health watchdog only monitors what's in MONITORED_CRONS, and a
// heartbeat entry only means anything if vercel.json actually schedules the
// route (with the SAME cron expression — the registry's schedule drives the
// never-ran detector and the humanized display). This guard fails CI when:
//   1. a vercel.json cron path has no matching heartbeat registry entry
//      (job runs unmonitored) — except the watchdog route itself;
//   2. a heartbeat registry entry has no vercel.json schedule (monitored but
//      never runs → guaranteed false `missing` alert after the grace window);
//   3. a heartbeat entry's schedule differs from vercel.json's;
//   4. a heartbeat entry's route file app/api/cron/<key>/route.ts is absent;
//   5. an exported cron const in registry.ts is not listed in MONITORED_CRONS
//      (defined but silently unmonitored).
// pg_cron entries have no Vercel route — exempt from checks 1–4.
//
// Grep-grade by design (mirrors check-timezone-hydration.mjs): parses the two
// files as text, no TS compilation. Usage: node scripts/check-cron-registry.mjs
//
// The actual parsing is pure and lives in scripts/lib/cron-registry-matchers.mjs
// (unit-tested in scripts/__tests__/cron-registry-matchers.test.ts) — this
// file only does file I/O and reporting.

import fs from 'node:fs'
import path from 'node:path'
import { analyzeRegistry, analyzeVercelCrons, crossCheck } from './lib/cron-registry-matchers.mjs'

const ROOT = process.cwd()
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const problems = []

// ---- vercel.json ----
const vercel = JSON.parse(read('vercel.json'))
const { vercelByKey, problems: vercelProblems } = analyzeVercelCrons(vercel)
problems.push(...vercelProblems)

// ---- registry.ts ----
const src = read('lib/cron-health/registry.ts')
const { entries, problems: registryProblems } = analyzeRegistry(src)
problems.push(...registryProblems)

// ---- cross-checks (heartbeat only) ----
const routeExists = (key) => fs.existsSync(path.join(ROOT, 'app', 'api', 'cron', key, 'route.ts'))
problems.push(...crossCheck(entries, vercelByKey, routeExists))

if (problems.length) {
  console.error(`check-cron-registry: ${problems.length} problem(s)\n`)
  for (const p of problems) console.error('  ✗ ' + p)
  console.error('\nSee lib/cron-health/registry.ts header comments for how to add/monitor a cron.')
  process.exit(1)
}
const heartbeats = entries.filter((e) => e.mode === 'heartbeat')
console.log(`check-cron-registry: OK (${heartbeats.length} heartbeat + ${entries.length - heartbeats.length} pg_cron entries, ${vercelByKey.size} vercel.json crons)`)
