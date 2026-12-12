import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getSession, addBreadcrumbLazy, reportUploadRecovery } = vi.hoisted(() => ({
  getSession: vi.fn(), addBreadcrumbLazy: vi.fn(), reportUploadRecovery: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession },
    storage: { from: () => ({ getPublicUrl: (p: string) => ({ data: { publicUrl: `https://cdn.test/${p}` } }) }) },
  }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy, getSentryAuthGeneration: () => 0, setSentryUserIdIfUnknown: vi.fn() }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))
const { localSessionExpiresAt } = vi.hoisted(() => ({ localSessionExpiresAt: vi.fn<() => number | null>(() => null) }))
vi.mock('@/lib/offline/session-cookie', () => ({ localSessionExpiresAt }))

import {
  ACCOUNT_CHANGED_MESSAGE, SERVER_TOKEN_TIMEOUT_MS, SESSION_SKIP_WINDOW_MS, SESSION_TIMEOUT_MS, UPLOAD_STALL_MS, uploadWithProgress,
} from '@/lib/storage/upload-photo-xhr'
import { fetchServerToken, resetUploadTokenState, shouldSkipBrowserSession } from '@/lib/storage/upload-token-client'
import { REFRESH_BUDGET_MS, _resetAuthLockHangForTests, getAuthLockHang } from '@/lib/supabase/auth-lock-health'

// Minimal XMLHttpRequest: records headers, lets a test fire the events it cares about.
class FakeXHR {
  static last: FakeXHR | undefined
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  status = 0
  responseText = ''
  headers: Record<string, string> = {}
  open = vi.fn()
  send = vi.fn()
  setRequestHeader = (k: string, v: string) => { this.headers[k.toLowerCase()] = v }
  abort = vi.fn(() => { this.onabort?.() })
  constructor() { FakeXHR.last = this }
}

const fetchMock = vi.fn()
const tokenReply = (token: string, userId = 'u1') =>
  new Response(JSON.stringify({ ok: true, token, userId }), { status: 200, headers: { 'content-type': 'application/json' } })
// A token request that never answers but honours its AbortSignal, like a real fetch.
function hangingFetch() {
  const signals: AbortSignal[] = []
  fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_res, rej) => {
    signals.push(init.signal!)
    init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
  }))
  return signals
}
const tagsReported = () => reportUploadRecovery.mock.calls.map((c) => c[0])
const crumbs = () => addBreadcrumbLazy.mock.calls.map((c) => c[1])

const file = new File([new Uint8Array(10)], 'p.jpg', { type: 'image/jpeg' })
const opts = { bucket: 'photos' as const, path: 'sp/u1/1-a.jpg' }

beforeEach(() => {
  vi.useFakeTimers()
  FakeXHR.last = undefined
  getSession.mockReset()
  addBreadcrumbLazy.mockReset()
  reportUploadRecovery.mockReset()
  fetchMock.mockReset()
  localSessionExpiresAt.mockReturnValue(null)
  resetUploadTokenState()
  _resetAuthLockHangForTests()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('XMLHttpRequest', FakeXHR)
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://sb.test')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('uploadWithProgress slow getSession (offline / token refresh in flight)', () => {
  it('a getSession timeout while offline still takes the server token but is NOT a lock hang (no skip window, no tag)', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-server')
    expect(shouldSkipBrowserSession()).toBe(false)
    expect(getAuthLockHang()).toBe(false)
    expect(tagsReported()).not.toContain('getsession_timeout')
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })
})

// R2-B2: an expired token excuses a slow getSession only for auth-js's refresh budget; the upload still moves on at 8 s.
describe('uploadWithProgress expired token + stuck lock', () => {
  const expire = () => localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) - 600)
  it('takes the server token at the time box, then records the hang once the same getSession passes the refresh budget online', async () => {
    expire()
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-server')
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS - SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(shouldSkipBrowserSession()).toBe(true)
    expect(tagsReported().filter((t) => t === 'getsession_timeout')).toHaveLength(1)
    expect(tagsReported()).not.toContain('getsession_hang_recovered') // still pending: a real hang, not a recovered one
    expect(getSession).toHaveBeenCalledTimes(1)
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })
  it('R3-B1: a refresh that outlives the budget and then succeeds withdraws the hang and the skip window', async () => {
    expire()
    let resolve!: (v: unknown) => void
    getSession.mockReturnValue(new Promise((r) => { resolve = r }))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(shouldSkipBrowserSession()).toBe(true)
    expect(tagsReported()).not.toContain('getsession_hang_recovered')
    resolve({ data: { session: { access_token: 'late' } } })
    await vi.advanceTimersByTimeAsync(0)
    expect(tagsReported()).toContain('getsession_hang_recovered')
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })
  it('R4-F1: a plain timeout (token not due) is withdrawn too when the same getSession settles later', async () => {
    let resolve!: (v: unknown) => void
    getSession.mockReturnValue(new Promise((r) => { resolve = r }))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(shouldSkipBrowserSession()).toBe(true)
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
    expect(tagsReported()).not.toContain('getsession_hang_recovered')
    resolve({ data: { session: null } }) // a slow in-tab lock holder let go: the lock was never stuck
    await vi.advanceTimersByTimeAsync(0)
    expect(tagsReported()).toContain('getsession_hang_recovered')
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
  })
  it('no hang when that getSession settles inside the budget', async () => {
    expire()
    let resolve!: (v: unknown) => void
    getSession.mockReturnValue(new Promise((r) => { resolve = r }))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    resolve({ data: { session: { access_token: 'late' } } })
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true }) // done before the 60 s stall timer
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
    expect(getAuthLockHang()).toBe(false)
    expect(tagsReported()).not.toContain('getsession_timeout')
  })
  it('no hang when the phone goes offline before the budget ends', async () => {
    expire()
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    vi.stubGlobal('navigator', { onLine: false })
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true }) // done before the 60 s stall timer
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS * 2)
    expect(getAuthLockHang()).toBe(false)
    expect(shouldSkipBrowserSession()).toBe(false)
  })
})

describe('uploadWithProgress token', () => {
  it('uses the session token when getSession answers', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 'tok-browser' } } })
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-browser')
    expect(fetchMock).not.toHaveBeenCalled()
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toEqual({ ok: true, url: 'https://cdn.test/sp/u1/1-a.jpg' })
  })

  it('keeps NO_SESSION when getSession answers with no session (signed out)', async () => {
    getSession.mockResolvedValue({ data: { session: null } })
    await expect(uploadWithProgress(file, opts)).resolves.toEqual({ ok: false, error: 'NO_SESSION' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(FakeXHR.last).toBeUndefined()
  })

  it('getSession never resolves -> asks the server route (POST, no-store, manual redirect) and uploads with it', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/storage/upload-token')
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' })
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-server')
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })

  it('getSession throwing also falls back to the server token', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-server')
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })

  it('both hang -> retryable SESSION_TIMEOUT-style error, no XHR started', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    hangingFetch()
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS + SERVER_TOKEN_TIMEOUT_MS)
    const res = await p
    expect(res).toMatchObject({ ok: false, sessionTimeout: true })
    expect(res.ok === false && res.error).not.toBe('NO_SESSION')
    expect(res.ok === false && res.error).not.toBe('Upload cancelled')
    expect(FakeXHR.last).toBeUndefined()
  })

  it('a hung token request is ABORTED on timeout (not just abandoned)', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    const signals = hangingFetch()
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(signals).toHaveLength(1)
    expect(signals[0].aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(SERVER_TOKEN_TIMEOUT_MS)
    expect(signals[0].aborted).toBe(true)
    await expect(p).resolves.toMatchObject({ ok: false, sessionTimeout: true })
  })

  it('aborting opts.signal cancels the in-flight token request and reports a cancel', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    const signals = hangingFetch()
    const ac = new AbortController()
    const p = uploadWithProgress(file, { ...opts, signal: ac.signal })
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(signals[0].aborted).toBe(false)
    ac.abort()
    expect(signals[0].aborted).toBe(true)
    await expect(p).resolves.toEqual({ ok: false, error: 'Upload cancelled' })
    expect(FakeXHR.last).toBeUndefined()
  })

  it('server answers ok:false after getSession hangs -> same retryable error', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 401, headers: { 'content-type': 'application/json' } }))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    await expect(p).resolves.toMatchObject({ ok: false, sessionTimeout: true })
  })

  it('a redirect reply (middleware sending a signed-out caller to /login) counts as failure', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue({ type: 'opaqueredirect', ok: false, status: 0, json: async () => ({ ok: true, token: 'nope' }) })
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    await expect(p).resolves.toMatchObject({ ok: false, sessionTimeout: true })
    expect(FakeXHR.last).toBeUndefined()
  })

  it('a 200 non-JSON reply (e.g. a login page) counts as failure', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    await expect(p).resolves.toMatchObject({ ok: false, sessionTimeout: true })
    expect(FakeXHR.last).toBeUndefined()
  })
})

describe('uploadWithProgress token: single flight and the skip window', () => {
  it('concurrent callers share ONE token request, each still getting the token', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const instances: FakeXHR[] = []
    const Orig = FakeXHR
    vi.stubGlobal('XMLHttpRequest', class extends Orig { constructor() { super(); instances.push(this) } })
    const ps = [1, 2, 3].map(() => uploadWithProgress(file, opts))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(instances).toHaveLength(3)
    for (const x of instances) { expect(x.headers.authorization).toBe('Bearer tok-server'); x.status = 200; x.onload!() }
    for (const r of await Promise.all(ps)) expect(r).toMatchObject({ ok: true })
  })

  it('keeps no long-lived cache: a call after the first settled asks the server again', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValueOnce(tokenReply('tok-a')).mockResolvedValueOnce(tokenReply('tok-b'))
    const p1 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-a')
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p1
    const p2 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-b')
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p2
  })

  it('one caller aborting does not cancel the request another caller still waits on', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    const signals = hangingFetch()
    const ac = new AbortController()
    const p1 = uploadWithProgress(file, { ...opts, signal: ac.signal })
    const p2 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    ac.abort()
    expect(signals[0].aborted).toBe(false)
    await expect(p1).resolves.toEqual({ ok: false, error: 'Upload cancelled' })
    await vi.advanceTimersByTimeAsync(SERVER_TOKEN_TIMEOUT_MS)
    expect(signals[0].aborted).toBe(true)
    await expect(p2).resolves.toMatchObject({ ok: false, sessionTimeout: true })
  })

  it('after a getSession TIMEOUT the next call inside the window skips getSession; after the window it tries again', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockImplementation(async () => tokenReply('tok-server'))
    const p1 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(getSession).toHaveBeenCalledTimes(1)
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p1

    const p2 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession).toHaveBeenCalledTimes(1) // skipped: straight to the server token
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-server')
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p2

    await vi.advanceTimersByTimeAsync(SESSION_SKIP_WINDOW_MS)
    getSession.mockResolvedValue({ data: { session: { access_token: 'tok-browser' } } })
    const p3 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession).toHaveBeenCalledTimes(2)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-browser')
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p3
  })

  it('a getSession THROW does not open the skip window', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockImplementation(async () => tokenReply('tok-server'))
    const p1 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p1
    const p2 = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession).toHaveBeenCalledTimes(2)
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p2
  })
})

describe('uploadWithProgress token: shared-phone account guard (expectedUserId)', () => {
  it('callers expecting DIFFERENT users never share a request: two fetches, each gets its own token', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockImplementation(async () => tokenReply('tok-x', 'u1'))
    fetchMock.mockResolvedValueOnce(tokenReply('tok-u1', 'u1')).mockResolvedValueOnce(tokenReply('tok-u2', 'u2'))
    const instances: FakeXHR[] = []
    const Orig = FakeXHR
    vi.stubGlobal('XMLHttpRequest', class extends Orig { constructor() { super(); instances.push(this) } })
    const p1 = uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    const p2 = uploadWithProgress(file, { ...opts, expectedUserId: 'u2' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(instances.map((x) => x.headers.authorization).sort()).toEqual(['Bearer tok-u1', 'Bearer tok-u2'])
    for (const x of instances) { x.status = 200; x.onload!() }
    await Promise.all([p1, p2])
  })

  it('callers expecting the SAME user still share one request', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValue(tokenReply('tok-u1', 'u1'))
    const ps = [1, 2].map(() => uploadWithProgress(file, { ...opts, expectedUserId: 'u1' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!()
    await vi.advanceTimersByTimeAsync(0)
  })

  it('a token whose userId is not the expected one is a failure: no XHR, breadcrumb server:user-mismatch, token never used', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValue(tokenReply('tok-other-user', 'u2'))
    const res = await uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    expect(res).toMatchObject({ ok: false, accountMismatch: true, error: ACCOUNT_CHANGED_MESSAGE })
    expect(res).not.toHaveProperty('sessionTimeout')
    expect(FakeXHR.last).toBeUndefined()
    expect(crumbs()).toEqual(['getsession:threw', 'server:user-mismatch'])
    expect(tagsReported()).toEqual(['getsession_threw', 'user_mismatch'])
  })

  it('a reply with no userId is a mismatch when one is expected', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, token: 't' }), { status: 200, headers: { 'content-type': 'application/json' } }))
    await expect(uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })).resolves.toMatchObject({ ok: false, accountMismatch: true })
    expect(FakeXHR.last).toBeUndefined()
  })

  it('without expectedUserId the reply is accepted as before', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockResolvedValue(tokenReply('tok-any', 'u9'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-any')
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p
  })
})

describe('uploadWithProgress token: fast-path account check (browser session vs expectedUserId)', () => {
  const sessionOf = (id: string) => ({ data: { session: { access_token: `tok-${id}`, user: { id } } } })

  it('a browser session for a different account is refused: no XHR, no server fallback, breadcrumb + tag reported', async () => {
    getSession.mockResolvedValue(sessionOf('u2'))
    const res = await uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    expect(res).toEqual({ ok: false, error: ACCOUNT_CHANGED_MESSAGE, accountMismatch: true })
    expect(FakeXHR.last).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(crumbs()).toEqual(['getsession:user-mismatch'])
    expect(tagsReported()).toEqual(['session_user_mismatch'])
  })

  it('a mismatch is never the NO_SESSION fallback signal and does not open the skip window', async () => {
    getSession.mockResolvedValue(sessionOf('u2'))
    const res = await uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    expect(res.ok === false && res.error).not.toBe('NO_SESSION')
    getSession.mockResolvedValue(sessionOf('u1'))
    const p = uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-u1') // getSession still consulted
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p
  })

  it('a matching session proceeds on the fast path (no server call, no mismatch report)', async () => {
    getSession.mockResolvedValue(sessionOf('u1'))
    const p = uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-u1')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tagsReported()).toEqual([])
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })

  it('without expectedUserId any session is used as before (ClientLogoUpload path)', async () => {
    getSession.mockResolvedValue(sessionOf('u9'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.last!.headers.authorization).toBe('Bearer tok-u9')
    expect(tagsReported()).toEqual([])
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p
  })

  it('a session whose user id cannot be read is refused when one is expected', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 'tok-x' } } })
    await expect(uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })).resolves.toMatchObject({ ok: false, accountMismatch: true })
    expect(FakeXHR.last).toBeUndefined()
  })
})

describe('uploadWithProgress breadcrumbs (constant messages only)', () => {
  it('getSession timed out + server token ok', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(tokenReply('tok-secret'))
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'getsession:timeout')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'server:ok')
    expect(tagsReported()).toEqual(['getsession_timeout', 'server_ok'])
    expect(JSON.stringify(addBreadcrumbLazy.mock.calls)).not.toContain('tok-secret')
  })

  it('getSession threw (distinct from timed out) + server token failed', async () => {
    getSession.mockRejectedValue(new Error('Lock stolen for user@example.test'))
    fetchMock.mockResolvedValue(new Response('{"ok":false}', { status: 401, headers: { 'content-type': 'application/json' } }))
    await uploadWithProgress(file, opts)
    expect(crumbs()).toEqual(['getsession:threw', 'server:failed'])
    expect(tagsReported()).toEqual(['getsession_threw', 'server_failed'])
    expect(JSON.stringify(addBreadcrumbLazy.mock.calls)).not.toContain('example.test')
  })

  // EWIAPP-3H: fetch itself throwing means "never got an answer", not a server refusal, so it is tagged apart from server_failed. The
  // device's own navigator.onLine splits it: false -> server_offline, otherwise server_unreachable (the number that exposes a host outage).
  // The result callers see stays the same retryable failure for both.
  it('fetch throws while navigator.onLine is false -> server:offline / server_offline, same public failure as a refusal', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(uploadWithProgress(file, opts)).resolves.toMatchObject({ ok: false, sessionTimeout: true })
    expect(crumbs()).toEqual(['getsession:threw', 'server:offline'])
    expect(tagsReported()).toEqual(['getsession_threw', 'server_offline'])
  })

  it('fetch throws while navigator.onLine is true -> server:unreachable / server_unreachable, same public failure', async () => {
    vi.stubGlobal('navigator', { onLine: true })
    getSession.mockRejectedValue(new Error('Lock stolen'))
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(uploadWithProgress(file, opts)).resolves.toMatchObject({ ok: false, sessionTimeout: true })
    expect(crumbs()).toEqual(['getsession:threw', 'server:unreachable'])
    expect(tagsReported()).toEqual(['getsession_threw', 'server_unreachable'])
  })

  it('both no-response outcomes resolve to the same public failed result for fetchServerToken callers', async () => {
    for (const onLine of [false, true]) {
      vi.stubGlobal('navigator', { onLine })
      resetUploadTokenState()
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
      await expect(fetchServerToken()).resolves.toBe('failed')
    }
  })

  it('our own timeout stays server_timeout whether the aborted fetch looked offline or unreachable', async () => {
    for (const onLine of [false, true]) {
      vi.stubGlobal('navigator', { onLine })
      addBreadcrumbLazy.mockClear(); reportUploadRecovery.mockClear(); resetUploadTokenState()
      getSession.mockRejectedValue(new Error('x'))
      hangingFetch()
      const p = uploadWithProgress(file, opts)
      await vi.advanceTimersByTimeAsync(SERVER_TOKEN_TIMEOUT_MS)
      await p
      expect(crumbs()).toEqual(['getsession:threw', 'server:timeout'])
      expect(tagsReported()).toEqual(['getsession_threw', 'server_timeout'])
    }
  })

  it('a refusal stays server_failed: non-OK, redirect, non-JSON body and a body with no token', async () => {
    const replies: Array<() => unknown> = [
      () => new Response('{"ok":false}', { status: 500, headers: { 'content-type': 'application/json' } }),
      () => ({ type: 'opaqueredirect', ok: false, status: 0, json: async () => ({}) }),
      () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    ]
    for (const reply of replies) {
      addBreadcrumbLazy.mockClear(); reportUploadRecovery.mockClear(); resetUploadTokenState()
      getSession.mockRejectedValue(new Error('Lock stolen'))
      fetchMock.mockResolvedValue(reply())
      await uploadWithProgress(file, opts)
      expect(crumbs()).toEqual(['getsession:threw', 'server:failed'])
      expect(tagsReported()).toEqual(['getsession_threw', 'server_failed'])
    }
  })

  it('server token timed out', async () => {
    getSession.mockRejectedValue(new Error('x'))
    hangingFetch()
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(SERVER_TOKEN_TIMEOUT_MS)
    await p
    expect(crumbs()).toEqual(['getsession:threw', 'server:timeout'])
    expect(tagsReported()).toEqual(['getsession_threw', 'server_timeout'])
  })

  it('upload stalled', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't' } } })
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS)
    await p
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.stall', 'xhr:stalled')
    expect(tagsReported()).toEqual(['xhr_stalled'])
  })

  it('a healthy upload leaves no breadcrumb', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't' } } })
    const p = uploadWithProgress(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    FakeXHR.last!.status = 200; FakeXHR.last!.onload!(); await p
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(reportUploadRecovery).not.toHaveBeenCalled()
  })
})

describe('uploadWithProgress stall watchdog', () => {
  async function start() {
    getSession.mockResolvedValue({ data: { session: { access_token: 't' } } })
    const onProgress = vi.fn()
    const p = uploadWithProgress(file, { ...opts, onProgress })
    await vi.advanceTimersByTimeAsync(0)
    return { p, xhr: FakeXHR.last!, onProgress }
  }

  it('aborts and reports a stalled error (not "Upload cancelled") after the stall window of silence', async () => {
    const { p, xhr } = await start()
    await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS)
    expect(xhr.abort).toHaveBeenCalledTimes(1)
    const res = await p
    expect(res).toMatchObject({ ok: false, stalled: true })
    expect(res.ok === false && res.error).not.toBe('Upload cancelled')
  })

  it('progress events keep it alive, then silence stalls it', async () => {
    const { p, xhr, onProgress } = await start()
    await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS - 1000)
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 5, total: 10 })
    await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS - 1000)
    expect(xhr.abort).not.toHaveBeenCalled()
    expect(onProgress).toHaveBeenCalledWith(0.5)
    await vi.advanceTimersByTimeAsync(1000)
    expect(xhr.abort).toHaveBeenCalledTimes(1)
    await expect(p).resolves.toMatchObject({ ok: false, stalled: true })
  })

  it('a user cancel stays "Upload cancelled" and is not marked stalled', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't' } } })
    const ac = new AbortController()
    const p = uploadWithProgress(file, { ...opts, signal: ac.signal })
    await vi.advanceTimersByTimeAsync(0)
    ac.abort()
    await expect(p).resolves.toEqual({ ok: false, error: 'Upload cancelled' })
  })

  it('clears the timer once settled (no late abort after success)', async () => {
    const { p, xhr } = await start()
    xhr.status = 200
    xhr.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS * 2)
    expect(xhr.abort).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

// #2206: the recovery events carry the account the upload is for (the auth listener never fires while the lock is hung).
describe('uploadWithProgress passes the account to the recovery reports', () => {
  it('a getSession timeout is reported with expectedUserId', async () => {
    getSession.mockReturnValue(new Promise(() => {}))
    fetchMock.mockResolvedValue(tokenReply('tok-server'))
    const p = uploadWithProgress(file, { ...opts, expectedUserId: 'u1' })
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS)
    expect(reportUploadRecovery).toHaveBeenCalledWith('getsession_timeout', 'u1')
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_ok', 'u1')
    FakeXHR.last!.status = 200
    FakeXHR.last!.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
  })
})
