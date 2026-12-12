import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import path from 'path'
import sharp from 'sharp'
import {
  classifyDdoImageRef, resolveBundledImagePath, ddoImageDataUrl, fetchOwnStorageImage, flattenToJpegDataUrl,
  ImageTooLargeError, MAX_REMOTE_IMAGE_BYTES,
} from '@/lib/ddo/pdf/images'

describe('classifyDdoImageRef', () => {
  it('empty / whitespace → empty', () => {
    expect(classifyDdoImageRef('')).toBe('empty')
    expect(classifyDdoImageRef('   ')).toBe('empty')
  })
  it('data: URL → data', () => {
    expect(classifyDdoImageRef('data:image/png;base64,AAAA')).toBe('data')
  })
  it('http(s) URL → remote', () => {
    expect(classifyDdoImageRef('https://x.supabase.co/storage/v1/object/public/a.png')).toBe('remote')
    expect(classifyDdoImageRef('http://example.com/a.png')).toBe('remote')
  })
  it('bundled public-relative path → bundled', () => {
    expect(classifyDdoImageRef('/ddo/sample-signature.png')).toBe('bundled')
    expect(classifyDdoImageRef('ddo/banner.png')).toBe('bundled')
  })
})

describe('resolveBundledImagePath — stays inside public/, images only', () => {
  const cwd = '/app'
  it('resolves bundled refs', () => {
    expect(resolveBundledImagePath('/ddo/sample-signature.png', cwd)).toBe(path.resolve('/app/public/ddo/sample-signature.png'))
    expect(resolveBundledImagePath('signatures/sample.png', cwd)).toBe(path.resolve('/app/public/signatures/sample.png'))
  })
  it.each([
    ['dot-dot to the env file', '../.env.local'],
    ['dot-dot with an image extension', '../../etc/x.png'],
    ['nested climb', '/ddo/../../package.json'],
    ['a non-image file in public', '/manifest.json'],
    ['public/ itself', '/'],
    ['a NUL byte', '/ddo/a.png\0.txt'],
  ])('refuses %s', (_l, ref) => expect(resolveBundledImagePath(ref, cwd)).toBeNull())
})

describe('ddoImageDataUrl — remote refs only from own storage (SSRF)', () => {
  const OWN = 'https://abcd.supabase.co'
  let fetchSpy: ReturnType<typeof vi.fn>
  let n = 0
  const uniq = () => `?v=${++n}` // the resolver memoizes by ref

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', OWN)
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  const jpegResponse = async (headers: Record<string, string> = {}) =>
    new Response(new Uint8Array(await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } }).jpeg().toBuffer()), { headers })

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'https://evil.example/a.jpg',
    'https://abcd.supabase.co/rest/v1/employees',
  ])('never fetches %s', async (u) => {
    expect(await ddoImageDataUrl(u + uniq())).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('fetches an own-storage photo without following redirects and flattens it to JPEG', async () => {
    fetchSpy.mockResolvedValue(await jpegResponse())
    const out = await ddoImageDataUrl(`${OWN}/storage/v1/object/public/photos/u1/a.jpg${uniq()}`)
    expect(out).toMatch(/^data:image\/jpeg;base64,/)
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
    expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal) // bounded time
  })

  it('refuses a body over the size cap (declared)', async () => {
    fetchSpy.mockResolvedValue(await jpegResponse({ 'content-length': String(MAX_REMOTE_IMAGE_BYTES + 1) }))
    expect(await ddoImageDataUrl(`${OWN}/storage/v1/object/public/photos/big.jpg${uniq()}`)).toBeNull()
  })

  it('refuses a body over the size cap (streamed, no length header)', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (sent++ > 16) c.close(); else c.enqueue(chunk) },
    })
    fetchSpy.mockResolvedValue(new Response(body))
    expect(await ddoImageDataUrl(`${OWN}/storage/v1/object/public/photos/stream.jpg${uniq()}`)).toBeNull()
  })

  it('still resolves the bundled letterhead banner, and refuses a path out of public/', async () => {
    expect(await ddoImageDataUrl('/ddo/banner.png')).toMatch(/^data:image\/jpeg;base64,/)
    expect(await ddoImageDataUrl('../package.json')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('fetchOwnStorageImage — the size cap is a parameter', () => {
  const URL_ = 'https://abcd.supabase.co/storage/v1/object/public/photos/u1/a.jpg'
  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  /** A body of `chunks` x 1 KiB with no content-length header. */
  const streamed = (chunks: number) => {
    let sent = 0
    return new Response(new ReadableStream<Uint8Array>({
      pull(c) { if (sent++ >= chunks) c.close(); else c.enqueue(new Uint8Array(1024)) },
    }))
  }

  it('defaults to the 15 MB remote-photo cap', async () => {
    expect(MAX_REMOTE_IMAGE_BYTES).toBe(15 * 1024 * 1024)
    // 3 MB: over the 2 MB signature cap, well under the default
    fetchSpy.mockResolvedValue(new Response(new Uint8Array(3 * 1024 * 1024)))
    expect((await fetchOwnStorageImage(URL_)).byteLength).toBe(3 * 1024 * 1024)
    fetchSpy.mockResolvedValue(new Response(new Uint8Array(1), { headers: { 'content-length': String(MAX_REMOTE_IMAGE_BYTES + 1) } }))
    await expect(fetchOwnStorageImage(URL_)).rejects.toBeInstanceOf(ImageTooLargeError)
  })

  it('honours a custom cap, declared by content-length', async () => {
    fetchSpy.mockResolvedValue(new Response(new Uint8Array(10), { headers: { 'content-length': '2049' } }))
    await expect(fetchOwnStorageImage(URL_, 2048)).rejects.toBeInstanceOf(ImageTooLargeError)
  })

  it('honours a custom cap, counted over the streamed bytes (no length header)', async () => {
    fetchSpy.mockResolvedValue(streamed(3))
    await expect(fetchOwnStorageImage(URL_, 2048)).rejects.toBeInstanceOf(ImageTooLargeError)
    fetchSpy.mockResolvedValue(streamed(2))
    expect((await fetchOwnStorageImage(URL_, 2048)).byteLength).toBe(2048) // exactly at the cap is allowed
  })

  it('keeps its other limits: no redirects, bounded time, errors that are not size errors', async () => {
    fetchSpy.mockResolvedValue(streamed(1))
    await fetchOwnStorageImage(URL_, 2048)
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
    expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
    fetchSpy.mockResolvedValue(new Response('nope', { status: 404 }))
    const err = await fetchOwnStorageImage(URL_, 2048).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ImageTooLargeError)
  })
})

describe('flattenToJpegDataUrl — optional fit-within cap', () => {
  const CAP = { fitWithin: { width: 900, height: 450 } }
  const png = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer()
  const dims = async (url: string) => {
    const m = await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata()
    return { format: m.format, width: m.width, height: m.height, hasAlpha: m.hasAlpha }
  }

  it('shrinks a large image to fit inside the box, keeping its aspect ratio', async () => {
    expect(await dims(await flattenToJpegDataUrl(await png(3000, 1000), CAP))).toEqual({ format: 'jpeg', width: 900, height: 300, hasAlpha: false })
    // height-bound: 1000x1000 must fit 450 tall
    expect(await dims(await flattenToJpegDataUrl(await png(1000, 1000), CAP))).toMatchObject({ width: 450, height: 450 })
  })

  it('never enlarges a small image', async () => {
    expect(await dims(await flattenToJpegDataUrl(await png(200, 100), CAP))).toMatchObject({ width: 200, height: 100 })
  })

  it('without the option the image keeps its full size (augmentation photos, the banner)', async () => {
    expect(await dims(await flattenToJpegDataUrl(await png(3000, 1000)))).toMatchObject({ format: 'jpeg', width: 3000, height: 1000, hasAlpha: false })
  })
})
