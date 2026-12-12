import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeThumbnail, uploadThumbBestEffort, type ThumbEnv } from './make-thumbnail'
import { THUMB_UPLOAD_TIMEOUT_MS } from './upload-with-token'

const createClient = vi.hoisted(() => vi.fn(() => { throw new Error('the default upload must not run in these tests') }))
vi.mock('@/lib/supabase/client', () => ({ createClient }))

function fakeEnv(opts: { w?: number; h?: number; ctx?: boolean; sizes?: number[]; decodeFails?: boolean } = {}) {
  const { w = 1280, h = 960, ctx = true, sizes = [20_000], decodeFails = false } = opts
  const drawn: number[][] = []
  const made: number[][] = []
  const qualities: number[] = []
  let released = 0
  const env: ThumbEnv = {
    decode: async () => {
      if (decodeFails) throw new Error('decode')
      return { width: w, height: h, source: {}, release: () => { released++ } }
    },
    canvas: (cw, ch) => {
      made.push([cw, ch])
      let i = 0
      return {
        getContext: () => (ctx ? { drawImage: (_s: never, x: number, y: number, dw: number, dh: number) => { drawn.push([x, y, dw, dh]) } } : null),
        toBlob: (cb, type, q) => {
          qualities.push(q as number)
          const size = sizes[Math.min(i++, sizes.length - 1)]
          cb(size === 0 ? null : new Blob([new Uint8Array(size)], { type }))
        },
      }
    },
  }
  return { env, drawn, made, qualities, released: () => released }
}
const photo = () => new File([new Uint8Array(500)], 'p.jpg', { type: 'image/jpeg' })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  createClient.mockClear()
})

describe('makeThumbnail (canvas mocked)', () => {
  it('draws at ~320 px longest side and returns the encoded JPEG', async () => {
    const f = fakeEnv()
    const out = await makeThumbnail(photo(), f.env)
    expect(out).not.toBeNull()
    expect(out!.type).toBe('image/jpeg')
    expect(f.made).toEqual([[320, 240]])
    expect(f.drawn).toEqual([[0, 0, 320, 240]])
    expect(f.qualities).toEqual([0.72])
    expect(f.released()).toBe(1)
  })
  it('retries at a lower quality when the first encode is over ~40 KB, keeping the smaller blob', async () => {
    const f = fakeEnv({ sizes: [60_000, 30_000] })
    const out = await makeThumbnail(photo(), f.env)
    expect(f.qualities).toEqual([0.72, 0.55])
    expect(out!.size).toBe(30_000)
  })
  it('returns null for an empty file, an undecodable image, a canvas without 2d, a refused encode, a 0-size image', async () => {
    expect(await makeThumbnail(new File([], 'e.jpg'), fakeEnv().env)).toBeNull()
    expect(await makeThumbnail(photo(), fakeEnv({ decodeFails: true }).env)).toBeNull()
    expect(await makeThumbnail(photo(), fakeEnv({ ctx: false }).env)).toBeNull()
    expect(await makeThumbnail(photo(), fakeEnv({ sizes: [0] }).env)).toBeNull()
    expect(await makeThumbnail(photo(), fakeEnv({ w: 0, h: 0 }).env)).toBeNull()
  })
})

describe('uploadThumbBestEffort', () => {
  it('uploads <path>.thumb.jpg to the same bucket when the original is a photos object', async () => {
    const upload = vi.fn().mockResolvedValue({ error: null })
    const ok = await uploadThumbBestEffort(photo(), 'photos', 'guard-soundoffs/u1/1-eu1.jpg', { env: fakeEnv().env, upload })
    expect(ok).toBe(true)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(upload.mock.calls[0][0]).toBe('photos')
    expect(upload.mock.calls[0][1]).toBe('guard-soundoffs/u1/1-eu1.jpg.thumb.jpg')
    expect(upload.mock.calls[0][2]).toBeInstanceOf(Blob)
  })
  it('never decodes or uploads for guard-movements/ keys, other buckets, or a non-image', async () => {
    const upload = vi.fn().mockResolvedValue({ error: null })
    const f = fakeEnv()
    expect(await uploadThumbBestEffort(photo(), 'photos', 'guard-movements/s1/u1/m.jpg', { env: f.env, upload })).toBe(false)
    expect(await uploadThumbBestEffort(photo(), 'videos', 'a/b.jpg', { env: f.env, upload })).toBe(false)
    expect(await uploadThumbBestEffort(photo(), 'movement-documents', 'guard-movements/s1/u1/m.jpg', { env: f.env, upload })).toBe(false)
    expect(await uploadThumbBestEffort(new File([new Uint8Array(5)], 'a.pdf', { type: 'application/pdf' }), 'photos', 'a/b.pdf', { env: f.env, upload })).toBe(false)
    expect(upload).not.toHaveBeenCalled()
    expect(f.made).toEqual([])
  })
  it('resolves false (never rejects) when the upload is refused or throws, logging an enum only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await uploadThumbBestEffort(photo(), 'photos', 'a/b.jpg', { env: fakeEnv().env, upload: async () => ({ error: { message: 'secret name a/b.jpg' } }) })).toBe(false)
    expect(await uploadThumbBestEffort(photo(), 'photos', 'a/b.jpg', { env: fakeEnv().env, upload: async () => { throw new Error('network a/b.jpg') } })).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
    for (const call of warn.mock.calls) {
      expect(call[0]).toBe('[photo-thumb] thumbnail not stored')
      expect(call).toHaveLength(2)
      expect(call[1]).toEqual({ surface: 'photo-thumb', kind: 'upload' })
      expect(JSON.stringify(call)).not.toContain('a/b.jpg')
    }
  })
  it('resolves false and logs "decode" when no thumbnail can be made', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const upload = vi.fn()
    expect(await uploadThumbBestEffort(photo(), 'photos', 'a/b.jpg', { env: fakeEnv({ decodeFails: true }).env, upload })).toBe(false)
    expect(upload).not.toHaveBeenCalled()
    expect(warn.mock.calls[0][1]).toEqual({ surface: 'photo-thumb', kind: 'decode' })
  })
})

describe('uploadThumbBestEffort with a resolved token (#1971)', () => {
  const stubEnv = () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://supabase.test')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
  }

  it('sends the thumbnail with the given bearer token over fetch and never touches supabase-js', async () => {
    stubEnv()
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    const ok = await uploadThumbBestEffort(photo(), 'photos', 'guard-soundoffs/u1/1-a.jpg', { env: fakeEnv().env, token: 'tok-123' })
    expect(ok).toBe(true)
    expect(createClient).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://supabase.test/storage/v1/object/photos/guard-soundoffs/u1/1-a.jpg.thumb.jpg')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({ authorization: 'Bearer tok-123', apikey: 'anon-key', 'x-upsert': 'false', 'content-type': 'image/jpeg' })
    expect(init.body).toBeInstanceOf(Blob)
  })

  it('a storage refusal (HTTP 4xx) resolves false and logs "upload" once, without the key', async () => {
    stubEnv()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ message: 'secret a/b.jpg', statusCode: '403' }) }))
    expect(await uploadThumbBestEffort(photo(), 'photos', 'a/b.jpg', { env: fakeEnv().env, token: 'tok' })).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toEqual({ surface: 'photo-thumb', kind: 'upload' })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('a/b.jpg')
  })

  it('a never-settling fetch settles false after the time limit and logs [photo-thumb] once', async () => {
    stubEnv()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => { signal = init.signal as AbortSignal; return new Promise(() => {}) }))
    let result: boolean | undefined
    const pending = uploadThumbBestEffort(photo(), 'photos', 'a/b.jpg', { env: fakeEnv().env, token: 'tok' }).then((r) => { result = r })
    await vi.advanceTimersByTimeAsync(THUMB_UPLOAD_TIMEOUT_MS - 1)
    expect(result).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    await pending
    expect(result).toBe(false)
    expect(signal?.aborted).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe('[photo-thumb] thumbnail not stored')
    expect(createClient).not.toHaveBeenCalled()
  })

  it('without a token it keeps the supabase-js default (no fetch)', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // createClient throws in this file's mock: the default path ran, was caught, and logged once.
    expect(await uploadThumbBestEffort(photo(), 'photos', 'a/b.jpg', { env: fakeEnv().env })).toBe(false)
    expect(createClient).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
