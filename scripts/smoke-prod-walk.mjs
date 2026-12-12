#!/usr/bin/env node
// scripts/smoke-prod-walk.mjs — walk the admin pages / detail panels that render <time> elements on a REAL
// deployment, as a phone, and fail on a hydration error or a malformed <time>.
//
// Promoted from two throwaway walks (PR D #1375 + PR E #1388). Two target sets (scripts/lib/prod-walk.mjs):
//   pages  27 pages (+ the first table row opened where there is one)
//   deep   21 detail panels / tabs / table views reached by clicks; each names the selector of the converted
//          <time> site, so "selector never appeared" is reported as unreached instead of a silent pass.
// Scenarios: iPhone 13 on WebKit and Pixel 7 on Chromium, both Asia/Manila + en-PH. Safari is where a single-call
// "date at time" string differs from the server's, so WebKit is the engine that matters.
//
// CHECKS per <time datetime> (scanTimes): unparseable datetime, empty text, "Invalid Date"/NaN, and the " at "
// join — allowed ONLY as the intended joiner of the `long` / `weekdayLong` presets (see scanTimes). Plus, per
// page: hydration errors (console error/warning + pageerror), a non-2xx/304 status, a navigation error, a bounce
// to the sign-in page.
//
// NOT READ-ONLY ON PROD. A run mints ONE session for --email (generateLink + verifyOtp) and revokes it at the
// end, so auth last_sign_in_at moves. It needs the OWNER'S OK PER RUN. Everything else is read-only:
//  - writes and every server action that is not on the read-only allow-list are aborted (newSmokeContext);
//  - navigations to render-writer pages (/dashboard/documents, /dashboard/training) are aborted and reported;
//  - the DAR day page is visited only for a detachment with an active post that RUNS on that weekday (it writes an
//    empty-pool notification server-side otherwise);
//  - record ids are resolved with the service-role client using SELECTs only, before the mint;
//  - table-view localStorage preseeds are set on the deep contexts (a phone defaults those lists to cards).
// --email must be an EXISTING user (profiles + auth): generateLink(magiclink) would otherwise create one.
// A target with no matching prod data is NOT run; it is listed as unreached ("no prod data: …") and does not fail.
//
// SHUTDOWN: browsers are launched BEFORE the mint; every minted session is revoked in the top-level finally and
// on SIGINT / SIGTERM / SIGHUP / a crash (installBailOut); walk.json is written from those paths too.
//
// Needs: SUPABASE_SERVICE_ROLE_KEY, NEXT_PUBLIC_SUPABASE_URL and an anon key in .env.local (cwd) for the Supabase
// project that backs --base.
//
// Usage (repo root):
//   node scripts/smoke-prod-walk.mjs --base https://<host> --email <existing user>
//     [--set pages|deep|all] [--only "<site>,<site>"] [--scenarios iphone13-webkit,pixel7-chromium]
//     [--out <dir>] [--headed]
//   --base and --email are required (no defaults). --only takes exact site names (the path of a pages target, the
//   label of a deep one — see WALK_TARGETS in scripts/lib/prod-walk.mjs). --out defaults to
//   .verify-local/prod-walk-<UTC stamp>; it receives one screenshot per visit and walk.json.
//
// Exit codes: 0 clean (unreached targets are reported, not failed) · 1 a hydration error, bad <time>, navigation
// error, non-2xx/304 status, failed sign-in or an unrevoked session · 2 bad usage / unknown user, before any mint.

import { createClient } from '@supabase/supabase-js'
import fs from 'node:fs'
import { resolveExistingUser, makeRevoker, createMintTracker, enginesNeeded, HYDRATION_RE } from './lib/smoke-hydration.mjs'
import { parseArgs, readEnvLocal, sessionCookiesFor, newSmokeContext, createBrowserPool, installBailOut, writeReportSync } from './lib/smoke-browser.mjs'
import {
  WALK_USAGE, parseWalkArgs, selectTargets, idsNeeded, runActs, scanTimes, judgeVisit, exitCodeFor, tallyBlocked, summaryLine,
  RENDER_WRITER_RE, DEEP_LOCAL_STORAGE, makeResolvers, runWalkSessions, WALK_DEADLINE_MS,
} from './lib/prod-walk.mjs'

const fail2 = (msg) => { console.error(msg); process.exit(2) }

// ── flags: everything below this block is only reached with valid usage ─────
const argv = process.argv.slice(2)
const { errors, opts } = parseWalkArgs(parseArgs(argv), argv)
if (!opts) fail2(`${errors.join('\n')}\n${WALK_USAGE}`)
const { base: BASE, email: EMAIL, set: SET, only: ONLY, scenarios: CHOSEN, headed: HEADED } = opts
const OUT = opts.out ?? `.verify-local/prod-walk-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`

// ── env + clients (selects and the one mint only) ───────────────────────────
let env
try { env = readEnvLocal() } catch (e) { fail2(`cannot read .env.local: ${e.message}`) }
const URL_ = env.NEXT_PUBLIC_SUPABASE_URL
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY
if (!URL_ || !ANON || !SERVICE) fail2('Missing Supabase env (NEXT_PUBLIC_SUPABASE_URL, anon key, SUPABASE_SERVICE_ROLE_KEY) in .env.local')
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }
let admin, anon
try { admin = createClient(URL_, SERVICE, noSession); anon = createClient(URL_, ANON, noSession) } catch (e) { fail2(`bad Supabase env: ${e.message}`) }
try { await resolveExistingUser(admin, EMAIL) } catch (e) { fail2(e.message.replace('--admin-email', '--email')) }

// ── read-only id resolution (SELECTs only: makeResolvers in scripts/lib/prod-walk.mjs; a failed read exits 2) ──
const phtDay = (iso) => new Date(new Date(iso).getTime() + 8 * 3600e3).toISOString().slice(0, 10)
const today = phtDay(new Date().toISOString())
const plus7 = new Date(Date.parse(`${today}T12:00:00Z`) + 7 * 864e5).toISOString().slice(0, 10)
const RESOLVERS = makeResolvers(admin, { today })

// Resolve only what the chosen targets need, then split into run / unreached. Both happen BEFORE the mint.
let candidates
try { candidates = selectTargets({ set: SET, only: ONLY, ids: Object.fromEntries(Object.keys(RESOLVERS).map((k) => [k, 'x'])) }).run } catch (e) { fail2(e.message) }
const ids = {}
try { for (const k of idsNeeded(candidates)) ids[k] = await RESOLVERS[k]() } catch (e) { fail2(`id resolution failed (nothing was minted): ${e.message}`) }
let plan
try { plan = selectTargets({ set: SET, only: ONLY, ids }) } catch (e) { fail2(e.message) }
if (!plan.run.length) fail2('no target can run (see unreached reasons); nothing was minted:\n' + plan.unreached.map((u) => `  ${u.site}: ${u.reason}`).join('\n'))
try { fs.mkdirSync(OUT, { recursive: true }) } catch (e) { fail2(`cannot create --out ${OUT}: ${e.message}`) }

// ── run state ───────────────────────────────────────────────────────────────
const minted = []
const mints = createMintTracker()
const actionNames = new Map()
const pool = createBrowserPool({ headed: HEADED })
try { await pool.prelaunch(enginesNeeded({ scenarios: CHOSEN })) } catch (e) { await pool.closeAll(); fail2(e.message) }

const report = {
  base: BASE, email: EMAIL, set: SET, only: ONLY, startedAt: new Date().toISOString(), signIn: null, fatal: null,
  ids: Object.fromEntries(Object.keys(ids).map((k) => [k, ids[k] ? 'yes' : 'none'])),
  sessions: { minted: 0, revoked: 0, failed: [] }, results: [], unreached: plan.unreached, blocked: [],
}
const safeName = (s) => s.replace(/\W+/g, '_').slice(0, 80)
const reportFile = `${OUT}/walk.json`

const revoker = makeRevoker({
  mints, minted, signOut: (token) => admin.auth.admin.signOut(token, 'local'),
  onResult: (r) => { report.sessions = r; if (r.failed.length) console.error(`session revocation FAILED for: ${r.failed.join(', ')}`) },
})
installBailOut({
  revokeOnce: revoker.revoke, unrevoked: revoker.unrevoked,
  writeReport: (why) => { report.interrupted = why; writeReportSync(reportFile, report) },
})

async function visit(ctx, sc, t) {
  const page = await ctx.newPage()
  const hydration = [], errors = []
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return
    const text = m.text()
    if (HYDRATION_RE.test(text)) hydration.push(text.slice(0, 300))
    else if (m.type() === 'error') errors.push(text.slice(0, 200))
  })
  page.on('pageerror', (e) => { const text = String(e); (HYDRATION_RE.test(text) ? hydration : errors).push(`pageerror: ${text.slice(0, 300)}`) })
  const v = { scenario: sc.name, site: t.site, set: t.set, pr: t.pr, status: null, navError: null, finalPath: null, acted: null, opened: null, hydration, errors }
  let scan = null
  try {
    const resp = await page.goto(`${BASE}${t.url}`, { waitUntil: 'load', timeout: 90000 })
    v.status = resp?.status() ?? null
    v.finalPath = new URL(page.url()).pathname
    if (t.set === 'pages') {
      await page.waitForTimeout(3500)
      scan = await page.evaluate(scanTimes)
      if (t.click) {
        const el = page.locator(t.click).first()
        if (await el.count()) {
          await el.click({ timeout: 5000, position: { x: 12, y: 12 } }).catch(() => {})
          await page.waitForTimeout(2500)
          v.opened = await page.evaluate(scanTimes).catch(() => null)
        }
      }
    } else {
      await page.waitForTimeout(3000)
      if (t.acts) {
        v.acted = await runActs(page, t.acts, { base: BASE, plus7 }).catch((e) => `act failed: ${String(e.message).split('\n')[0].slice(0, 120)}`)
        await page.waitForTimeout(1500)
        v.finalPath = new URL(page.url()).pathname
      }
      await page.waitForSelector(t.sel, { timeout: 8000 }).catch(() => {})
      scan = await page.evaluate(scanTimes, t.sel)
    }
  } catch (e) { v.navError = String(e.message).split('\n')[0] }
  await page.screenshot({ path: `${OUT}/${sc.name}-${safeName(t.site)}.png` }).catch(() => {})
  await page.close()
  Object.assign(v, scan ?? {})
  const judged = judgeVisit({ ...v, openedBad: v.opened?.bad ?? [] })
  report.results.push({ ...v, ...judged })
}

// ── the run: everything from the first mint to the report is inside runWalkSessions' try/finally ─
// A walk that hangs (a stuck evaluate / screenshot / signOut) still ends: the deadline takes the SIGTERM bail path.
setTimeout(() => { report.fatal = `deadline ${WALK_DEADLINE_MS / 60_000} min`; process.kill(process.pid, 'SIGTERM') }, WALK_DEADLINE_MS).unref()
await runWalkSessions({
  scenarios: CHOSEN, plan, report,
  mintCookies: () => sessionCookiesFor(admin, anon, {
    email: EMAIL, label: 'walk', projectRef: new URL(URL_).hostname.split('.')[0], host: new URL(BASE).hostname, minted, mints,
  }),
  openContext: async (sc, setName, cookies) => {
    const ctx = await newSmokeContext(pool.browserFor, sc, cookies, { actionNames, onBlocked: (b) => report.blocked.push({ sc: sc.name, ...b }) })
    if (setName === 'deep') {
      await ctx.addInitScript((seed) => { try { for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v) } catch { /* denied */ } }, DEEP_LOCAL_STORAGE)
    }
    // Render-writer pages must never be navigated to (registered last -> runs first).
    await ctx.route(RENDER_WRITER_RE, (r) => { report.blocked.push({ sc: sc.name, reason: `nav to render-writer ${new URL(r.request().url()).pathname}` }); return r.abort('blockedbyclient') })
    return ctx
  },
  visit,
  revoke: () => revoker.revoke(),
  closePool: () => pool.closeAll(),
})

// ── report ──────────────────────────────────────────────────────────────────
const code = exitCodeFor(report)
report.exitCode = code
console.log(`Prod walk on ${BASE} as ${EMAIL} — set ${SET}, scenarios ${CHOSEN.map((s) => s.name).join(',')}`)
console.log(`sign-in: ${report.signIn}   minted ${report.sessions.minted} revoked ${report.sessions.revoked} revokeFailed ${report.sessions.failed.length}`)
console.log('ids', JSON.stringify(report.ids))
for (const r of report.results) {
  console.log(summaryLine(r))
  for (const f of r.fails) console.log(`    FAIL ${f}`)
}
if (report.unreached.length) {
  console.log(`unreached (${report.unreached.length}) — not run, no data:`)
  for (const u of report.unreached) console.log(`  ${u.site}: ${u.reason}`)
}
const unreachedRuns = report.results.filter((r) => r.unreached)
if (unreachedRuns.length) {
  console.log(`unreached after running (${unreachedRuns.length}):`)
  for (const r of unreachedRuns) console.log(`  ${r.scenario} | ${r.site}: ${r.unreached}`)
}
console.log('blocked:', JSON.stringify(tallyBlocked(report.blocked)))
console.log(`failed visits: ${report.results.filter((r) => r.fails.length).length} / ${report.results.length}   exit ${code}`)
writeReportSync(reportFile, report)
process.exit(code)
