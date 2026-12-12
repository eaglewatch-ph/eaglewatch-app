#!/usr/bin/env node
// scripts/smoke-hydration-skew.mjs — runtime complement to `lint:clock-render`
//
// Opens the portal pages AS A REAL guard / Security Assistant / supervisor in a
// headless browser whose clock, time zone and locale disagree with the server's
// (UTC on Vercel), and fails on any hydration error. React #418 (Sentry
// EWIAPP-28 / EWIAPP-2B) only shows up when the device differs from the server,
// so a normal smoke on a Manila laptop with a correct clock never sees it.
//
// TARGETS (--target guard:<guard_code> | employee:<employees.id>; --guard-code
// <code> is kept as an alias, as is env SMOKE_GUARD_CODE; there is NO default: a run
// with none of the three exits 2). The employee's employee_type
// picks the page list (guard | sa | supervisor); anything else is refused. The
// run signs in as that employee's PRIMARY login. A supervisor's detachment for
// `?det=` pages comes from detachment_supervisors, or --det.
//
// SCENARIOS (scripts/lib/smoke-hydration.mjs SCENARIOS; --scenarios a,b filters):
// desktop Chromium (Manila true clock, 3 days fast in a US zone, 2d7h slow) plus
// iPhone 13 on WebKit and Pixel 7 on Chromium with en-PH + Asia/Manila. The
// phones are there because every field hydration mismatch is a phone: 30/37 iOS
// (Mobile Safari + Facebook in-app), 7/37 Android Chrome (EWIAPP-2B, 2026-10-01
// to 10-05). Those 37 events carry clock_skew < 1 minute — they are NOT clock
// skew — so a green run of the SKEW scenarios does not clear EWIAPP-2B / 28;
// the phone scenarios with true clocks (iphone-manila, android-manila) are the
// ones aimed at that.
//
// NOT READ-ONLY ON PROD. Every run mints a session for the target (and, in
// impersonate mode, for the bootstrap admin) and revokes it once at the end, so
// auth last_sign_in_at moves. Pages that write during server render are
// excluded unless --allow-render-writes (and the owner's OK).
//
// ALLOW-LIST. While the pages are open, every non-GET request and every server
// action (a `Next-Action` header) is aborted, EXCEPT the few read-only actions in
// READ_ONLY_ACTIONS. The header carries only an opaque id, so each
// `_next/static/chunks` response is intercepted BEFORE it runs and its
// createServerReference(id, …, exportName) pairs are mapped to names; an id that
// was never mapped is blocked. If no id maps at all the run fails (the chunk
// format changed and the allow-list is blind). Blocked requests are listed.
// Every context blocks service workers (the app registers /sw.js in production and
// Playwright's route() cannot see what a worker handles); a page that is ever
// controlled by one (navigator.serviceWorker.controller) fails.
//
// PASS CRITERIA (judgePage, per page): HTTP 200/304, final path = the requested
// path (or a declared allowedFinal), the page's own marker visible, no hydration
// error (console error/warning or pageerror), no [CardErrorBoundary] log, no
// navigation error. A login bounce, role denial or gate redirect is a failure
// with a named reason, never a quiet pass. Exit 1 on any failed page, a failed
// sign-in/stop, an unmapped action map, or a session that could not be revoked;
// exit 2 on bad usage (before any session is minted) — including ANY refused
// --only path (printed first) or an --only that selects no page. A crash or
// SIGINT/SIGTERM/SIGHUP also revokes every minted session before exiting.
//
// --self-test runs ONLY desktop-manila and five negative controls (404, login
// bounce, wrong role, missing marker, navigation timeout). Each must FAIL
// judgePage for its stated reason; exit 1 if any control passes.
//
// SHUTDOWN. Signal / crash handlers use process.on with the memoised revoker, so a second
// Ctrl-C or exception during revocation is ignored instead of killing it mid-signOut. A signal
// that lands while a mint is in flight (between generateLink and verifyOtp) waits for that mint
// to register its session before revoking, and no new mint starts once shutdown has begun. Every
// browser engine the run needs is launched BEFORE the first mint (exit 2 if one cannot start).
// The --json report is also written (best effort) from the signal / crash path.
//
// FLAGS. --self-test, --headed, --allow-render-writes are bare flags (a value, even "false", exits 2);
// every other option needs a value; --json's directory must exist; a stray positional token (neither an
// --option nor its value, e.g. `employee:<id>` without --target) is an error. All checked before any env read.
// --admin-email must be an EXISTING user (profiles + auth): generateLink(magiclink) would otherwise create one.
//
// KNOWN STATE: --mode impersonate: blocked until PR 8 (impersonation on a real
// session) merges; the app's SUPABASE_JWT_SECRET cannot sign a token Supabase
// accepts. The swap on App Settings (ONLY the startImpersonation action, once) and the
// single allowed Stop action (the banner is a server component, so its id is never mapped to a
// name: exactly one action, armed only once the exact "Stop & return to Super Admin" button is visible) are kept structurally, but a prod run uses --mode direct.
// Stop runs whenever the swap action was sent, even if the "Viewing as" banner never appeared.
//
// Needs: a dev (or prod-mode) server on --base, pointed at the same Supabase
// project; SUPABASE_SERVICE_ROLE_KEY in .env.local; an employee with a login.
//
// Usage (from the repo root; imports this repo's node_modules):
//   node scripts/smoke-hydration-skew.mjs (--target guard:<code>|employee:<id> | --guard-code <code> | env SMOKE_GUARD_CODE)
//     [--mode direct|impersonate] [--admin-email <e>] [--base URL] [--only /p,/q]
//     [--scenarios <name,…>] [--allow-render-writes] [--det <detachment id>]
//     [--self-test] [--headed] [--json out.json]
//   --only takes exact page paths from the role's list; one unknown / render-writing path, or
//   an empty selection, exits 2 before any session is minted.

import { createClient } from '@supabase/supabase-js'
import {
  parseTarget, selectPages, expandPath, selectScenarios, selfTestControls, resolveTarget, resolveExistingUser,
  makeRevoker, actionMapProblem, createMintTracker, enginesNeeded, validateFlags, createGate, STOP_BUTTON_NAME, SCENARIOS,
} from './lib/smoke-hydration.mjs'
import {
  sessionCookiesFor, newSmokeContext, visitPage, parseArgs, readEnvLocal, createBrowserPool, installBailOut, writeReportSync, isDir,
} from './lib/smoke-browser.mjs'

const USAGE = 'Usage: node scripts/smoke-hydration-skew.mjs (--target guard:<code>|employee:<id> | --guard-code <code> | env SMOKE_GUARD_CODE) [--mode direct|impersonate] [--admin-email <e>] [--base URL] [--only /p,/q] [--scenarios <name,…>] [--allow-render-writes] [--det <id>] [--self-test] [--headed] [--json file]'
const fail2 = (msg) => { console.error(msg); process.exit(2) }

// ── args ─────────────────────────────────────────────────────────────────────
const args = parseArgs(process.argv.slice(2))
const KNOWN_ARGS = new Set(['target', 'guard-code', 'mode', 'admin-email', 'base', 'only', 'scenarios', 'allow-render-writes', 'det', 'self-test', 'headed', 'json'])
const strayArgs = Object.keys(args).filter((k) => !KNOWN_ARGS.has(k))
if (strayArgs.length) fail2(`unknown option(s): ${strayArgs.map((k) => `--${k}`).join(', ')}\n${USAGE}`)
const flagErrs = validateFlags(args, {
  booleans: ['allow-render-writes', 'self-test', 'headed'],
  valued: ['target', 'guard-code', 'mode', 'admin-email', 'base', 'only', 'scenarios', 'det', 'json'],
  argv: process.argv.slice(2), // a stray positional (e.g. `employee:<uuid>` without --target) exits 2, never runs an unnamed target
}, { dirExists: isDir })
if (flagErrs.length) fail2(`${flagErrs.join('\n')}\n${USAGE}`)

const BASE = args.base ?? 'http://localhost:4010'
const MODE = args.mode ?? 'direct'
const SELF_TEST = args['self-test'] === 'true'
if (!['direct', 'impersonate'].includes(MODE)) fail2(`bad --mode ${MODE}\n${USAGE}`)
if (MODE === 'impersonate' && !args['admin-email']) fail2(`--mode impersonate needs --admin-email\n${USAGE}`)
if (SELF_TEST && (MODE !== 'direct' || args.only || args.scenarios)) fail2('--self-test runs desktop-manila only, in direct mode: drop --mode impersonate / --only / --scenarios')

let target
try { target = parseTarget(args, { SMOKE_GUARD_CODE: process.env.SMOKE_GUARD_CODE }) } catch (e) { fail2(e.message) }
const { scenarios: CHOSEN, unknown: unknownScenarios } = selectScenarios(args.scenarios)
if (unknownScenarios.length || !CHOSEN.length) {
  fail2(`${unknownScenarios.length ? `unknown scenario(s): ${unknownScenarios.join(', ')}` : '--scenarios selected nothing'}\nvalid: ${SCENARIOS.map((s) => s.name).join(', ')}`)
}

// ── env ──────────────────────────────────────────────────────────────────────
const env = readEnvLocal()
const URL_ = env.NEXT_PUBLIC_SUPABASE_URL
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY
if (!URL_ || !ANON || !SERVICE) fail2('Missing Supabase env in .env.local')
const projectRef = new URL(URL_).hostname.split('.')[0]
const host = new URL(BASE).hostname
const admin = createClient(URL_, SERVICE, { auth: { persistSession: false } })
const anon = createClient(URL_, ANON, { auth: { persistSession: false } })

// ── target + page list: ALL reads, resolved before any session is minted ─────
let resolved
try { resolved = await resolveTarget(admin, target, { withDet: true, det: args.det }) } catch (e) { fail2(e.message) }
const { emp, role, targetEmail, det } = resolved
// impersonate: the bootstrap admin must already exist — generateLink(magiclink) would CREATE an unknown user (a prod write).
let adminEmail = null
if (MODE === 'impersonate') {
  try { adminEmail = (await resolveExistingUser(admin, args['admin-email'])).email } catch (e) { fail2(e.message) }
}

let PAGE_SPECS = []
let refused = []
if (!SELF_TEST) {
  ;({ pages: PAGE_SPECS, refused } = selectPages({ role, only: args.only, allowRenderWrites: args['allow-render-writes'] === 'true' }))
  for (const r of refused) console.error(`refused ${r.path}: ${r.reason}`)
  // Strict: ANY refusal, or nothing selected, is a usage error — before any session is minted.
  if (refused.length) fail2(`${refused.length} --only path(s) refused (see above); nothing was run`)
  if (!PAGE_SPECS.length) fail2('--only selected no pages; nothing was run')
}
const vars = { det, selfEmployeeId: emp.id }
try { for (const s of PAGE_SPECS) expandPath(s.path, vars) } catch (e) { fail2(e.message) }

// ── run state ────────────────────────────────────────────────────────────────
const minted = [] // { label, accessToken } — revoked once, in the top-level finally
const mints = createMintTracker() // in-flight mints + the "no new mint during shutdown" flag
const actionNames = new Map() // server-action id -> export name, filled from chunks
const pool = createBrowserPool({ headed: args.headed === 'true' })
const { browserFor } = pool
// Launch every engine BEFORE the first mint: a missing WebKit must not be discovered after a production write.
try { await pool.prelaunch(enginesNeeded({ scenarios: CHOSEN, selfTest: SELF_TEST, impersonate: MODE === 'impersonate' })) }
catch (e) { await pool.closeAll(); fail2(e.message) }

const report = {
  base: BASE, mode: MODE,
  target: { kind: target.kind, label: `${emp.full_name} (${target.kind === 'guard' ? `guard ${target.code}` : `employee ${emp.id}`})`, role, employeeId: emp.id },
  startedAt: new Date().toISOString(), signIn: null, stop: null,
  sessions: { minted: 0, revoked: 0, failed: [] }, refused, actionMap: { mapped: 0 },
  scenarios: [], blocked: [],
}
let exitCode = 0

// impersonate mode only. 'swap': exactly ONE call of the swap action (startImpersonation) from App
// Settings. 'smoke': all writes blocked. 'stop': exactly one call of stopImpersonation. Every other
// request goes through isBlockedRequest, whatever page it comes from.
const gateCtl = createGate(actionNames)
if (MODE !== 'impersonate') gateCtl.setPhase('smoke')
const newCtx = (sc, cookies) => newSmokeContext(browserFor, sc, cookies, {
  actionNames, onBlocked: (b) => report.blocked.push(b), gate: MODE === 'impersonate' ? gateCtl.gate : undefined,
})

async function runScenarios(cookies) {
  for (const sc of CHOSEN) {
    const ctx = await newCtx(sc, cookies)
    const page = await ctx.newPage()
    if (sc.skewMs) await page.clock.setSystemTime(new Date(Date.now() + sc.skewMs))
    const result = { name: sc.name, browser: sc.browser, device: sc.device, tz: sc.tz, locale: sc.locale, skewMs: sc.skewMs, pages: [] }
    report.scenarios.push(result)
    try {
      for (const spec of PAGE_SPECS) {
        const r = await visitPage(page, spec, `${BASE}${expandPath(spec.path, vars)}`)
        result.pages.push({ path: spec.path, ...r })
        if (!r.pass) exitCode = 1
      }
    } finally { await ctx.close().catch(() => {}) }
  }
}

async function runSelfTest(cookies) {
  const sc = SCENARIOS.find((s) => s.name === 'desktop-manila')
  report.selfTest = []
  for (const c of selfTestControls(role)) {
    const ctx = await newCtx(sc, c.noCookies ? null : cookies)
    const page = await ctx.newPage()
    const url = `${BASE}${c.spec.path}`
    if (c.hang) await page.route(url, () => {}) // never answers this URL
    const r = await visitPage(page, c.spec, url, c.gotoTimeoutMs)
    await ctx.close().catch(() => {})
    report.selfTest.push({ control: c.control, failedAsExpected: !r.pass && r.reasons.some((x) => x.includes(c.expectReason)), reasons: r.reasons })
  }
  if (report.selfTest.some((c) => !c.failedAsExpected)) exitCode = 1
}

// Revocation happens exactly once, from whichever comes first: the finally below, or a
// signal / crash handler (a minted session must never outlive the process).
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
  writeReport: (why) => { report.interrupted = why; writeReportSync(args.json, report) },
})

// ── the run: everything from the first mint to the report is inside try/finally ─
let swapPage = null
try {
  let cookies = null
  try {
    if (MODE === 'direct') {
      cookies = await sessionCookiesFor(admin, anon, { email: targetEmail, label: 'target login', projectRef, host, minted, mints })
    } else {
      const adminCookies = await sessionCookiesFor(admin, anon, { email: adminEmail, label: 'bootstrap admin', projectRef, host, minted, mints })
      const swapCtx = await newCtx(SCENARIOS.find((s) => s.name === 'desktop-manila'), adminCookies)
      swapPage = await swapCtx.newPage()
      // networkidle ≈ hydrated: a click on a not-yet-hydrated button is a no-op.
      await swapPage.goto(`${BASE}/dashboard/admin/settings?tab=super-admin`, { waitUntil: 'networkidle', timeout: 120_000 })
      await swapPage.getByPlaceholder('Type a name, email, or role…').fill(targetEmail)
      await swapPage.getByRole('button', { name: /View as user/i }).filter({ hasText: targetEmail }).first().click({ timeout: 30_000 })
      try {
        await swapPage.getByText(/Viewing as/i).first().waitFor({ timeout: 45_000 })
      } catch {
        const shown = (await swapPage.locator('.text-red-600').allInnerTexts()).join(' ').trim()
        throw new Error(shown || 'no "Viewing as" banner after the click')
      }
      cookies = await swapCtx.cookies()
    }
    report.signIn = 'ok'
  } catch (e) {
    report.signIn = `FAILED: ${e.message.split('\n')[0]}`
    exitCode = 1
  }
  gateCtl.setPhase('smoke')

  if (report.signIn === 'ok') {
    if (SELF_TEST) await runSelfTest(cookies)
    else await runScenarios(cookies)
    // The allow-list is only as good as the action map: no mapped id means it was blind.
    report.actionMap = { mapped: actionNames.size }
    const ranAnyPage = report.scenarios.some((sc) => sc.pages.length > 0) || (report.selfTest?.length ?? 0) > 0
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
  // Impersonate mode: always try to end the swap first, so the audit row closes. Runs whenever the swap
  // action was actually sent — even if the "Viewing as" banner never showed (signIn FAILED) — because the
  // server may have started the impersonation anyway.
  if (MODE === 'impersonate' && swapPage && (report.signIn === 'ok' || gateCtl.swapFired)) {
    try {
      await swapPage.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle', timeout: 120_000 })
      // Exact accessible name (components/ImpersonationBanner.tsx), and the gate is armed only once the button is
      // there to click — nothing else gets the one allowed action while we wait for the page.
      const stopBtn = swapPage.getByRole('button', { name: STOP_BUTTON_NAME, exact: true })
      await stopBtn.waitFor({ state: 'visible', timeout: 30_000 })
      gateCtl.armStop()
      await stopBtn.click()
      await swapPage.waitForURL(/\/dashboard\/admin\/settings/, { timeout: 45_000 })
      report.stop = 'ok'
    } catch (e) {
      report.stop = `FAILED: ${e.message.split('\n')[0]} — end it from App Settings › Preview`
      exitCode = 1
    }
  }
  await revokeOnce()
  await pool.closeAll()
}

// ── report ───────────────────────────────────────────────────────────────────
console.log(`Hydration skew smoke — ${MODE} as ${report.target.label} [${role}] on ${BASE}`)
console.log(`  sign-in: ${report.signIn}${MODE === 'impersonate' ? `   stop: ${report.stop}` : ''}`)
console.log(`  sessions: minted ${report.sessions.minted}, revoked ${report.sessions.revoked}${report.sessions.failed.length ? `, FAILED ${report.sessions.failed.join(', ')}` : ''}`)
console.log(`  action map: ${report.actionMap.mapped} mapped${report.actionMap.error ? ` — ${report.actionMap.error}` : ''}`)
for (const sc of report.scenarios) {
  console.log(`\n  ${sc.name}  (${sc.browser}${sc.device ? ` / ${sc.device}` : ''}, ${sc.tz}, ${sc.locale}, skew ${sc.skewMs}ms)`)
  for (const pg of sc.pages) {
    const path = pg.finalPath && pg.finalPath !== pg.path.split('?')[0] ? `${pg.path} → ${pg.finalPath}` : pg.path
    console.log(`    ${pg.pass ? '✓' : `✗ ${pg.reasons.length} reason(s)`}  ${path}  [${pg.status}]`)
    for (const r of pg.reasons) console.log(`        ${r}`)
  }
}
if (report.selfTest) {
  console.log('')
  for (const c of report.selfTest) console.log(`  ${c.failedAsExpected ? '✓' : '✗'} control "${c.control}"${c.failedAsExpected ? '' : ' did NOT fail as expected'}: ${c.reasons.join(' | ') || 'passed judgePage'}`)
  const ok = report.selfTest.filter((c) => c.failedAsExpected).length
  const bad = report.selfTest.filter((c) => !c.failedAsExpected).map((c) => c.control)
  console.log(ok === report.selfTest.length && ok > 0
    ? `self-test: ${ok}/${report.selfTest.length} controls failed as expected`
    : `self-test FAILED: ${bad.length ? `control(s) that did not fail as expected: ${bad.join(', ')}` : 'no controls ran'}`)
}
const uniq = [...new Set(report.blocked.map((b) => b.action ? `${b.reason} [${b.action}]` : b.reason))]
console.log(`\n  blocked requests: ${report.blocked.length}${uniq.length ? ` (${uniq.slice(0, 8).join('; ')})` : ''}`)
if (args.json && !writeReportSync(args.json, report)) exitCode = 1
process.exit(exitCode)
