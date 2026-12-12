/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockLocalUser } from './helpers/local-user'
import { COLD_OPEN_FORMS, SHELL_CACHE_NAME, type ColdOpenForm } from '../cold-open-forms'
import { BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'
import { _resetOfflineDBForTests, idbClear, idbGet, idbPut, openOfflineDB } from '../idb'
import type { CachedIdentity } from '../identity'

vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())
const m = vi.hoisted(() => ({ identity: null as unknown, online: true, settled: 0 }))
vi.mock('@/lib/offline/identity', () => ({ getAdmittedIdentity: async () => m.identity }))
vi.mock('@/lib/offline/data-owner', () => ({
  whenDataOwnerSettled: async () => {
    m.settled += 1
  },
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => m.online }))

import { markSignedOutLatch, resetSignedOutLatchForTests } from '../notices'
import {
  connectionPolicy,
  planWarm,
  warmColdOpenShells,
  SHELLS_WARMED_META_KEY,
  WARM_CACHE_FULL,
  WARM_MAX_URLS,
} from '../warm-shells'

const GUARD_PATHS = COLD_OPEN_FORMS.filter((f) => f.portal === 'guard').map((f) => f.path)
const NOW = 10 * 24 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

function identity(userId: string, over: Partial<CachedIdentity> = {}): CachedIdentity {
  return { userId, roles: ['guard'], assignedDetachments: null, ...over } as CachedIdentity
}

// ---- pure ----
describe('connectionPolicy', () => {
  it.each([
    [{ saveData: true }, 'skip'],
    [{ effectiveType: '2g' }, 'skip'],
    [{ effectiveType: 'slow-2g' }, 'skip'],
    [{ type: 'cellular', effectiveType: '4g' }, 'missing-only'],
    [{ type: 'wifi', effectiveType: '4g' }, 'refresh'],
    [undefined, 'refresh'],
  ] as const)('%j -> %s', (c, expected) => {
    expect(connectionPolicy(c as never)).toBe(expected)
  })
})

describe('planWarm', () => {
  const base = { forms: COLD_OPEN_FORMS, roles: ['guard'], assignedDetachments: null, cachedUrls: [], policy: 'refresh' as const, lastWarmedAt: 0, now: NOW }

  it('only forms visible to the roles', () => {
    expect(planWarm(base)).toEqual(GUARD_PATHS)
    expect(planWarm({ ...base, roles: ['sa'] }).every((u) => u.includes('securityassistant'))).toBe(true)
  })

  it('skip policy plans nothing', () => {
    expect(planWarm({ ...base, policy: 'skip' })).toEqual([])
  })

  it('each supervisor form once per assigned detachment, capped 20 per form', () => {
    const dets = Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, name: `D${i}` }))
    const urls = planWarm({ ...base, roles: ['supervisor'], assignedDetachments: dets })
    const AUG = '/dashboard/supervisors-portal/daily-reports/augmentation/new'
    expect(urls.filter((u) => u.startsWith(AUG))).toHaveLength(20)
    expect(urls.filter((u) => u.startsWith(BEYOND_12_NEW_PATH))).toHaveLength(20)
    expect(urls).toHaveLength(40)
    expect(urls[0]).toBe(`${AUG}?det=d0`)
    expect(urls[1]).toBe(`${BEYOND_12_NEW_PATH}?det=d0`)
    expect(urls[2]).toBe(`${AUG}?det=d1`)
    expect(planWarm({ ...base, roles: ['supervisor'], assignedDetachments: null })).toEqual([])
  })

  it('missing-only skips cached urls; refresh includes cached urls older than 24 h', () => {
    const cachedUrls = [`http://localhost:3000${GUARD_PATHS[0]}`]
    expect(planWarm({ ...base, cachedUrls, policy: 'missing-only', lastWarmedAt: 0 })).toEqual(GUARD_PATHS.slice(1))
    expect(planWarm({ ...base, cachedUrls, lastWarmedAt: NOW - DAY + 1 })).toEqual(GUARD_PATHS.slice(1)) // fresh: missing only
    expect(planWarm({ ...base, cachedUrls, lastWarmedAt: NOW - DAY })).toEqual(GUARD_PATHS) // stale: all again
  })

  it('plain forms come first, then the detachment forms round-robin by detachment', () => {
    const plain: ColdOpenForm = { path: '/plain', label: 'p', portal: 'supervisor', roles: ['supervisor'] }
    const mk = (path: string): ColdOpenForm => ({ path, label: path, portal: 'supervisor', roles: ['supervisor'], parameterized: true })
    const dets = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
    expect(planWarm({ ...base, forms: [mk('/f1'), plain, mk('/f2')], roles: ['supervisor'], assignedDetachments: dets })).toEqual([
      '/plain', '/f1?det=a', '/f2?det=a', '/f1?det=b', '/f2?det=b',
    ])
  })

  it('the biggest possible plan (an admin with 25 detachments) fits the cap and the shell cache', () => {
    const dets = Array.from({ length: 25 }, (_, i) => ({ id: `d${i}`, name: `D${i}` }))
    const urls = planWarm({ ...base, roles: ['admin'], assignedDetachments: dets })
    expect(urls.length).toBeLessThanOrEqual(WARM_MAX_URLS) // nothing the cap would have cut
    expect(new Set(urls).size).toBe(urls.length)
    expect(WARM_MAX_URLS).toBeLessThanOrEqual(WARM_CACHE_FULL)
    // no form is starved: Beyond 12 keeps its full 20 detachments
    expect(urls.filter((u) => u.startsWith(BEYOND_12_NEW_PATH))).toHaveLength(20)
  })

  it('a cap that bites drops the last detachments of EVERY detachment form, not a whole form', () => {
    const mk = (path: string): ColdOpenForm => ({ path, label: path, portal: 'supervisor', roles: ['supervisor'], parameterized: true })
    const forms = [mk('/f1'), mk('/f2'), mk('/f3')]
    const dets = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, name: `D${i}` }))
    const urls = planWarm({ ...base, forms, roles: ['supervisor'], assignedDetachments: dets })
    expect(urls).toHaveLength(WARM_MAX_URLS)
    for (const f of ['/f1', '/f2', '/f3']) expect(urls.some((u) => u.startsWith(`${f}?`))).toBe(true)
  })

  it('stops at the cap', () => {
    const forms: ColdOpenForm[] = Array.from({ length: 60 }, (_, i) => ({ path: `/f/${i}`, label: 'x', portal: 'guard', roles: ['guard'] }))
    expect(planWarm({ ...base, forms })).toHaveLength(WARM_MAX_URLS)
  })
})

// ---- impure ----
class FakeCache {
  entries = new Map<string, Response>()
  putError: ((url: string) => Error | null) | null = null
  async keys() {
    return [...this.entries.keys()].map((u) => new Request(u))
  }
  async put(req: Request, res: Response) {
    const err = this.putError?.(req.url)
    if (err) throw err
    this.entries.set(req.url, res)
  }
}

let cache: FakeCache
let fetchMock: ReturnType<typeof vi.fn>
const origin = () => window.location.origin
const html = (owner: string | null) =>
  new Response(`<html><body>${owner ? `<div data-shell-owner="${owner}"></div>` : '<p>nothing</p>'}</body></html>`, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })

beforeEach(async () => {
  cache = new FakeCache()
  vi.stubGlobal('caches', { open: async (name: string) => (name === SHELL_CACHE_NAME ? cache : new FakeCache()) })
  fetchMock = vi.fn(async () => html('A'))
  vi.stubGlobal('fetch', fetchMock)
  mockLocalUser('A')
  m.identity = identity('A')
  m.online = true
  m.settled = 0
  resetSignedOutLatchForTests()
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
})
afterEach(() => {
  vi.unstubAllGlobals()
  resetSignedOutLatchForTests()
})

describe('warmColdOpenShells', () => {
  it('stores the signed-in user own shells, after the data owner settled, and stamps the refresh', async () => {
    const res = await warmColdOpenShells()
    expect(res).toEqual({ stored: GUARD_PATHS.length, skipped: '' })
    expect(m.settled).toBe(1)
    expect([...cache.entries.keys()].sort()).toEqual(GUARD_PATHS.map((p) => origin() + p).sort())
    expect(fetchMock).toHaveBeenCalledWith(origin() + GUARD_PATHS[0], { credentials: 'same-origin' })
    expect((await idbGet<{ value: number }>('meta', SHELLS_WARMED_META_KEY))?.value).toBeGreaterThan(0)
  })

  it('runs at most two fetches at a time', async () => {
    let active = 0
    let peak = 0
    fetchMock.mockImplementation(async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active -= 1
      return html('A')
    })
    await warmColdOpenShells()
    expect(peak).toBe(2)
  })

  it('redirected response is not stored', async () => {
    const redirected = html('A')
    Object.defineProperty(redirected, 'redirected', { value: true })
    fetchMock.mockResolvedValueOnce(redirected)
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(GUARD_PATHS.length - 1)
    expect(cache.entries.has(origin() + GUARD_PATHS[0])).toBe(false)
  })

  it('non-HTML (marker present) and non-200 are not stored', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<div data-shell-owner="A"></div>', { status: 200, headers: { 'content-type': 'text/plain' } }))
    fetchMock.mockResolvedValueOnce(new Response('x', { status: 404, headers: { 'content-type': 'text/html' } }))
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(GUARD_PATHS.length - 2)
  })

  it('a response it does not keep is cancelled, so no streamed body is left open (CI: training-gate networkidle never settled)', async () => {
    // A redirected 200 (the HARD training gate sends a guard's form fetch to the training page), a 404 and a non-HTML are
    // skipped without ever being read. An unread streamed body keeps its request "in flight": the page never goes idle.
    const redirected = html('A')
    Object.defineProperty(redirected, 'redirected', { value: true })
    const notFound = new Response('x', { status: 404, headers: { 'content-type': 'text/html' } })
    const plain = new Response('<div data-shell-owner="A"></div>', { status: 200, headers: { 'content-type': 'text/plain' } })
    const skipped = [redirected, notFound, plain]
    const cancels = skipped.map((r) => vi.spyOn(r.body as ReadableStream, 'cancel'))
    skipped.forEach((r) => fetchMock.mockResolvedValueOnce(r))
    // a guard alone has only two shells now, so give this account the SA forms too: three fetches are needed to skip three kinds
    m.identity = identity('A', { roles: ['guard', 'sa'] })
    await warmColdOpenShells()
    for (const cancel of cancels) expect(cancel).toHaveBeenCalled()
  })

  it('F18: 200 HTML without the gate marker (streamed redirect) is not stored', async () => {
    fetchMock.mockResolvedValueOnce(html(null))
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(GUARD_PATHS.length - 1)
    expect(cache.entries.has(origin() + GUARD_PATHS[0])).toBe(false)
  })

  it('marker names another user than the cookie -> not stored', async () => {
    fetchMock.mockResolvedValueOnce(html('B'))
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(GUARD_PATHS.length - 1)
    expect(cache.entries.has(origin() + GUARD_PATHS[0])).toBe(false)
  })

  it.each([
    ['unknown', { kind: 'unknown' }],
    ['signed-out', { kind: 'signed-out' }],
  ] as const)('never runs for %s', async (_n, session) => {
    mockLocalUser(session)
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never runs while latched, or when the identity is another user', async () => {
    markSignedOutLatch('A', null, 'a1')
    expect((await warmColdOpenShells()).stored).toBe(0)
    resetSignedOutLatchForTests()
    m.identity = identity('B')
    expect((await warmColdOpenShells()).stored).toBe(0)
    m.identity = null
    expect((await warmColdOpenShells()).stored).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Review Focus 4: cookie changes to B between request and response -> nothing stored', async () => {
    fetchMock.mockImplementation(async () => {
      mockLocalUser('B')
      return html('A')
    })
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(0)
    expect(res.skipped).toBe('changed')
    expect(cache.entries.size).toBe(0)
    expect(await idbGet('meta', SHELLS_WARMED_META_KEY)).toBeUndefined()
  })

  it('the sign-out latch set mid-flight discards the document too', async () => {
    fetchMock.mockImplementation(async () => {
      markSignedOutLatch('A', null, 'a1')
      return html('A')
    })
    expect((await warmColdOpenShells()).stored).toBe(0)
    expect(cache.entries.size).toBe(0)
  })

  it('going offline mid-flight discards the document', async () => {
    fetchMock.mockImplementation(async () => {
      m.online = false
      return html('A')
    })
    expect((await warmColdOpenShells()).stored).toBe(0)
    expect(cache.entries.size).toBe(0)
  })

  it('quota error swallowed, others still attempted', async () => {
    const failing = origin() + GUARD_PATHS[0]
    cache.putError = (url) => (url === failing ? new DOMException('full', 'QuotaExceededError') : null)
    const res = await warmColdOpenShells()
    expect(res.stored).toBe(GUARD_PATHS.length - 1)
    expect(fetchMock).toHaveBeenCalledTimes(GUARD_PATHS.length)
  })

  it('does not run while offline', async () => {
    m.online = false
    expect(await warmColdOpenShells()).toEqual({ stored: 0, skipped: 'offline' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('skips when the cache already holds 64 entries', async () => {
    for (let i = 0; i < 64; i++) cache.entries.set(`${origin()}/x/${i}`, html('A'))
    expect((await warmColdOpenShells()).skipped).toBe('cache-full')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('blocked site data (caches throws): no fetch, no throw', async () => {
    vi.stubGlobal('caches', { open: async () => { throw new DOMException('denied', 'SecurityError') } })
    expect((await warmColdOpenShells()).skipped).toBe('no-cache-api')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('save-data connection: zero fetches', async () => {
    vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } })
    expect((await warmColdOpenShells()).skipped).toBe('connection')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refresh within 24 h fetches only the missing shells', async () => {
    await idbPut('meta', { key: SHELLS_WARMED_META_KEY, value: Date.now() })
    cache.entries.set(origin() + GUARD_PATHS[0], html('A'))
    await warmColdOpenShells()
    expect(fetchMock).toHaveBeenCalledTimes(GUARD_PATHS.length - 1)
  })
})
