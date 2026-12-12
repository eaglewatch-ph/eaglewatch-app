#!/usr/bin/env node
// scripts/smoke-cold-start.mjs — cold production-build start repro for the EWIAPP-28 shape
//
// Sentry EWIAPP-28 / EWIAPP-2B: React #418 (hydration mismatch) followed by a
// `$RS` / `parentNode` crash, only seen on phones, on a deployed production build.
// smoke-hydration-skew.mjs opens pages on a long-running (dev or prod) server, so it
// never sees the first request a freshly started `next start` serves. This script
// builds once, then starts a FRESH `next start` for each iteration, signs in as the
// target, loads the first two non-writer portal pages (/dashboard + the role home; a guard's /dashboard is
// a render writer, so a guard gets the home + Sound-off History) as the first requests that server ever
// answers, records every HYDRATION_RE console / pageerror line at full length, and
// kills the server again.
//
// The local server talks to PRODUCTION Supabase — the session mint is a prod write; ask the
// owner per batch. (The server and the build read .env.local; the mint moves auth
// last_sign_in_at, and the session is revoked in a top-level finally.) Never run it from a subagent.
// Pages that write during server render are not in the visit list (coldStartPages drops every
// renderWrites spec, which includes a guard's /dashboard, then takes the first two); all non-GET
// requests and non-allow-listed server actions are aborted by the same blocker as smoke-hydration-skew.mjs (scripts/lib/smoke-browser.mjs).
//
// COLD MEANS ONE PAGE. Only the FIRST page of the FIRST scenario in each iteration is truly cold (the first
// request the fresh server ever answers); the role home, and every later scenario, hit a server that has
// already compiled/warmed that route set. Use --iterations to get more cold samples, not more scenarios.
//
// `next build` overwrites .next in this worktree: stop any dev server (or other `next start`) running here
// first, or its build output is replaced under it.
//
// Per iteration: spawn `npx next start -p <port>` (own process group) -> poll
// GET /api/time every 500 ms (60 s cap) -> for each scenario open a FRESH context with the
// target cookies (one mint per run, reused) and first-load /dashboard, then the role home
// -> SIGTERM the server's process group and await its exit. The top-level finally kills any
// live server and revokes every minted session; SIGINT / SIGTERM / SIGHUP / a crash do the
// same before exiting.
//
// Exit codes: 1 if ANY iteration logs a hydration line (#418 / $RS / parentNode ...), a page
// does not load / is redirected / lacks its marker (judgePage — a page that never rendered
// proves nothing), the action map is empty, the server fails to start, or a session could not
// be revoked. 2 on bad usage, always BEFORE any session is minted. In order: bad / unknown flags, a bad
// flag value, a missing --json directory, an unknown --scenarios, a missing .next with --skip-build,
// missing Supabase env, a browser engine that cannot launch, and the port already serving (all before any
// Supabase read); then, AFTER the read-only Supabase lookups, target not found / no login / not a portal
// role; then, AFTER the build, `next build` failed. Nothing is ever minted on an exit-2 path.
// SENTRY: the build and every `next start` get a fake NEXT_PUBLIC_SENTRY_DSN so they cannot report to the
// real project. With --skip-build the reused build's inlined DSN is unknown (a warning is printed).
// --iterations above 20 warns (the session is one ~1h access token reused throughout); max 50.
//
// Needs: SUPABASE_SERVICE_ROLE_KEY in .env.local; an employee with a login; the port free.
//
// Usage (from the repo root):
//   node scripts/smoke-cold-start.mjs (--target guard:<code>|employee:<id> | --guard-code <code> | env SMOKE_GUARD_CODE)
//     [--iterations 5] [--port 4010] [--scenarios <name,…>] [--skip-build] [--headed] [--json out.json]
//   --scenarios defaults to the two phone scenarios with TRUE clocks (iphone-manila,
//   android-manila): the 37 field events carry clock_skew < 1 minute. --skip-build reuses
//   an existing .next build (exit 2 if there is none).

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import {
  parseTarget, coldStartPages, expandPath, selectScenarios, resolveTarget, makeRevoker, actionMapProblem,
  createMintTracker, enginesNeeded, validateFlags, SCENARIOS,
} from './lib/smoke-hydration.mjs'
import {
  sessionCookiesFor, newSmokeContext, visitPage, parseArgs, readEnvLocal, createBrowserPool, installBailOut, writeReportSync, isDir,
} from './lib/smoke-browser.mjs'

const USAGE = 'Usage: node scripts/smoke-cold-start.mjs (--target guard:<code>|employee:<id> | --guard-code <code> | env SMOKE_GUARD_CODE) [--iterations 5] [--port 4010] [--scenarios <name,…>] [--skip-build] [--headed] [--json file]'
const fail2 = (msg) => { console.error(msg); process.exit(2) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── args: every check here runs BEFORE any build, Supabase read or session mint ─
const args = parseArgs(process.argv.slice(2))
const KNOWN_ARGS = new Set(['target', 'guard-code', 'iterations', 'port', 'scenarios', 'skip-build', 'headed', 'json'])
const strayArgs = Object.keys(args).filter((k) => !KNOWN_ARGS.has(k))
if (strayArgs.length) fail2(`unknown option(s): ${strayArgs.map((k) => `--${k}`).join(', ')}\n${USAGE}`)
const flagErrs = validateFlags(args, {
  booleans: ['skip-build', 'headed'],
  valued: ['target', 'guard-code', 'iterations', 'port', 'scenarios', 'json'],
  argv: process.argv.slice(2), // a stray positional (e.g. `employee:<uuid>` without --target) exits 2, never runs an unnamed target
}, { dirExists: isDir })
if (flagErrs.length) fail2(`${flagErrs.join('\n')}\n${USAGE}`)

let target
try { target = parseTarget(args, { SMOKE_GUARD_CODE: process.env.SMOKE_GUARD_CODE }) } catch (e) { fail2(e.message) }
const intArg = (name, dflt, lo, hi) => {
  const raw = args[name] ?? String(dflt)
  const n = Number(raw)
  if (!/^\d+$/.test(raw) || n < lo || n > hi) fail2(`bad --${name} ${raw}: want an integer ${lo}..${hi}\n${USAGE}`)
  return n
}
const ITERATIONS = intArg('iterations', 5, 1, 50)
if (ITERATIONS > 20) console.error(`warning: --iterations ${ITERATIONS} > 20 — the one minted session is a ~1h access token reused for every iteration; later iterations may be judged as login bounces`)
const PORT = intArg('port', 4010, 1024, 65535)
const SKIP_BUILD = args['skip-build'] === 'true'
const { scenarios: CHOSEN, unknown: unknownScenarios } = selectScenarios(args.scenarios ?? 'iphone-manila,android-manila')
if (unknownScenarios.length || !CHOSEN.length) {
  fail2(`${unknownScenarios.length ? `unknown scenario(s): ${unknownScenarios.join(', ')}` : '--scenarios selected nothing'}\nvalid: ${SCENARIOS.map((s) => s.name).join(', ')}`)
}
if (SKIP_BUILD && !existsSync('.next/BUILD_ID')) fail2('no production build — run without --skip-build')
if (SKIP_BUILD) console.error('warning: --skip-build reuses an existing build; its inlined NEXT_PUBLIC_SENTRY_DSN is unknown (it may report to the real Sentry project). The server env still carries the fake DSN, which only affects server-side config.')

const BASE = `http://localhost:${PORT}`
const host = 'localhost'

// ── env + clients (constructing a client does no I/O) ────────────────────────
const env = readEnvLocal()
const URL_ = env.NEXT_PUBLIC_SUPABASE_URL
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY
if (!URL_ || !ANON || !SERVICE) fail2('Missing Supabase env in .env.local')
const projectRef = new URL(URL_).hostname.split('.')[0]
const admin = createClient(URL_, SERVICE, { auth: { persistSession: false } })
const anon = createClient(URL_, ANON, { auth: { persistSession: false } })

// ── run state ────────────────────────────────────────────────────────────────
const minted = [] // { label, accessToken } — revoked once, in the top-level finally
const mints = createMintTracker() // in-flight mints + the "no new mint during shutdown" flag
const actionNames = new Map() // server-action id -> export name, filled from chunks
const pool = createBrowserPool({ headed: args.headed === 'true' })
const { browserFor } = pool
// Launch every engine BEFORE the build and the mint: a missing WebKit must not be discovered after a production write.
try { await pool.prelaunch(enginesNeeded({ scenarios: CHOSEN })) }
catch (e) { await pool.closeAll(); fail2(e.message) }
const FAKE_SENTRY_DSN = 'https://public@o0.ingest.sentry.io/0' // sentry.{server,edge}.config.ts + the client read only NEXT_PUBLIC_SENTRY_DSN
const report = {
  base: BASE, target: null, startedAt: new Date().toISOString(), build: SKIP_BUILD ? 'skipped (--skip-build)' : null,
  signIn: null, sessions: { minted: 0, revoked: 0, failed: [] }, actionMap: { mapped: 0 },
  iterations: [], blocked: [], hydrationLines: 0,
}
let exitCode = 0

// ── the server: its own process group, so `npx next start` and its node child die together ─
let server = null // { child, exited, exitP, tail }
function startServer() {
  const child = spawn('npx', ['next', 'start', '-p', String(PORT)], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NEXT_PUBLIC_SENTRY_DSN: FAKE_SENTRY_DSN } })
  const s = { child, exited: false, tail: '' }
  const keep = (b) => { s.tail = (s.tail + b.toString()).slice(-4000) }
  child.stdout.on('data', keep); child.stderr.on('data', keep)
  s.exitP = new Promise((resolve) => child.once('exit', (code, sig) => { s.exited = true; resolve({ code, sig }) }))
  child.once('error', (e) => { s.tail += `\nspawn error: ${e.message}`; s.exited = true })
  server = s
  return s
}
const killGroup = (s, sig) => { try { process.kill(-s.child.pid, sig) } catch { /* already gone */ } }
/** True while any process of the group is alive (signal 0 -> ESRCH once the whole group is gone). */
const groupAlive = (s) => { try { process.kill(-s.child.pid, 0); return true } catch (e) { return e.code !== 'ESRCH' } }
async function stopServer() {
  const s = server
  if (!s) return
  killGroup(s, 'SIGTERM')
  await Promise.race([s.exitP, sleep(10_000)])
  killGroup(s, 'SIGKILL') // sweep any straggler in the group (ESRCH is ignored)
  // SIGKILL is asynchronous: wait (2 s cap) until the group is really gone, so the next iteration's
  // port check and bind cannot race a dying server.
  for (const deadline = Date.now() + 2_000; Date.now() < deadline && s.child.pid && groupAlive(s);) await sleep(50)
  server = null
}
// Last resort for a hard exit path: a detached server survives its parent, so kill it synchronously.
process.on('exit', () => { if (server) killGroup(server, 'SIGKILL') })

const portResponds = () => fetch(`${BASE}/api/time`, { signal: AbortSignal.timeout(2_000) }).then(() => true, () => false)
async function waitReady(s) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (s.exited) throw new Error(`next start exited before it was ready:\n${s.tail.trim()}`)
    try {
      const res = await fetch(`${BASE}/api/time`, { signal: AbortSignal.timeout(2_000) })
      if (res.ok) return
    } catch { /* not listening yet */ }
    await sleep(500)
  }
  throw new Error(`next start not ready after 60 s:\n${s.tail.trim()}`)
}

// ── revocation + signals (same idiom as smoke-hydration-skew.mjs) ────────────
const revoker = makeRevoker({
  mints, minted, signOut: (token) => admin.auth.admin.signOut(token, 'local'),
  onResult: (r) => {
    report.sessions = r
    if (r.failed.length) { exitCode = 1; console.error(`session revocation FAILED for: ${r.failed.join(', ')}`) }
  },
})
const revokeOnce = revoker.revoke
installBailOut({
  revokeOnce, unrevoked: revoker.unrevoked,
  beforeRevoke: () => { if (server) killGroup(server, 'SIGKILL') },
  writeReport: (why) => { report.interrupted = why; writeReportSync(args.json, report) },
})

// Stale-port check BEFORE any Supabase read: a stale server would make the "cold" start a lie.
if (await portResponds()) fail2(`port ${PORT} is already serving /api/time — a stale server would make the "cold" start a lie; stop it or pass --port`)

// ── the run ──────────────────────────────────────────────────────────────────
try {
  // Target + role: reads only, resolved before the build and before any session is minted.
  let resolved
  try { resolved = await resolveTarget(admin, target) } catch (e) { fail2(e.message) }
  const { emp, role, targetEmail } = resolved
  report.target = { kind: target.kind, label: `${emp.full_name} (${target.kind === 'guard' ? `guard ${target.code}` : `employee ${emp.id}`})`, role, employeeId: emp.id }

  // The first two NON-writer specs (coldStartPages drops renderWrites BEFORE slicing): /dashboard then the role
  // home for sa and supervisor; for a guard /dashboard is a render writer (it can land on the training gate,
  // which provisions on GET), so it is skipped and the guard home + Sound-off History are visited. A
  // supervisor's `?det=` pages are never visited here, so no detachment lookup is needed.
  const PAGE_SPECS = coldStartPages(role)
  const vars = { selfEmployeeId: emp.id }
  for (const s of PAGE_SPECS) expandPath(s.path, vars)

  // Build once (before minting, so no session is live during the long build). The fake DSN keeps the
  // build from reporting to the real Sentry project.
  if (!SKIP_BUILD) {
    console.log('building (next build --turbopack, via the heavy-check queue) …')
    const b = spawnSync(process.execPath, [fileURLToPath(new URL('./run-heavy.mjs', import.meta.url)), '--kind', 'build', 'next', 'build', '--turbopack'], {
      stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192', NEXT_PUBLIC_SENTRY_DSN: FAKE_SENTRY_DSN },
    })
    report.build = b.status === 0 ? 'ok' : `FAILED (status ${b.status})`
    if (b.status === 75) fail2('heavy-check queue busy - the build did not run (see above); nothing was minted or visited')
    if (b.status !== 0) fail2('next build failed — nothing was minted or visited')
  }

  // ONE mint per run, reused by every iteration.
  let cookies = null
  try {
    cookies = await sessionCookiesFor(admin, anon, { email: targetEmail, label: 'target login', projectRef, host, minted, mints })
    report.signIn = 'ok'
  } catch (e) {
    report.signIn = `FAILED: ${e.message.split('\n')[0]}`
    exitCode = 1
  }

  for (let i = 1; report.signIn === 'ok' && i <= ITERATIONS; i++) {
    const it = { n: i, ready: false, scenarios: [] }
    report.iterations.push(it)
    try {
      if (await portResponds()) throw new Error(`port ${PORT} is already serving before iteration ${i} started — the previous server did not stop`)
      const s = startServer()
      await waitReady(s)
      it.ready = true
      for (const sc of CHOSEN) {
        // A FRESH context per scenario: no cache, no cookies except the target's.
        const ctx = await newSmokeContext(browserFor, sc, cookies, { actionNames, onBlocked: (b) => report.blocked.push(b) })
        try {
          const page = await ctx.newPage()
          if (sc.skewMs) await page.clock.setSystemTime(new Date(Date.now() + sc.skewMs))
          const result = { name: sc.name, pages: [] }
          it.scenarios.push(result)
          for (const spec of PAGE_SPECS) {
            const r = await visitPage(page, spec, `${BASE}${expandPath(spec.path, vars)}`, 90_000, { hydrationMax: Infinity })
            result.pages.push({ path: spec.path, ...r })
            report.hydrationLines += r.hydrationErrors.length
            if (!r.pass) exitCode = 1
          }
        } finally { await ctx.close().catch(() => {}) }
      }
    } catch (e) {
      it.error = e.message
      exitCode = 1
      console.error(`iteration ${i} failed: ${e.message}`)
    } finally {
      await stopServer()
    }
  }

  // The allow-list is only as good as the action map: no mapped id means the blocker was blind.
  if (report.signIn === 'ok') {
    report.actionMap = { mapped: actionNames.size }
    // Same rule as the skew smoke: pages actually ran (not merely a server that became ready).
    const ranAnyPage = report.iterations.some((it) => it.scenarios.some((sc) => sc.pages.length > 0))
    const problem = actionMapProblem({ mapped: actionNames.size, ranAnyPage })
    if (problem) {
      report.actionMap.error = problem
      exitCode = 1
    }
  }
} catch (e) {
  report.fatal = e.message.split('\n')[0]
  console.error(`smoke aborted: ${e.stack ?? e.message}`)
  exitCode = 1
} finally {
  await stopServer()
  await revokeOnce()
  await pool.closeAll()
}

// ── report ───────────────────────────────────────────────────────────────────
console.log(`Cold-start smoke — ${report.target?.label ?? 'no target'} [${report.target?.role ?? '?'}] on ${BASE}, ${ITERATIONS} iteration(s)`)
console.log(`  build: ${report.build}   sign-in: ${report.signIn}`)
console.log(`  sessions: minted ${report.sessions.minted}, revoked ${report.sessions.revoked}${report.sessions.failed.length ? `, FAILED ${report.sessions.failed.join(', ')}` : ''}`)
console.log(`  action map: ${report.actionMap.mapped} mapped${report.actionMap.error ? ` — ${report.actionMap.error}` : ''}`)
for (const it of report.iterations) {
  console.log(`\n  iteration ${it.n}${it.error ? `  ✗ ${it.error.split('\n')[0]}` : ''}`)
  for (const sc of it.scenarios) {
    console.log(`    ${sc.name}`)
    for (const pg of sc.pages) {
      const p = pg.finalPath && pg.finalPath !== pg.path.split('?')[0] ? `${pg.path} → ${pg.finalPath}` : pg.path
      console.log(`      ${pg.pass ? '✓' : `✗ ${pg.reasons.length} reason(s)`}  ${p}  [${pg.status}]`)
      for (const r of pg.reasons) console.log(`          ${r}`)
    }
  }
}
console.log(`\n  hydration lines: ${report.hydrationLines}   blocked requests: ${report.blocked.length}`)
console.log(exitCode === 0 ? '  RESULT: clean — no #418 / $RS on any cold start' : '  RESULT: FAILED (see above)')
if (args.json && !writeReportSync(args.json, report)) exitCode = 1
process.exit(exitCode)
