import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getPublicUrl = vi.fn((path: string) => ({
  data: { publicUrl: `https://proj.supabase.co/storage/v1/object/public/photos/${path}` },
}))
// A test can swap getSession (a hung or late session); the default answers at once.
const sessionImpl = vi.hoisted(() => ({ fn: null as null | (() => Promise<unknown>) }))
// The thumbnail seam: the real one decodes on a canvas. Asserted on below (#1971); a bare vi.fn() resolves undefined, which the callers ignore.
const thumb = vi.hoisted(() => ({ uploadThumbBestEffort: vi.fn() }))
vi.mock('@/lib/storage/make-thumbnail', () => thumb)
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession: () => (sessionImpl.fn ? sessionImpl.fn() : Promise.resolve({ data: { session: { access_token: 'tok-123' } } })) },
    storage: { from: () => ({ getPublicUrl }) },
  }),
}))

import { checkLoginActive, uploadWithProgress } from '@/lib/storage/upload-photo-xhr'
import { VIDEO_BAD_TYPE_MESSAGE, VIDEO_TOO_LARGE_MESSAGE } from '@/lib/storage/video-bucket-limits'

class FakeXHR {
  static last: FakeXHR
  static count = 0
  upload = { onprogress: null as null | ((e: ProgressEvent) => void), onload: null as null | (() => void) }
  onload: null | (() => void) = null
  onerror: null | (() => void) = null
  onabort: null | (() => void) = null
  status = 0
  responseText = ''
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: unknown = null
  aborted = 0
  constructor() { FakeXHR.last = this; FakeXHR.count++ }
  open(method: string, url: string) { this.method = method; this.url = url }
  setRequestHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v }
  send(body: unknown) { this.body = body }
  abort() { this.aborted++; this.onabort?.() }
}

beforeEach(() => {
  FakeXHR.count = 0
  sessionImpl.fn = null
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://proj.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key'
  vi.stubGlobal('XMLHttpRequest', FakeXHR as unknown as typeof XMLHttpRequest)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks() })

// The token is now resolved through a time-boxed race (extra microtask hops), so wait for it to settle.
const settle = () => new Promise<void>((r) => setTimeout(r, 0))

function file(name = 'a.jpg', type = 'image/jpeg') {
  return new File([new Uint8Array([1, 2, 3])], name, { type })
}

describe('uploadWithProgress', () => {
  it('POSTs to the bucket object endpoint with auth + apikey headers', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'uir/u1/x.jpg' })
    await settle()
    FakeXHR.last.status = 200
    FakeXHR.last.onload!()
    const res = await p
    expect(FakeXHR.last.method).toBe('POST')
    expect(FakeXHR.last.url).toBe('https://proj.supabase.co/storage/v1/object/photos/uir/u1/x.jpg')
    expect(FakeXHR.last.headers['authorization']).toBe('Bearer tok-123')
    expect(FakeXHR.last.headers['apikey']).toBe('anon-key')
    expect(res).toEqual({ ok: true, url: expect.stringContaining('/public/photos/uir/u1/x.jpg') })
  })

  it('reports progress fractions', async () => {
    const onProgress = vi.fn()
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg', onProgress })
    await settle()
    FakeXHR.last.upload.onprogress!({ lengthComputable: true, loaded: 50, total: 100 } as ProgressEvent)
    expect(onProgress).toHaveBeenLastCalledWith(0.5)
    FakeXHR.last.status = 200; FakeXHR.last.onload!()
    await p
  })

  it('returns ok:false on a non-2xx status (never throws)', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    FakeXHR.last.status = 400; FakeXHR.last.onload!()
    await expect(p).resolves.toEqual({ ok: false, error: expect.stringContaining('400') })
  })

  it('returns ok:false on a transport error', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    FakeXHR.last.onerror!()
    await expect(p).resolves.toMatchObject({ ok: false, network: true })
  })

  it('does not flag an HTTP-status failure as a network failure', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    FakeXHR.last.status = 500; FakeXHR.last.onload!()
    const res = await p
    expect(res).toMatchObject({ ok: false })
    expect(res).not.toHaveProperty('network')
  })

  it("flags storage's row-level-security refusal as denied, and not an expired token's 403 (#724)", async () => {
    const answer = async (message: string) => {
      const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
      await settle()
      FakeXHR.last.status = 400
      FakeXHR.last.responseText = JSON.stringify({ statusCode: '403', error: 'Unauthorized', message })
      FakeXHR.last.onload!()
      return p
    }
    expect(await answer('new row violates row-level security policy')).toMatchObject({ ok: false, denied: true })
    expect(await answer('jwt expired')).not.toHaveProperty('denied')
  })

  it('aborts when the signal fires', async () => {
    const ac = new AbortController()
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg', signal: ac.signal })
    await settle()
    ac.abort()
    await expect(p).resolves.toMatchObject({ ok: false, error: 'Upload cancelled' })
  })

  it('always sends a content-type, derived from the extension when file.type is empty', async () => {
    const p = uploadWithProgress(file('scan.PDF', ''), { bucket: 'photos', path: 'p.pdf' })
    await settle()
    expect(FakeXHR.last.headers['content-type']).toBe('application/pdf')
    FakeXHR.last.status = 200; FakeXHR.last.onload!()
    await p
    const q = uploadWithProgress(file('blob', ''), { bucket: 'photos', path: 'b' })
    await settle()
    expect(FakeXHR.last.headers['content-type']).toBe('application/octet-stream')
    FakeXHR.last.status = 200; FakeXHR.last.onload!()
    await q
  })

  it('refuses a type-less, unrecognised video up front: video message, rejected, no token lookup and no request (#1972)', async () => {
    const before = FakeXHR.count
    const res = await uploadWithProgress(file('VID_0001', ''), { bucket: 'videos', path: 'v/VID_0001' })
    expect(res).toEqual({ ok: false, error: VIDEO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
    expect(FakeXHR.count).toBe(before)
  })

  it('a type-less .mov is still sent, typed video/quicktime', async () => {
    const p = uploadWithProgress(file('a.MOV', ''), { bucket: 'videos', path: 'v/a.mov' })
    await settle()
    expect(FakeXHR.last.headers['content-type']).toBe('video/quicktime')
    FakeXHR.last.status = 200; FakeXHR.last.onload!()
    await expect(p).resolves.toMatchObject({ ok: true })
    expect(thumb.uploadThumbBestEffort).not.toHaveBeenCalled()
  })

  it('a storage refusal on the videos bucket uses the video wording; photos keep the photo wording (#1973)', async () => {
    const p = uploadWithProgress(file('a.mp4', 'video/mp4'), { bucket: 'videos', path: 'v/a.mp4' })
    await settle()
    FakeXHR.last.status = 400
    FakeXHR.last.responseText = '{"statusCode":"413","error":"Payload too large","code":"EntityTooLarge"}'
    FakeXHR.last.onload!()
    await expect(p).resolves.toEqual({ ok: false, error: VIDEO_TOO_LARGE_MESSAGE, rejected: 'too-large' })
    const q = uploadWithProgress(file('a.mp4', 'video/mp4'), { bucket: 'videos', path: 'v/b.mp4' })
    await settle()
    FakeXHR.last.status = 415
    FakeXHR.last.onload!()
    await expect(q).resolves.toEqual({ ok: false, error: VIDEO_BAD_TYPE_MESSAGE, rejected: 'bad-type' })
  })

  it('hands the token it resolved on to the thumbnail upload after a photos success (#1971)', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'uir/u1/x.jpg' })
    await settle()
    FakeXHR.last.status = 200; FakeXHR.last.onload!()
    await p
    expect(thumb.uploadThumbBestEffort).toHaveBeenCalledTimes(1)
    const [, bucket, path, deps] = thumb.uploadThumbBestEffort.mock.calls[0]
    expect([bucket, path, deps]).toEqual(['photos', 'uir/u1/x.jpg', { token: 'tok-123' }])
  })

  it('keeps the file own type when set', async () => {
    const p = uploadWithProgress(file('a.jpg', 'image/png'), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    expect(FakeXHR.last.headers['content-type']).toBe('image/png')
    FakeXHR.last.status = 200; FakeXHR.last.onload!()
    await p
  })

  it('maps the storage HTTP 400 + {statusCode:"413"} to a clear too-large message', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    FakeXHR.last.status = 400
    FakeXHR.last.responseText = '{"statusCode":"413","error":"Payload too large","message":"The object exceeded the maximum allowed size","code":"EntityTooLarge"}'
    FakeXHR.last.onload!()
    await expect(p).resolves.toEqual({ ok: false, error: 'This file is too large (max 10 MB).', rejected: 'too-large' })
  })

  it('maps the storage HTTP 400 + {statusCode:"415"} to a clear file-type message', async () => {
    const p = uploadWithProgress(file('a.txt', 'text/plain'), { bucket: 'photos', path: 'p.txt' })
    await settle()
    FakeXHR.last.status = 400
    FakeXHR.last.responseText = '{"statusCode":"415","error":"invalid_mime_type","message":"mime type text/plain is not supported","code":"InvalidMimeType"}'
    FakeXHR.last.onload!()
    const res = await p
    expect(res).toMatchObject({ ok: false, rejected: 'bad-type' })
    expect((res as { error: string }).error).toContain("isn't allowed")
  })

  it('maps a bare HTTP 413 / 415 the same way', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    FakeXHR.last.status = 413; FakeXHR.last.onload!()
    await expect(p).resolves.toMatchObject({ ok: false, rejected: 'too-large' })
  })

  it('leaves other failures as the connection message (no rejected flag)', async () => {
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg' })
    await settle()
    FakeXHR.last.status = 502; FakeXHR.last.onload!()
    const res = await p
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('502') })
    expect(res).not.toHaveProperty('rejected')
  })
})

// The offline queue aborts an attempt on an account switch / attempt end; the token wait must not outlive that.
// (Stall and session time boxes: upload-photo-xhr.timeouts.test.ts.)
describe('uploadWithProgress — abort during the browser session lookup', () => {
  it('an abort while getSession hangs ends at once with "Upload cancelled", no XHR, no timer left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    sessionImpl.fn = () => new Promise(() => {})
    const ac = new AbortController()
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg', signal: ac.signal })
    await vi.advanceTimersByTimeAsync(0)
    ac.abort()
    await expect(p).resolves.toEqual({ ok: false, error: 'Upload cancelled' })
    expect(FakeXHR.count).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a session that resolves after the signal aborted creates no XHR', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: (v: unknown) => void
    sessionImpl.fn = () => new Promise((r) => { release = r })
    const ac = new AbortController()
    const p = uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg', signal: ac.signal })
    await vi.advanceTimersByTimeAsync(0)
    ac.abort()
    await expect(p).resolves.toEqual({ ok: false, error: 'Upload cancelled' })
    release({ data: { session: { access_token: 'tok-123' } } })
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeXHR.count).toBe(0)
  })

  it('an already-aborted signal starts nothing', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(uploadWithProgress(file(), { bucket: 'photos', path: 'p.jpg', signal: ac.signal })).resolves.toEqual({ ok: false, error: 'Upload cancelled' })
    expect(FakeXHR.count).toBe(0)
  })
})

// #760: the offline queue asks this before it spends a blocked guard's data. Only a plain false may stop an upload, and a
// request that hangs must end: no other deadline covers it, so it would stall the whole queue.
describe('checkLoginActive', () => {
  const signedIn = () => Promise.resolve({ data: { session: { access_token: 'tok-123', user: { id: 'u1' } } } })
  const reply = (status: number, body: string) => Promise.resolve(new Response(body, { status }))

  it.each([
    ['true', () => reply(200, 'true'), 'active'],
    ['false', () => reply(200, 'false'), 'inactive'],
    ['a refused token', () => reply(401, 'false'), 'unknown'],
    ['another body', () => reply(200, '{"message":"x"}'), 'unknown'],
    ['a dead network', () => Promise.reject(new TypeError('Failed to fetch')), 'unknown'],
  ])('answers %s', async (_name, answer, expected) => {
    sessionImpl.fn = signedIn
    const fetchMock = vi.fn((_url: string, _init: RequestInit) => answer())
    vi.stubGlobal('fetch', fetchMock)
    await expect(checkLoginActive({ expectedUserId: 'u1' })).resolves.toBe(expected)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://proj.supabase.co/rest/v1/rpc/is_active_user')
    expect(init).toMatchObject({ method: 'POST', body: '{}', headers: { authorization: 'Bearer tok-123', apikey: 'anon-key' } })
  })

  it('gives up on a request that never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    sessionImpl.fn = signedIn
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })))
    const p = checkLoginActive({ expectedUserId: 'u1' })
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(p).resolves.toBe('unknown')
  })
})
