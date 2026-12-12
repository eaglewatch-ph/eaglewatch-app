#!/usr/bin/env node
// scripts/check-shallow-url-params.mjs  —  `npm run lint:shallow-params`
//
// Guards the split `useUrlParams().writeParams` now has: navigate for params a
// Server Component reads, write shallow for params only the client reads. The
// matchers and the WHY are in scripts/lib/shallow-param-matchers.mjs.
//
// ── WHAT THIS BLOCKS, AND WHAT IT ONLY REPORTS ─────────────────────────────────
//
// BLOCKING — `must-navigate`: a `{ shallow: true }` write of a param the route's
// page.tsx reads. That is a correctness bug with no upside: the address bar moves,
// the server never re-renders, and the page shows data that disagrees with its own
// URL. It is also the regression this PR could introduce later, which is the point
// of having the guard at all.
//
// ADVISORY — `should-be-shallow`: a navigating write of params nothing on the route
// reads. That IS the defect this guard was written for (`?view=` on the two stats
// dashboards), but the scan cannot prove it file-by-file, so it must not fail a
// build. Two honest limits:
//
//   1. A component's route is resolved as the nearest ancestor directory with a
//      page.tsx. For a component that sits beside its own page that is right; for a
//      SHARED component the real route is wherever it is IMPORTED, which needs an
//      import-closure walk this script does not do (lint:tap has one). 30 of the 114
//      call sites are in files with no page.tsx above them at all.
//   2. Only ~a quarter of call sites are judged. The rest are reported UNRESOLVED —
//      a dynamic key (`sp.forEach((v, k) => q.set(k, v))`), or a page.tsx whose
//      searchParams shape these regexes cannot enumerate. Reported, never assumed:
//      silently skipping what it cannot read is how three guards in this repo
//      shipped a false green.
//
// ── ANTI-BLINDNESS ─────────────────────────────────────────────────────────────
// A matcher that stops matching reports a clean run. So the two routes this guard
// exists for are asserted BY NAME every time: their server-read key sets must still
// come back non-empty and must still contain the filter params and NOT contain
// `view`. If the derivation goes blind, KNOWN_ROUTES fails the run — a zero finding
// count never can.

import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { judgeFile, routeDirFor, serverReadKeys } from './lib/shallow-param-matchers.mjs'

const ROOT = process.cwd()
const args = process.argv.slice(2)
const VERBOSE = args.includes('--verbose')
/** Promote the advisory direction to a failure — for a deliberate sweep, not CI. */
const STRICT = args.includes('--strict')

// Derivation controls. `serverRead` names params the page MUST still be seen to read;
// `clientOnly` names params it must NOT — that is the classification the whole guard
// turns on, so if it ever flips, this fails loudly instead of going quiet.
const KNOWN_ROUTES = [
  {
    route: 'app/dashboard/reports/securityassistant/uir/stats',
    serverRead: ['from', 'to', 'client'],
    clientOnly: ['view'],
  },
  {
    route: 'app/dashboard/reports/securityassistant/critical-incident/stats',
    serverRead: ['from', 'to', 'client'],
    clientOnly: ['view'],
  },
  {
    // Store-shifts Dashboards (2026-10): the list/workload writers live in
    // components/store-shifts/* (no ancestor page.tsx → UNRESOLVED), so these
    // entries are what keep the server/client split honest for them.
    route: 'app/dashboard/reports/securityassistant/mcdonalds/dashboard',
    serverRead: ['from', 'to', 'asof', 'as'],
    clientOnly: ['page', 'wpage', 'q', 'sa', 'region', 'shift', 'hrs', 'issues', 'nowindow'],
  },
  {
    route: 'app/dashboard/reports/securityassistant/planet-sports/dashboard',
    serverRead: ['from', 'to', 'asof', 'as'],
    clientOnly: ['page', 'wpage', 'q', 'sa', 'area', 'brand', 'issues', 'nowindow'],
  },
]

function checkKnownRoutes() {
  const problems = []
  for (const k of KNOWN_ROUTES) {
    const dir = join(ROOT, k.route)
    if (!existsSync(join(dir, 'page.tsx'))) {
      problems.push(`${k.route}: page.tsx is gone — update KNOWN_ROUTES deliberately.`)
      continue
    }
    const server = serverReadKeys(dir, ROOT)
    if (!server) { problems.push(`${k.route}: page.tsx unreadable.`); continue }
    if (server.blind) { problems.push(`${k.route}: derived NO keys — the matcher has gone blind.`); continue }
    for (const key of k.serverRead) {
      if (!server.keys.has(key)) problems.push(`${k.route}: no longer derives \`${key}\` as server-read (${server.keys.size} keys from ${server.sources.length} files).`)
    }
    for (const key of k.clientOnly) {
      if (server.keys.has(key)) problems.push(`${k.route}: now derives \`${key}\` as server-read — if that is a real change, this guard's advice for it has inverted.`)
    }
  }
  return problems
}

function scanFiles() {
  const tracked = execFileSync('git', ['ls-files', 'app', 'components'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split('\n')
    .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
  const files = []
  for (const f of tracked) {
    if (!existsSync(f)) continue
    const src = readFileSync(f, 'utf8')
    if (src.includes('writeParams')) files.push({ file: f, src })
  }
  return files
}

function main() {
  const known = checkKnownRoutes()
  const files = scanFiles()
  const findings = []
  const unresolved = []
  let calls = 0
  for (const { file, src } of files) {
    const r = judgeFile({ file, src, routeDir: routeDirFor(file, ROOT), repoRoot: ROOT })
    calls += r.calls
    findings.push(...r.findings)
    unresolved.push(...r.unresolved)
  }

  const blocking = findings.filter((f) => f.kind === 'must-navigate')
  const advisory = findings.filter((f) => f.kind === 'should-be-shallow')

  console.log(`lint:shallow-params — ${files.length} files, ${calls} writeParams calls, ${calls - unresolved.length} judged, ${unresolved.length} unresolved`)

  if (known.length) {
    console.error('\nDERIVATION CONTROL FAILED — this guard cannot be trusted this run:')
    for (const p of known) console.error(`  ${p}`)
  }

  if (blocking.length) {
    console.error(`\n${blocking.length} shallow write(s) of a param the server reads:`)
    for (const f of blocking) console.error(`  ${f.file}:${f.line} — ${f.why}`)
  }

  if (advisory.length) {
    console.log(`\nADVISORY — ${advisory.length} navigating write(s) of params no Server Component on the route reads.`)
    console.log('  Route is guessed from the nearest ancestor page.tsx, so a shared component may be')
    console.log('  attributed to the wrong route. Check before changing anything.')
    for (const f of advisory) console.log(`  ${f.file}:${f.line} — ${f.why}`)
  }

  if (VERBOSE && unresolved.length) {
    console.log(`\nUNRESOLVED (${unresolved.length}) — not judged in either direction:`)
    for (const u of unresolved) console.log(`  ${u.file}:${u.line} — ${u.why}`)
  } else if (unresolved.length) {
    console.log(`\n${unresolved.length} call(s) could not be judged; re-run with --verbose to list them.`)
  }

  const failed = known.length > 0 || blocking.length > 0 || (STRICT && advisory.length > 0)
  if (!failed) console.log('\n✓ no blocking violations')
  process.exit(failed ? 1 : 0)
}

main()
