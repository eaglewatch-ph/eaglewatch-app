import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const upload = vi.fn(async (..._a: unknown[]) => ({ error: null as null | { message: string; status?: number; statusCode?: string } }))
const buckets: string[] = []
const getSession = vi.fn()
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession },
    storage: { from: (b: string) => { buckets.push(b); return { upload, getPublicUrl: (p: string) => ({ data: { publicUrl: `https://${b}.test/${p}` } }) } } },
  }),
}))

const { noteSessionTimedOut, reportUploadRecovery, addBreadcrumbLazy } = vi.hoisted(() => ({
  noteSessionTimedOut: vi.fn(), reportUploadRecovery: vi.fn(), addBreadcrumbLazy: vi.fn(),
}))
vi.mock('@/lib/storage/upload-token-client', () => ({
  noteSessionTimedOut, shouldSkipBrowserSession: () => false, fetchServerToken: vi.fn(),
  SERVER_TOKEN_TIMEOUT_MS: 15_000, SESSION_SKIP_WINDOW_MS: 60_000,
}))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy }))
const { localSessionExpiresAt } = vi.hoisted(() => ({ localSessionExpiresAt: vi.fn<() => number | null>(() => null) }))
vi.mock('@/lib/offline/session-cookie', () => ({ localSessionExpiresAt }))

import { uploadPhotoDirect } from '@/lib/storage/upload-photo'
import { REFRESH_BUDGET_MS, _resetAuthLockHangForTests, getAuthLockHang, getAuthLockHangSource } from '@/lib/supabase/auth-lock-health'
import { PHOTO_BAD_TYPE_MESSAGE, PHOTO_TOO_LARGE_MESSAGE } from '@/lib/storage/photo-bucket-limits'
import { VIDEO_BAD_TYPE_MESSAGE } from '@/lib/storage/video-bucket-limits'

beforeEach(() => {
  upload.mockClear(); getSession.mockReset(); buckets.length = 0
  localSessionExpiresAt.mockReturnValue(null)
  noteSessionTimedOut.mockClear(); reportUploadRecovery.mockClear(); addBreadcrumbLazy.mockClear(); _resetAuthLockHangForTests()
})
const f = (name: string, type: string) => new File([new Uint8Array([1])], name, { type })
const sentType = () => (upload.mock.calls[0][2] as { contentType: string }).contentType

describe('uploadPhotoDirect content type', () => {
  it('uses the file type when set', async () => {
    await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')
    expect(sentType()).toBe('image/png')
  })
  it('derives the type from the extension when empty', async () => {
    await uploadPhotoDirect(f('letter.pdf', ''), 'u1', 'guard-requests/letter')
    expect(sentType()).toBe('application/pdf')
  })
  it('keeps the historic image/jpeg default when nothing says otherwise', async () => {
    await uploadPhotoDirect(f('mystery', ''), 'u1', 'uir')
    expect(sentType()).toBe('image/jpeg')
  })
})

describe('uploadPhotoDirect bucket routing', () => {
  it('defaults to the photos bucket (upload and public URL)', async () => {
    const res = await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')
    expect(new Set(buckets)).toEqual(new Set(['photos']))
    expect(res).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/photos\.test\/uir\/u1\//) })
  })
  it('the videos bucket is used for both the upload and the public URL', async () => {
    const res = await uploadPhotoDirect(f('clip.mp4', 'video/mp4'), 'u1', 'incidents/video', 'videos')
    expect(new Set(buckets)).toEqual(new Set(['videos']))
    expect(res).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/videos\.test\/incidents\/video\/u1\//) })
    expect(sentType()).toBe('video/mp4')
  })
  it('a type-less video takes its type from the name, never image/jpeg', async () => {
    await uploadPhotoDirect(f('clip.mov', ''), 'u1', 'incidents/video', 'videos')
    expect(sentType()).toBe('video/quicktime')
  })
  it('a type-less video with an unknown extension is refused (no video/mp4 guess, no request) (#1972)', async () => {
    const res = await uploadPhotoDirect(f('clip', ''), 'u1', 'incidents/video', 'videos')
    expect(res).toEqual({ ok: false, error: VIDEO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
    expect(upload).not.toHaveBeenCalled()
  })
  it('video errors say video, not photo', async () => {
    upload.mockRejectedValueOnce(new Error('network error'))
    const res = await uploadPhotoDirect(f('clip.mp4', 'video/mp4'), 'u1', 'incidents/video', 'videos')
    expect(res.ok === false && res.error).toMatch(/video/i)
    expect(res.ok === false && res.error).not.toMatch(/photo/i)
  })
  it('photo errors still say photo', async () => {
    upload.mockRejectedValueOnce(new Error('network error'))
    const res = await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')
    expect(res.ok === false && res.error).toMatch(/the photo/)
  })
})

describe('uploadPhotoDirect storage rejections', () => {
  it('maps a 413 StorageApiError to the clear too-large message', async () => {
    upload.mockResolvedValueOnce({ error: { message: 'The object exceeded the maximum allowed size', status: 400, statusCode: '413' } })
    const res = await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')
    expect(res).toEqual({ ok: false, error: PHOTO_TOO_LARGE_MESSAGE, rejected: 'too-large' })
  })
  it('maps a 415 StorageApiError to the clear bad-type message', async () => {
    upload.mockResolvedValueOnce({ error: { message: 'mime type text/plain is not supported', status: 400, statusCode: '415' } })
    const res = await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')
    expect(res).toEqual({ ok: false, error: PHOTO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
  })
  it('recognises the rejection from the message alone', async () => {
    upload.mockResolvedValueOnce({ error: { message: 'mime type image/svg+xml is not supported' } })
    expect(await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')).toEqual({ ok: false, error: PHOTO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
  })
  it('passes any other storage error through unchanged', async () => {
    upload.mockResolvedValueOnce({ error: { message: 'Bucket not found', status: 404, statusCode: '404' } })
    expect(await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir')).toEqual({ ok: false, error: 'Bucket not found' })
  })
})

// The NO_SESSION fallback (useEagerUploads) passes the uploader's id: supabase-js storage fetches its own token, so
// the helper re-checks the browser session's user before it uploads (a sign-in as someone else mid-way never writes).
describe('uploadPhotoDirect expectedUserId', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://sb.test')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })
  const img = () => f('a.png', 'image/png')
  it('uploads when the signed-in user is the expected one', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't', user: { id: 'u1' } } } })
    const res = await uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')
    expect(res).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/photos\.test\/uir\/u1\//) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  // R2-B1: supabase-js storage.upload would run its OWN (un-time-boxed) getSession, so a session switched in between
  // could send another account's token. The checked session's token is the one sent.
  it('uploads with the VALIDATED access token, never a second session read (account switch in between)', async () => {
    getSession
      .mockResolvedValueOnce({ data: { session: { access_token: 'tok-a', user: { id: 'u1' } } } })
      .mockResolvedValue({ data: { session: { access_token: 'tok-b', user: { id: 'u2' } } } })
    const res = await uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir', 'videos', 'u1')
    expect(res.ok).toBe(true)
    expect(upload).not.toHaveBeenCalled() // not through supabase-js storage
    expect(getSession).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }]
    expect(url).toMatch(/^https:\/\/sb\.test\/storage\/v1\/object\/videos\/uir\/u1\/[^/]+\.png$/)
    expect(init).toMatchObject({ method: 'POST' })
    expect(init.headers).toMatchObject({ authorization: 'Bearer tok-a', apikey: 'anon-key', 'x-upsert': 'false', 'content-type': 'image/png' })
  })
  it('classifies a storage rejection from the HTTP reply (too large / bad type) like the supabase-js path', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't', user: { id: 'u1' } } } })
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ statusCode: '413', error: 'Payload too large', message: 'The object exceeded the maximum allowed size' }), { status: 400 }))
    expect(await uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')).toEqual({ ok: false, error: PHOTO_TOO_LARGE_MESSAGE, rejected: 'too-large' })
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ statusCode: '415', error: 'invalid_mime_type', message: 'mime type text/plain is not supported' }), { status: 400 }))
    expect(await uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')).toEqual({ ok: false, error: PHOTO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
  })
  it('passes any other storage error message through, and a body-less failure gets a plain message', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't', user: { id: 'u1' } } } })
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' }), { status: 404 }))
    expect(await uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')).toEqual({ ok: false, error: 'Bucket not found' })
    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }))
    const res = await uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('502') })
  })
  it('a transport drop never throws: the friendly photo / video message', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't', user: { id: 'u1' } } } })
    fetchMock.mockRejectedValueOnce(new TypeError('network error'))
    const res = await uploadPhotoDirect(f('clip.mp4', 'video/mp4'), 'u1', 'uir', 'videos', 'u1')
    expect(res.ok === false && res.error).toBe('Uploading the video failed — check your connection and try again.')
  })
  it('refuses a different account: accountMismatch, nothing uploaded', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 't', user: { id: 'u2' } } } })
    const res = await uploadPhotoDirect(img(), 'u1', 'uir', 'videos', 'u1')
    expect(res).toMatchObject({ ok: false, accountMismatch: true })
    expect(upload).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('refuses when nobody is signed in, without uploading', async () => {
    getSession.mockResolvedValue({ data: { session: null } })
    const res = await uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')
    expect(res.ok).toBe(false)
    expect(res.ok === false && res.accountMismatch).toBeUndefined()
    expect(upload).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('refuses on a getSession timeout (sessionTimeout), without uploading', async () => {
    vi.useFakeTimers()
    getSession.mockReturnValue(new Promise(() => {}))
    const p = uploadPhotoDirect(img(), 'u1', 'uir', 'photos', 'u1')
    await vi.advanceTimersByTimeAsync(10_000)
    const res = await p
    expect(res).toMatchObject({ ok: false, sessionTimeout: true })
    expect(upload).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    // R2-F1: a real hang is recorded like every sibling (skip window, banner state, tag)
    expect(noteSessionTimedOut).toHaveBeenCalledTimes(1)
    expect(getAuthLockHang()).toBe(true)
    expect(getAuthLockHangSource()).toBe('upload')
    expect(reportUploadRecovery).toHaveBeenCalledWith('getsession_timeout', 'u1')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.token', 'fallback:getsession-timeout')
  })
  it('without expectedUserId the helper does not look at the session (other callers unchanged)', async () => {
    const res = await uploadPhotoDirect(img(), 'u1', 'uir')
    expect(res.ok).toBe(true)
    expect(getSession).not.toHaveBeenCalled()
  })
})

// R2-B2 through the fallback: an expired token + stuck lock fails at the time box (unrecorded), and the hang is recorded once
// the same getSession is still pending online past auth-js's refresh budget.
describe('uploadPhotoDirect expectedUserId with an expired token', () => {
  afterEach(() => { vi.useRealTimers() })
  it("'slow' at the time box is not recorded; the late hang is, once", async () => {
    vi.useFakeTimers()
    localSessionExpiresAt.mockReturnValue(Math.floor(Date.now() / 1000) - 600)
    getSession.mockReturnValue(new Promise(() => {}))
    const p = uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir', 'photos', 'u1')
    await vi.advanceTimersByTimeAsync(8_000)
    expect(await p).toMatchObject({ ok: false, sessionTimeout: true })
    expect(getAuthLockHang()).toBe(false)
    expect(noteSessionTimedOut).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS)
    expect(getAuthLockHang()).toBe(true)
    expect(noteSessionTimedOut).toHaveBeenCalledTimes(1)
    expect(reportUploadRecovery.mock.calls.filter((c) => c[0] === 'getsession_timeout')).toHaveLength(1)
  })
})

describe('uploadPhotoDirect expectedUserId while offline', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  it('a getSession timeout while offline is a sessionTimeout failure, nothing uploaded', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { onLine: false })
    getSession.mockReturnValue(new Promise(() => {}))
    const p = uploadPhotoDirect(f('a.png', 'image/png'), 'u1', 'uir', 'photos', 'u1')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await p).toMatchObject({ ok: false, sessionTimeout: true })
    expect(upload).not.toHaveBeenCalled()
    // offline is not evidence of a stuck lock: nothing recorded
    expect(noteSessionTimedOut).not.toHaveBeenCalled()
    expect(getAuthLockHang()).toBe(false)
    expect(reportUploadRecovery).not.toHaveBeenCalled()
  })
})
