// scripts/lib/smoke-browser.mjs — Playwright / Supabase I/O glue shared by the
// production smokes (scripts/smoke-hydration-skew.mjs, scripts/smoke-cold-start.mjs).
//
// No decisions live here. What is blocked, what is allow-listed and how a page is
// judged are all in scripts/lib/smoke-hydration.mjs, where they are unit-tested.
// This file only wires them to the browser and to Supabase auth.

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { devices, chromium, webkit } from '@playwright/test'
import { mapActionIds, isBlockedRequest, judgePage, trackedMint, describeUnrevoked, HYDRATION_RE, CARD_ERROR_RE } from './smoke-hydration.mjs'

const CHUNK = 3180 // @supabase/ssr cookie chunk size

/** `--a b --flag` -> { a: 'b', flag: 'true' } (a flag with no value, or followed by another flag, is 'true'). */
export function parseArgs(argv) {
  return Object.fromEntries(
    argv.reduce((acc, a, i, all) => {
      if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? 'true' : all[i + 1]])
      return acc
    }, []),
  )
}

/** True when `dir` exists and is a directory (the `dirExists` hook of validateFlags). */
export const isDir = (dir) => { try { return existsSync(dir) && statSync(dir).isDirectory() } catch { return false } }

/** KEY=value lines of an env file (default .env.local, relative to the cwd), surrounding quotes stripped. Throws if the file is missing. */
export function readEnvLocal(file = '.env.local') {
  return Object.fromEntries(
    readFileSync(file, 'utf8').split('\n')
      .filter((l) => /^[A-Z0-9_]+=/.test(l))
      .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^["']|["']$/g, '')] }),
  )
}

/**
 * Session cookies for `email` (reference_authed_localhost_render_recipe):
 * generateLink -> verifyOtp(type 'email') -> @supabase/ssr 3180-char chunks.
 * Registers the minted session in `minted` BEFORE anything else can throw, so the
 * caller's top-level finally always revokes it. The mint runs under `mints` (a
 * createMintTracker): it is refused once shutdown has begun, and the shutdown path waits
 * for an in-flight one — so a signal between generateLink and verifyOtp cannot orphan a session.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} admin  service-role client
 * @param {import('@supabase/supabase-js').SupabaseClient} anon
 * @param {{ email: string, label: string, projectRef: string, host: string, minted: { label: string, accessToken: string }[], mints: ReturnType<typeof import('./smoke-hydration.mjs').createMintTracker> }} opts
 */
export async function sessionCookiesFor(admin, anon, { email, label, projectRef, host, minted, mints }) {
  const { session } = await trackedMint(mints, minted, label, async () => {
    const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
    if (linkErr) throw new Error(`generateLink(${label}): ${linkErr.message}`)
    const { data: otp, error: otpErr } = await anon.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: 'email' })
    if (otpErr || !otp.session) throw new Error(`verifyOtp(${label}): ${otpErr?.message ?? 'no session'}`)
    return { accessToken: otp.session.access_token, session: otp.session }
  })
  const value = 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url')
  const name = `sb-${projectRef}-auth-token`
  if (value.length <= CHUNK) return [{ name, value, domain: host, path: '/' }]
  return Array.from({ length: Math.ceil(value.length / CHUNK) }, (_, i) => ({
    name: `${name}.${i}`, value: value.slice(i * CHUNK, (i + 1) * CHUNK), domain: host, path: '/',
  }))
}

/**
 * A browser context for one scenario, with two routes:
 *  0. service workers are blocked on the context (see newContext below);
 *  1. chunk interceptor — fetches every `_next/static/chunks/**` response, feeds it to
 *     mapActionIds (so `actionNames` is complete BEFORE the chunk's actions can fire)
 *     and fulfils the page with the unchanged body;
 *  2. blocker — registered second, so it runs FIRST (Playwright runs the last-registered
 *     matching route first). It must `route.fallback()` for anything it does not block,
 *     otherwise chunk URLs would never reach the chunk interceptor.
 * Any throw inside the blocker is a block (abort), never a pass-through.
 *
 * @param {(engine: 'chromium' | 'webkit') => Promise<import('@playwright/test').Browser>} browserFor
 * @param {import('./smoke-hydration.mjs').Scenario} sc
 * @param {import('@playwright/test').Cookie[] | null | undefined} cookies  none = anonymous context
 * @param {{
 *   actionNames: Map<string, string>,
 *   onBlocked: (b: { reason: string, action?: string }) => void,
 *   gate?: (req: { method: string, headers: Record<string, string>, url: string }) => 'continue' | undefined,
 * }} hooks  `gate` is the caller's allowance hook (impersonate swap / stop): 'continue' lets the
 *           request through, undefined falls back to isBlockedRequest.
 */
export async function newSmokeContext(browserFor, sc, cookies, { actionNames, onBlocked, gate }) {
  const browser = await browserFor(sc.browser)
  // serviceWorkers: 'block' — the app registers /sw.js (skipWaiting + clientsClaim) in production, and
  // Playwright's route() does not see requests a service worker handles: writes, server actions and
  // SW-cached chunks would bypass both routes below.
  const ctx = await browser.newContext({ ...(sc.device ? devices[sc.device] : {}), timezoneId: sc.tz, locale: sc.locale, serviceWorkers: 'block' })
  if (cookies?.length) await ctx.addCookies(cookies)

  await ctx.route('**/_next/static/chunks/**', async (route) => {
    try {
      const res = await route.fetch()
      const body = await res.text()
      for (const [id, name] of mapActionIds(body)) actionNames.set(id, name)
      await route.fulfill({ response: res, body })
    } catch {
      await route.abort('failed').catch(() => {}) // the page then fails to load a chunk and is judged on that
    }
  })

  await ctx.route('**/*', async (route) => {
    /** @type {'block' | 'allow' | 'pass'} */
    let action = 'block' // anything that goes wrong below stays a block
    try {
      const req = route.request()
      const r = { method: req.method(), headers: req.headers(), url: req.url() }
      if (gate?.(r) === 'continue') action = 'allow'
      else {
        const v = isBlockedRequest(r, actionNames)
        if (v.blocked) onBlocked({ reason: v.reason, action: v.action })
        else action = 'pass'
      }
    } catch (e) {
      try { onBlocked({ reason: `route handler threw: ${String(e).slice(0, 120)}` }) } catch { /* still block */ }
    }
    if (action === 'block') return route.abort('blockedbyclient').catch(() => {})
    // Playwright rethrows a handler error as an unhandled rejection; never let that kill the run.
    if (action === 'allow') return route.continue().catch(() => {})
    return route.fallback().catch(() => {})
  })
  return ctx
}

/**
 * Visit one page and judge it. Collects hydration + card errors from console (error + warning) and pageerror.
 * Hydration lines are kept at up to `hydrationMax` chars (default 2000; the cold-start smoke passes Infinity).
 * @param {import('@playwright/test').Page} page
 * @param {import('./smoke-hydration.mjs').PageSpec} spec
 * @param {string} url
 */
export async function visitPage(page, spec, url, gotoTimeout = 90_000, { hydrationMax = 2000 } = {}) {
  const hydrationErrors = [], cardErrors = []
  const onConsole = (m) => {
    const t = m.text()
    if ((m.type() === 'error' || m.type() === 'warning') && HYDRATION_RE.test(t)) hydrationErrors.push(t.slice(0, hydrationMax))
    if (m.type() === 'error' && CARD_ERROR_RE.test(t)) cardErrors.push(t.slice(0, 500))
  }
  const onPageError = (err) => { if (HYDRATION_RE.test(String(err))) hydrationErrors.push(`pageerror: ${String(err).slice(0, hydrationMax)}`) }
  page.on('console', onConsole); page.on('pageerror', onPageError)
  let status = null, finalPath = null, navError, markerVisible = false
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: gotoTimeout })
    status = res?.status() ?? null
    await page.waitForTimeout(2500) // hydration + effects settle
    finalPath = new URL(page.url()).pathname
    const re = new RegExp(spec.marker, 'i')
    const loc = spec.role === 'heading' ? page.getByRole('heading', { name: re }) : page.getByText(re)
    // Visible filter first: a phone viewport hides the desktop sidebar, whose copy of a label can be the first DOM match.
    markerVisible = await loc.filter({ visible: true }).first().isVisible().catch(() => false)
  } catch (e) { navError = e.message.split('\n')[0] }
  page.off('console', onConsole); page.off('pageerror', onPageError)
  // After a timed-out navigation page.evaluate can wait forever on the pending load, so bound it.
  const evalOrNull = (fn) => Promise.race([page.evaluate(fn), new Promise((r) => setTimeout(() => r(null), 5_000))]).catch(() => null)
  const deviceNow = navError ? null : await evalOrNull(() => new Date().toString())
  // Contexts block service workers, so this must be false; null = could not be read (judgePage fails closed).
  const swControlled = navError ? null : await evalOrNull(() => !!navigator.serviceWorker?.controller)
  const verdict = judgePage({ navError, status, finalPath, markerVisible, hydrationErrors, cardErrors, swControlled }, spec)
  return { status, finalPath, markerVisible, deviceNow, swControlled, hydrationErrors, cardErrors, ...verdict }
}

/**
 * The browser engines of a run. Launch them ALL before the first (production-write) mint with
 * `prelaunch`: a missing WebKit then exits 2 with nothing minted, instead of failing after the mint.
 * handleSIG*: false — Playwright's own handlers would process.exit() before our revocation runs.
 * @param {{ headed?: boolean }} o
 */
export function createBrowserPool({ headed = false } = {}) {
  const engines = { chromium, webkit }
  /** @type {Record<string, import('@playwright/test').Browser>} */
  const browsers = {}
  const launch = async (name) => {
    browsers[name] ??= await engines[name].launch({ headless: !headed, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
    return browsers[name]
  }
  return {
    browserFor: launch,
    /** @param {string[]} names @returns {Promise<void>} throws a clear Error if any engine cannot launch */
    async prelaunch(names) {
      for (const n of names) {
        try { await launch(n) } catch (e) {
          throw new Error(`cannot launch ${n}: ${String(e.message).split('\n')[0]} — try: npx playwright install ${n}`)
        }
      }
    },
    async closeAll() { for (const b of Object.values(browsers)) await b.close().catch(() => {}) },
  }
}

/** Best-effort synchronous JSON report write (crash / signal path): never throws, returns whether it wrote. */
export function writeReportSync(file, report) {
  if (!file) return false
  try { writeFileSync(file, JSON.stringify(report, null, 2)); return true } catch (e) {
    console.error(`could not write --json report ${file}: ${e.message}`)
    return false
  }
}

/**
 * Signal / crash handlers that revoke every minted session before exiting.
 *  - process.on, not once: a SECOND Ctrl-C or exception during revocation must not fall through
 *    to Node's default (which would kill the process mid-signOut); repeats are ignored while bailing.
 *  - `revokeOnce` is the memoised revoker; it is expected to begin the mint tracker's close and
 *    drain an in-flight mint before it reads the registry.
 *  - the --json report is written (best effort, sync) after revocation so `sessions` is filled.
 *  - a watchdog exits anyway if revocation hangs (a repeat signal is ignored, so it must not be the only way out);
 *    it first says how many sessions are still unrevoked and which, so the operator can revoke them by hand.
 * @param {{ revokeOnce: () => Promise<{ minted: number, revoked: number, failed: string[] }>, unrevoked?: () => string[], beforeRevoke?: () => void, writeReport?: (why: string) => void, watchdogMs?: number }} o
 */
export function installBailOut({ revokeOnce, unrevoked, beforeRevoke, writeReport, watchdogMs = 60_000 }) {
  let bailing = false
  const handler = (why, code) => async (err) => {
    if (bailing) { console.error(`(${why} ignored: already shutting down)`); return }
    bailing = true
    const detail = why.startsWith('SIG') ? '' : err instanceof Error ? `: ${err.stack ?? err.message}` : err ? `: ${String(err)}` : ''
    console.error(`smoke interrupted (${why})${detail}`)
    setTimeout(() => {
      try { writeReport?.(why) } catch { /* best effort */ }
      console.error('shutdown watchdog fired — exiting')
      try { if (unrevoked) console.error(`  ${describeUnrevoked(unrevoked())}`) } catch { /* best effort */ }
      process.exit(code)
    }, watchdogMs).unref()
    try { beforeRevoke?.() } catch { /* best effort */ }
    try { const r = await revokeOnce(); console.error(`  sessions: minted ${r.minted}, revoked ${r.revoked}${r.failed.length ? `, FAILED ${r.failed.join(', ')}` : ''}`) }
    catch (e) { console.error(`  revocation threw: ${e}`) }
    try { writeReport?.(why) } catch { /* best effort */ }
    process.exit(code)
  }
  process.on('SIGINT', handler('SIGINT', 130))
  process.on('SIGTERM', handler('SIGTERM', 143))
  process.on('SIGHUP', handler('SIGHUP', 129))
  process.on('unhandledRejection', handler('unhandledRejection', 1))
  process.on('uncaughtException', handler('uncaughtException', 1))
}
