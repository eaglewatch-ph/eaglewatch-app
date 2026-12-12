// e2e/offline/helpers.ts
//
// Shared helpers for the real-browser proofs of the offline shared-phone foundation (spec Part A, A9; plan Tasks 4 and 18).
// They run against the PRODUCTION build (`E2E_SERVER=start`, as .github/workflows/e2e.yml does): the service worker only
// exists there.
//
//   - useGuard(test, 'a' | 'b')     sign in as one of the two dedicated offline guards, or skip the file cleanly.
//   - startOfflineProxy(baseURL)    a switchable reverse proxy: THE way to go offline (goOffline / goOnline).
//   - activateSw(page)              wait until the page is controlled by the service worker.
//   - readCookieString(page)        `document.cookie`, exactly what localSessionUser() reads.
//   - swCacheKeys(page, name)       the request URLs held by one Cache Storage cache.
//
// Why a proxy and not `context.setOffline(true)` (spike S2, plan Task 1): setOffline reaches plain page fetches but LEAKS for
// the service worker's own fetches while it handles a navigation (Serwist's NetworkFirst included), so an "offline" navigation
// would still be served by the live network. The proxy sits between the browser and the app: the browser navigates to the
// PROXY origin (http://localhost:<free port>), and switching off destroys every connection and refuses new ones, so the SW sees
// a real network failure and falls back to its caches. Cookies for `localhost` are shared across ports (cookies ignore the
// port), so a storage state written for localhost:4000 signs the browser in on the proxy origin too; a service worker is scoped
// per ORIGIN, so activateSw() has to run on the proxy origin. Pure in-page reads (the S1 cookie probes) may use
// `context.setOffline` instead, which is why that is not wrapped here.

import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import path from 'node:path'
import { test as base, expect, type BrowserContext, type Page } from '../fixtures/test'
import { createClient } from '@supabase/supabase-js'
import { buildStorageState } from '../fixtures/global-setup'
import { isLocalSupabaseUrl } from '../fixtures/local-url.mjs'

// ---------------------------------------------------------------------------------------------------------------------
// Guards

export type GuardKey = 'a' | 'b'

const AUTH_DIR = path.join(__dirname, '..', '.auth')

export function guardStateFile(which: GuardKey): string {
  return path.join(AUTH_DIR, `offline-guard-${which}.json`)
}

/** True when global-setup wrote a signed-in state (an empty state means the env var was unset or the sign-in failed). */
export function hasGuardState(which: GuardKey): boolean {
  try {
    const s = JSON.parse(fs.readFileSync(guardStateFile(which), 'utf8'))
    return Array.isArray(s.cookies) && s.cookies.length > 0
  } catch {
    return false
  }
}

/** The guard's auth user id (synthetic, from e2e/fixtures/test-env.sh). Independent of any cookie decoding. */
export function guardUserId(which: GuardKey): string {
  const id = process.env[`E2E_TEST_OFFLINE_GUARD_${which.toUpperCase()}_USER_ID`]
  if (!id) throw new Error(`E2E_TEST_OFFLINE_GUARD_${which.toUpperCase()}_USER_ID is not set (source e2e/fixtures/test-env.sh)`)
  return id
}

// The two other accounts a shared phone can hold: the seeded Security Assistant and supervisor (e2e/fixtures/seed-db.mjs). Their
// storage states are the ones global-setup.ts writes for every spec (e2e/.auth/sa.json, supervisor.json); only the guards get
// dedicated offline files because only their specs mutate them. No spec may revoke or sign out a portal state's session: a spec
// that must end a supervisor / SA session signs in for its own (buildStorageState) and revokes only that one.
export type PortalKey = 'sa' | 'supervisor'

/** Any account switchAccount() can put on the browser. */
export type AccountKey = GuardKey | PortalKey

const PORTAL_ENV: Record<PortalKey, { id: string; stateFile: string }> = {
  sa: { id: 'E2E_TEST_SA_ID', stateFile: 'sa.json' },
  supervisor: { id: 'E2E_TEST_SUPERVISOR_ID', stateFile: 'supervisor.json' },
}

export function portalStateFile(which: PortalKey): string {
  return path.join(AUTH_DIR, PORTAL_ENV[which].stateFile)
}

/** The account's auth user id (synthetic, from e2e/fixtures/test-env.sh); '' when the env var is unset. */
function portalEnvId(which: PortalKey): string {
  return process.env[PORTAL_ENV[which].id] ?? ''
}

/** True when global-setup wrote a signed-in state for the SA / supervisor AND test-env.sh gave their user id. */
export function hasPortalState(which: PortalKey): boolean {
  if (!portalEnvId(which)) return false
  try {
    const s = JSON.parse(fs.readFileSync(portalStateFile(which), 'utf8'))
    return Array.isArray(s.cookies) && s.cookies.length > 0
  } catch {
    return false
  }
}

export function portalUserId(which: PortalKey): string {
  const id = portalEnvId(which)
  if (!id) throw new Error(`${PORTAL_ENV[which].id} is not set (source e2e/fixtures/test-env.sh)`)
  return id
}

function accountStateFile(which: AccountKey): string {
  return which === 'a' || which === 'b' ? guardStateFile(which) : portalStateFile(which)
}

type TestLike = {
  use: (options: { storageState: string }) => void
  skip: (condition: boolean, description: string) => void
}

/**
 * Call once at file level or inside a describe: signs the file's tests in as offline guard A or B, and skips them with a clear
 * reason when that guard's state is absent (E2E_TEST_OFFLINE_GUARD_{A,B}_EMAIL unset, or seed-db.mjs not run), like the other
 * optional-account specs.
 */
export function useGuard(test: TestLike, which: GuardKey): void {
  test.use({ storageState: guardStateFile(which) })
  test.skip(
    !hasGuardState(which),
    `No seeded offline guard ${which.toUpperCase()} (set E2E_TEST_OFFLINE_GUARD_${which.toUpperCase()}_EMAIL, run e2e/fixtures/seed-db.mjs).`,
  )
}

/**
 * Sign guard `which` in again and rewrite that guard's storage-state file. The app's sign-out is GLOBAL (supabase-js
 * `signOut()` revokes every session of the user), so the first test that signs a guard out through the real menu kills the
 * session in the state file global-setup wrote: every later test of that guard would load a revoked session (the page renders
 * once from the cookie, then the browser client finds the session gone and drops to /login). Call this after a test that signs
 * out; `test.use({ storageState })` reads the file again for the next test. CI run 42994796075 (shared-phone 4 -> 5, 6, 7, 7b, S5).
 */
export async function renewGuardState(which: GuardKey): Promise<void> {
  if (!hasGuardState(which)) return
  const email = process.env[`E2E_TEST_OFFLINE_GUARD_${which.toUpperCase()}_EMAIL`]
  if (!email) return
  const state = await buildStorageState(email)
  fs.writeFileSync(guardStateFile(which), JSON.stringify(state, null, 2))
}

// ---------------------------------------------------------------------------------------------------------------------
// In-page helpers

/**
 * Wait until the page is controlled by the service worker. The app registers `/sw.js` after `load` (RegisterServiceWorker) and
 * the SW claims its clients; a page that finished loading before the claim is reloaded once, as a user's next visit would be.
 * Throws if there is still no controller (a dev server has no SW: use `E2E_SERVER=start`).
 */
export async function activateSw(page: Page): Promise<void> {
  await page.waitForLoadState('load')
  await page.evaluate(async () => {
    // Never `await navigator.serviceWorker.ready` bare: it never settles when registration was skipped.
    await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error('service worker did not become ready (is this a production build?)')), 30_000)),
    ])
  })
  const controlled = () => page.evaluate(() => navigator.serviceWorker.controller !== null)
  if (!(await controlled())) {
    await page.reload()
    await page.waitForLoadState('load')
  }
  if (!(await controlled())) {
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 10_000 })
  }
}

/** `document.cookie` of the page, the string localSessionUser() / decodeSessionUser() work from. */
export async function readCookieString(page: Page): Promise<string> {
  return page.evaluate(() => document.cookie)
}

/** The request URLs stored in Cache Storage cache `name` (empty when the cache does not exist). */
export async function swCacheKeys(page: Page, name: string): Promise<string[]> {
  return page.evaluate(async (cacheName) => {
    if (!(await caches.has(cacheName))) return []
    const cache = await caches.open(cacheName)
    return (await cache.keys()).map((r) => r.url)
  }, name)
}

/**
 * Move a page off Chromium's error page (what a failed offline navigation leaves behind) onto about:blank. The error page
 * commits a moment AFTER the failed goto rejects and auto-reloads itself when the network returns, so call this BEFORE
 * goOnline(): a goto issued meanwhile is interrupted "by another navigation to chrome-error://chromewebdata/".
 */
export async function leaveErrorPage(page: Page): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto('about:blank')
      return
    } catch (err) {
      if (attempt >= 5) throw err
      await page.waitForTimeout(200)
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The switchable reverse proxy

export type ProxyRequest = { method: string; url: string; headers: http.IncomingHttpHeaders }

export type ProxyHold = {
  /** Resolves when a matching request arrived and is being held. */
  readonly captured: Promise<void>
  /** Resolves when the (response of the) held request has been delivered to the browser, or dropped. */
  readonly done: Promise<void>
  release(): void
}

export type OfflineProxy = {
  /** `http://localhost:<port>`: navigate the test page here instead of to baseURL. */
  readonly origin: string
  /** Absolute URL of `pathAndQuery` on the proxy origin. */
  url(pathAndQuery: string): string
  /** Destroy every open connection and refuse new ones: the browser sees a network failure. */
  goOffline(): void
  /** Forward to the app again. */
  goOnline(): void
  readonly isOffline: boolean
  /**
   * Hold the first (`once`, default) or every request matching `match` until release(): at 'request' the app has not seen it
   * yet (so it is answered under whatever cookies the BROWSER sent), at 'response' the app answered at once but the browser
   * gets the answer only on release() (a slow answer computed for the user who asked). Held on the proxy rather than with
   * page.route because page.route does not see requests the service worker answers (NetworkOnly rules still go through it).
   */
  hold(match: (req: ProxyRequest) => boolean, options?: { at?: 'request' | 'response'; once?: boolean }): ProxyHold
  /**
   * Answer every request matching `match` with `status` and `body` ITSELF (the app never sees it) until the proxy closes; `count()` is
   * how many it answered. The proxy is the only place that sees requests the service worker answers, so a scenario that needs "the
   * server now says 403 to the guide route" stubs here, not with page.route.
   */
  stub(match: (req: ProxyRequest) => boolean, response: { status: number; body: string }): { count(): number }
  /** Number of requests forwarded to the app so far (offline attempts are not counted). */
  readonly forwarded: number
  close(): Promise<void>
}

// Hop-by-hop headers are not forwarded either way (RFC 9110 7.6.1).
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

/**
 * Start a reverse proxy on a free port in front of `targetBaseURL` (the app, e.g. http://localhost:4000), online to begin with.
 * Per test or per file; always `await proxy.close()`. The Host header is passed through unchanged (the proxy's own), so the app
 * builds redirects and absolute URLs on the proxy origin and the browser never leaves it; a Location header that still names
 * the app's own origin is rewritten for the same reason.
 */
export async function startOfflineProxy(targetBaseURL: string): Promise<OfflineProxy> {
  const target = new URL(targetBaseURL)
  let offline = false
  let forwarded = 0
  const sockets = new Set<Socket>()

  type Hold = {
    match: (req: ProxyRequest) => boolean
    at: 'request' | 'response'
    once: boolean
    used: boolean
    released: boolean
    waiting: (() => void)[]
    onCaptured: () => void
    onDone: () => void
  }
  const holds: Hold[] = []
  type Stub = { match: (req: ProxyRequest) => boolean; status: number; body: string; answered: number }
  const stubs: Stub[] = []

  const server = http.createServer((req, res) => {
    if (offline) {
      req.socket.destroy()
      return
    }
    const stubbed = stubs.find((st) => st.match({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers }))
    if (stubbed) {
      stubbed.answered += 1
      req.resume()
      res.writeHead(stubbed.status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' })
      res.end(stubbed.body)
      return
    }
    const held = holds.find(
      (h) => !h.released && !(h.once && h.used) && h.match({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers }),
    )
    if (held) {
      held.used = true
      held.onCaptured()
      if (held.at === 'request') {
        // Buffer nothing: the body is piped only once released (req stays paused until then).
        held.waiting.push(() => forward(req, res, null, held))
        res.on('close', () => held.onDone())
        return
      }
      const gate = new Promise<void>((resolve) => held.waiting.push(resolve))
      forward(req, res, gate, held)
      return
    }
    forward(req, res, null, null)
  })

  function forward(req: http.IncomingMessage, res: http.ServerResponse, gate: Promise<void> | null, held: Hold | null) {
    forwarded += 1
    const headers: http.OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name)) headers[name] = value
    }
    // A fresh upstream connection per request: nothing for goOffline() to leave half-open on the app side.
    const upstream = http.request(
      { hostname: target.hostname, port: target.port || 80, method: req.method, path: req.url, headers, agent: false },
      (upRes) => {
        const out: http.OutgoingHttpHeaders = {}
        for (const [name, value] of Object.entries(upRes.headers)) {
          if (HOP_BY_HOP.has(name) || value === undefined) continue
          out[name] = name === 'location' && typeof value === 'string' ? value.replace(target.origin, `http://${req.headers.host}`) : value
        }
        const send = () => {
          if (res.destroyed) return
          res.writeHead(upRes.statusCode ?? 502, out)
          upRes.pipe(res)
        }
        if (gate) void gate.then(send)
        else send()
        upRes.on('error', () => res.destroy())
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    // The browser hung up (or goOffline() destroyed it): stop the upstream request too.
    res.on('close', () => {
      upstream.destroy()
      held?.onDone()
    })
    req.pipe(upstream)
  }
  // No WebSocket traffic in a production build: refuse upgrades rather than half-proxy them.
  server.on('upgrade', (_req, socket) => socket.destroy())
  server.on('connection', (socket) => {
    if (offline) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, () => resolve()) // dual-stack: `localhost` may resolve to ::1 or 127.0.0.1
  })
  // `localhost` (not 127.0.0.1) so the cookies of the storage state, scoped to localhost, apply on the proxy origin.
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`

  return {
    origin,
    url: (pathAndQuery) => new URL(pathAndQuery, origin).toString(),
    goOffline() {
      offline = true
      for (const s of sockets) s.destroy()
      sockets.clear()
    },
    goOnline() {
      offline = false
    },
    get isOffline() {
      return offline
    },
    hold(match, options) {
      let onCaptured = () => {}
      let onDone = () => {}
      const captured = new Promise<void>((resolve) => (onCaptured = resolve))
      const done = new Promise<void>((resolve) => (onDone = resolve))
      const h: Hold = { match, at: options?.at ?? 'request', once: options?.once ?? true, used: false, released: false, waiting: [], onCaptured, onDone }
      holds.push(h)
      return {
        captured,
        done,
        release() {
          h.released = true // matching requests that arrive later pass straight through
          for (const go of h.waiting.splice(0)) go()
        },
      }
    },
    stub(match, response) {
      const st: Stub = { match, status: response.status, body: response.body, answered: 0 }
      stubs.push(st)
      return { count: () => st.answered }
    },
    get forwarded() {
      return forwarded
    },
    close() {
      for (const s of sockets) s.destroy()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Scenario helpers (plan Task 18): fixtures, network, account swap, IndexedDB reads, the UIR form

/**
 * `test` with a `net` fixture (the proxy; not named `proxy`, which is Playwright's own option): a fresh reverse proxy per test, online to begin with, closed afterwards. Every offline
 * scenario navigates on `proxy.origin`, never on baseURL (the service worker is scoped per origin).
 */
export const offlineTest = base.extend<{ net: OfflineProxy }>({
  net: async ({ baseURL }, use) => {
    const net = await startOfflineProxy(baseURL!)
    await use(net)
    await net.close()
  },
})

/**
 * Call at describe/file level: signs the tests in as the seeded SA or supervisor and skips them cleanly unless that account AND
 * offline guard B (the account that opens the first one's cached shell) are seeded.
 */
export function usePortalAccountWithGuardB(test: TestLike, which: PortalKey): void {
  test.use({ storageState: portalStateFile(which) })
  test.skip(
    !hasPortalState(which) || !hasGuardState('b'),
    `Needs the seeded ${which === 'sa' ? 'Security Assistant (E2E_TEST_SA_EMAIL + E2E_TEST_SA_ID)' : 'supervisor (E2E_TEST_SUPERVISOR_EMAIL + E2E_TEST_SUPERVISOR_ID)'} and offline guard B (E2E_TEST_OFFLINE_GUARD_B_EMAIL).`,
  )
}

/** Both guards seeded? Call at describe/file level for scenarios that switch accounts. */
export function skipUnlessBothGuards(test: Pick<TestLike, 'skip'>): void {
  test.skip(!hasGuardState('a') || !hasGuardState('b'), 'Needs both seeded offline guards (E2E_TEST_OFFLINE_GUARD_{A,B}_EMAIL).')
}

/**
 * A phone with no signal: the proxy refuses the browser AND the service worker's own fetches, and the context reports
 * `navigator.onLine === false` (the hub's "Needs signal" and the forms' offline branch key on it). The proxy alone leaves
 * onLine true; setOffline alone leaks for the SW (spike S2). Call leaveErrorPage() before going back online after a failed goto.
 */
export async function goOffline(context: BrowserContext, proxy: OfflineProxy): Promise<void> {
  proxy.goOffline()
  await context.setOffline(true)
}

export async function goOnline(context: BrowserContext, proxy: OfflineProxy): Promise<void> {
  await context.setOffline(false)
  proxy.goOnline()
}

/**
 * OD8 (the shell warmer) fetches the signed-in user's other form shells in the background. The scenarios that need a fully
 * controlled shell cache (1, 1b, 2) switch it off the way a real Save-Data phone does: `navigator.connection.saveData`.
 * Harmless when the warmer is absent. Call before the first navigation.
 */
export async function disableShellWarmer(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true, effectiveType: '4g', type: 'wifi' } })
  })
}

type StorageStateCookie = Parameters<BrowserContext['addCookies']>[0][number]

function sessionCookieName(name: string): boolean {
  return /^sb-.+-auth-token/.test(name) // the session cookie, its chunks and the PKCE code-verifier
}

/**
 * Make the browser carry guard `which`'s session instead of the current one, without the menu (so no app code runs and the
 * previous account's offline data is left exactly as it was). Cookies are shared by every page of the context.
 */
export async function switchAccount(context: BrowserContext, which: AccountKey): Promise<void> {
  const state = JSON.parse(fs.readFileSync(accountStateFile(which), 'utf8')) as { cookies: StorageStateCookie[] }
  for (const c of await context.cookies()) {
    if (sessionCookieName(c.name)) await context.clearCookies({ name: c.name })
  }
  await context.addCookies(state.cookies.filter((c) => sessionCookieName(c.name)))
}

/** Replace the session cookies by one that `document.cookie` shows but no decoder can read (a corrupt value -> `unknown`). */
export async function corruptSessionCookie(context: BrowserContext): Promise<void> {
  const existing = (await context.cookies()).filter((c) => sessionCookieName(c.name))
  const base = existing.find((c) => !/\.\d+$/.test(c.name) && !c.name.endsWith('code-verifier')) ?? existing[0]
  if (!base) throw new Error('no session cookie to corrupt')
  for (const c of existing) await context.clearCookies({ name: c.name })
  await context.addCookies([{ ...base, name: base.name.replace(/\.\d+$/, ''), value: 'base64-!!!not-base64-at-all!!!' }])
}

/** Ask every hook of the page to re-read the cookie now (the same signals a real tab switch fires). */
export async function nudgeSessionReads(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

// --- IndexedDB (raw reads/writes of the offline database; shapes from lib/offline/idb.ts and queue.ts) -----------------

const OFFLINE_DB = 'eaglewatch-offline'

/** Resolves once the app itself created the offline database (never create it here: a bare open would make an empty v1). */
export async function waitForOfflineDb(page: Page): Promise<void> {
  await page.waitForFunction(
    async (name) => (await indexedDB.databases()).some((d) => d.name === name),
    OFFLINE_DB,
    { timeout: 30_000 },
  )
}

export const SEED_BACKOFF_ATTEMPTS = 8 // backoffMs(8) is past the 5 min cap: not due for the length of any test

export type SeedQueueItem = {
  id: string
  userId: string
  status: 'pending' | 'failed'
  label: string
  lastError?: string
  /**
   * A 'pending' row that is waiting out the runner's retry backoff (attempts 8, last attempt just now: run-queue.ts backoffMs caps at
   * 5 min), so QueueRunner's mount / online / timer drains find it not due and leave it alone. For rows seeded while the page is
   * online whose payload is not a real report: a replay would fail them (#2079). Its attempts stay 8 unless a drain did claim it.
   */
  waitingInBackoff?: boolean
}

/** Write a synthetic queue item straight into IDB (shape of QueueItem; no photos). */
export async function seedQueueItem(page: Page, item: SeedQueueItem): Promise<void> {
  await waitForOfflineDb(page)
  await page.evaluate(
    ({ name, item }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const tx = db.transaction('queue', 'readwrite')
          tx.objectStore('queue').put({
            id: item.id,
            v: 1,
            formId: 'guard-uir',
            userId: item.userId,
            clientSubmissionId: crypto.randomUUID(),
            kind: 'formdata',
            payload: [],
            doneUrls: [],
            pendingPhotos: [],
            status: item.status,
            attempts: item.attempts,
            lastAttemptAt: item.waitingInBackoff ? Date.now() : undefined,
            lastError: item.lastError,
            savedAt: Date.now(),
            label: item.label,
          })
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => reject(tx.error)
        }
      }),
    // attempts is worked out here: the page function cannot see this module's constants
    { name: OFFLINE_DB, item: { ...item, attempts: item.waitingInBackoff ? SEED_BACKOFF_ATTEMPTS : item.status === 'failed' ? 1 : 0 } },
  )
}

export type QueueRow = { id: string; userId: string; status: string; label: string; attempts: number }

export type QueuedPhoto = { field: string; name: string; blobIsBlob: boolean; blobType: string; blobSize: number }

/** The photos each queued row carries (pendingPhotos), read inside the browser so the Blob is inspected where it is stored. */
export async function readQueuedPhotos(page: Page): Promise<QueuedPhoto[][]> {
  await waitForOfflineDb(page)
  return page.evaluate(
    (name) =>
      new Promise<QueuedPhoto[][]>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const req = db.transaction('queue', 'readonly').objectStore('queue').getAll()
          req.onsuccess = () => {
            db.close()
            resolve((req.result as Array<{ pendingPhotos?: Array<{ field: string; name: string; blob: unknown }> }>).map((r) =>
              (r.pendingPhotos ?? []).map((p) => {
                const b = p.blob as Blob
                return { field: p.field, name: p.name, blobIsBlob: b instanceof Blob, blobType: b?.type ?? '', blobSize: b?.size ?? 0 }
              })))
          }
          req.onerror = () => reject(req.error)
        }
      }),
    OFFLINE_DB,
  )
}

export async function readQueue(page: Page): Promise<QueueRow[]> {
  await waitForOfflineDb(page)
  return page.evaluate(
    (name) =>
      new Promise<QueueRow[]>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const req = db.transaction('queue', 'readonly').objectStore('queue').getAll()
          req.onsuccess = () => {
            db.close()
            resolve((req.result as QueueRow[]).map((r) => ({ id: r.id, userId: r.userId, status: r.status, label: r.label, attempts: r.attempts })))
          }
          req.onerror = () => reject(req.error)
        }
      }),
    OFFLINE_DB,
  )
}

/** `meta` record `key` (e.g. 'identity', 'dataOwner'), or null. */
export async function readMeta(page: Page, key: string): Promise<{ key: string; value: Record<string, unknown> | string } | null> {
  await waitForOfflineDb(page)
  return page.evaluate(
    ({ name, key }) =>
      new Promise<{ key: string; value: Record<string, unknown> | string } | null>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const req = db.transaction('meta', 'readonly').objectStore('meta').get(key)
          req.onsuccess = () => {
            db.close()
            resolve((req.result as { key: string; value: Record<string, unknown> | string } | undefined) ?? null)
          }
          req.onerror = () => reject(req.error)
        }
      }),
    { name: OFFLINE_DB, key },
  )
}

/** The user id the cached identity record names (null when there is none). */
export async function identityUserId(page: Page): Promise<string | null> {
  const row = await readMeta(page, 'identity')
  const value = row?.value
  return value && typeof value === 'object' && typeof value.userId === 'string' ? value.userId : null
}

/** Wait until the page's seeder has stored guard `userId`'s identity (the signed-in dashboard layout runs it). */
export async function waitForIdentity(page: Page, userId: string): Promise<void> {
  await expect.poll(() => identityUserId(page), { timeout: 30_000, message: 'identity record for the signed-in user' }).toBe(userId)
}

// --- shells ------------------------------------------------------------------------------------------------------------

export const UIR_PATH = '/dashboard/reports/guard/uir/new'

/** Wait until a navigation has stored `pathAndQuery` in cache `name` (NetworkFirst writes after responding). */
export async function waitForCachedShell(page: Page, name: string, pathname: string): Promise<void> {
  await expect
    .poll(async () => (await swCacheKeys(page, name)).some((u) => new URL(u).pathname === pathname), { timeout: 30_000, message: `${pathname} in ${name}` })
    .toBe(true)
}

/** Open `pathname` online on the proxy origin and wait for the gate to show the form of `userId`. */
/**
 * The OPEN gate wrapper of a form shell stamped for `userId`. The gate's `pending` skeleton carries the same
 * `data-shell-owner` (the warmer reads it) plus `aria-busy`, and while a page streams in both can be in the DOM for a
 * moment, so a bare attribute locator is ambiguous (CI run 43015806039: strict-mode violation, passed on retry).
 */
export function openShell(page: Page, userId: string) {
  return page.locator(`[data-shell-owner="${userId}"]:not([aria-busy])`)
}

export async function openFormOnline(page: Page, proxy: OfflineProxy, pathname: string, userId: string): Promise<void> {
  await page.goto(proxy.url(pathname))
  await expect(openShell(page, userId)).toBeVisible()
  await expect(page.locator(MAIN_FORM).first()).toBeVisible()
}

/**
 * The page's own form(s). NOT a bare `form`: the layout's account menu holds a server-rendered sign-out <form> inside a closed
 * <details> (hidden), and it comes first in the DOM, so `locator('form').first()` is that hidden one (CI run 42994796075).
 */
export const MAIN_FORM = '#main-content form'

/** Refusal text of ShellOwnerGate (components/offline/ShellOwnerGate.tsx). */
export const REFUSAL_TEXT = /This saved form belongs to another account, or this phone could not confirm who is signed in/

// --- real UI -----------------------------------------------------------------------------------------------------------

/** Sign out through the real account menu (the sidebar's "Account" disclosure), waiting for the login page. */
export async function signOutViaMenu(page: Page): Promise<void> {
  await page.locator('[data-account-menu] summary').click()
  await page.locator('[data-account-menu]').getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.waitForURL(/\/login/, { timeout: 30_000 })
}

/** Fill the guard UIR form completely; `marker` ends up in the "what" narrative so the filed row can be found. */
export async function fillUir(page: Page, marker: string): Promise<void> {
  await page.locator('#incident_date_day').fill('2026-01-15')
  await page.locator('input[type="time"]').fill('10:00')
  await page.locator('input[type="radio"][name="detachment_id_choice"]').first().check()
  await page.getByRole('button', { name: /Code Green/ }).click()
  await page.locator('select[name="incident_type"]').selectOption({ index: 1 })
  for (const w of ['who', 'what', 'when', 'where', 'why', 'how'] as const) {
    await page.locator(`#${w}_text`).fill(w === 'what' ? marker : `synthetic ${w}`)
  }
}

export async function submitUir(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Submit UIR' }).click()
}

// --- server rows (service role, local stack only; same guard as the other specs) -------------------------------------

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) throw new Error(`Refusing to touch ${url} (local only).`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** The filed UIR rows whose "what" narrative is `marker`: who filed them. */
export async function filedUirs(marker: string): Promise<{ id: string; submitted_by: string }[]> {
  const { data, error } = await admin().from('guard_uirs').select('id, submitted_by').eq('what_text', marker)
  if (error) throw new Error(`guard_uirs read failed: ${error.message}`)
  return (data ?? []) as { id: string; submitted_by: string }[]
}

export async function deleteFiledUirs(marker: string): Promise<void> {
  await admin().from('guard_uirs').delete().eq('what_text', marker)
}

/** Set a profile's status ('inactive' = deactivated) and return the previous one. Restore it in a finally. */
export async function setProfileStatus(userId: string, status: string): Promise<string | null> {
  const db = admin()
  const { data, error: readError } = await db.from('profiles').select('status').eq('id', userId).maybeSingle()
  if (readError) throw new Error(`profiles read failed: ${readError.message}`)
  const { error } = await db.from('profiles').update({ status }).eq('id', userId)
  if (error) throw new Error(`profiles update failed: ${error.message}`)
  return (data as { status: string } | null)?.status ?? null
}

/** The saved guide's sections as { id, title }, or null while `meta.guide` is absent / not this user's. */
export async function savedGuideSections(page: Page, userId: string): Promise<{ id: string; title: string }[] | null> {
  const row = await readMeta(page, 'guide')
  const value = row?.value
  if (!value || typeof value === 'string' || value.userId !== userId) return null
  return (value.sections as { id: string; title: string }[]) ?? []
}

// --- controlling WHEN the service worker appears (scenarios 2 and 3) ---------------------------------------------------

type RealRegister = (url: string, options?: { scope?: string }) => Promise<unknown>

/**
 * Keep every page of the context from registering the app's service worker on its own: `register()` becomes a promise that
 * never settles, and the real one is parked on `window.__ewRealRegister`. Pages then load UNCONTROLLED with no registration,
 * the state of a phone that has not met the new worker yet; registerRealSw() brings the worker in at a moment the test picks.
 */
export async function holdBackServiceWorker(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const real = ServiceWorkerContainer.prototype.register
    ;(window as unknown as { __ewRealRegister: RealRegister }).__ewRealRegister = (url, options) =>
      real.call(navigator.serviceWorker, url, options)
    ServiceWorkerContainer.prototype.register = () => new Promise(() => {})
  })
}

/** Register `/sw.js` for real from this page (scope `/` unless given). Resolves when `register()` does, not at activation. */
export async function registerRealSw(page: Page, scope = '/'): Promise<void> {
  await page.evaluate(
    (s) => (window as unknown as { __ewRealRegister: RealRegister }).__ewRealRegister('/sw.js', { scope: s }).then(() => undefined),
    scope,
  )
}

/**
 * Simulate a page that runs code without the handshake responder (an old build): `message` listeners on
 * navigator.serviceWorker are dropped, so the SW's hello is never answered. Per page (page.addInitScript), before navigation.
 */
export async function muteSwMessageListeners(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const original = EventTarget.prototype.addEventListener
    ServiceWorkerContainer.prototype.addEventListener = function (this: EventTarget, type: string, ...rest: unknown[]) {
      if (type === 'message') return
      return (original as (...a: unknown[]) => void).call(this, type, ...rest)
    } as typeof EventTarget.prototype.addEventListener
  })
}

/** Resolve once the worker registered for `scope` has finished activating (state `activated`: the activate handshake is over). */
export async function waitForSwActivated(page: Page, scope: string): Promise<void> {
  // NOT page.waitForFunction with an async predicate: Playwright does not await the Promise it returns (it is truthy at once,
  // so the wait ended while the worker was still 'activating': CI run 42994796075, upgrade 3 variant). Poll from outside.
  await expect
    .poll(() => page.evaluate((s) => navigator.serviceWorker.getRegistration(s).then((r) => r?.active?.state ?? 'none'), scope), {
      timeout: 60_000,
      intervals: [250],
      message: `service worker for ${scope} reaches 'activated'`,
    })
    .toBe('activated')
}
