import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import type { FlattenOptions } from '@/lib/ddo/pdf/images'

const m = vi.hoisted(() => ({
  download: vi.fn(),
  from: vi.fn(),
  flatten: vi.fn(),
  fetch: vi.fn(),
  realFlatten: null as unknown as typeof import('@/lib/ddo/pdf/images').flattenToJpegDataUrl,
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ storage: { from: m.from } }),
}))
// Keep the real flatten/sharp pipeline and the real fetch loop; `flatten` is a spy over the
// real flatten (so a test can prove an oversize image is never decoded) and `fetch` is global.
vi.mock('@/lib/ddo/pdf/images', async (orig) => {
  const actual = await orig<typeof import('@/lib/ddo/pdf/images')>()
  m.realFlatten = actual.flattenToJpegDataUrl
  return { ...actual, flattenToJpegDataUrl: m.flatten }
})

import {
  SIGNATURE_MAX_FIT,
  clearSignatureMemo,
  resolveDdoPageSignatures,
  resolveSignatureMap,
  signatureDataUrl,
} from './resolve'
import { signatureKey } from './slots'

/** A transparent PNG: the resolver must flatten it onto white as an RGB JPEG. */
async function transparentPng(): Promise<Blob> {
  const buf = await sharp({
    create: { width: 8, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).png().toBuffer()
  return new Blob([new Uint8Array(buf)], { type: 'image/png' })
}

const okDownload = async () => ({ data: await transparentPng(), error: null })

const MAX_BYTES = 2 * 1024 * 1024
const OWN = 'https://abcd.supabase.co'
const OWN_URL = `${OWN}/storage/v1/object/public/uploads/sig-1.png`

/** A half-transparent PNG of the given size, as raw bytes. */
const solidPng = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer()
const dataUrl = (buf: Buffer, type = 'image/png') => `data:${type};base64,${buf.toString('base64')}`
/** Base64 payload whose decoded size is `bytes` (content is junk: only the size is the point). */
const base64Of = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64')
const sizeOf = async (url: string) => {
  const meta = await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata()
  return { format: meta.format, width: meta.width, height: meta.height, hasAlpha: meta.hasAlpha }
}

let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  clearSignatureMemo()
  m.download.mockReset().mockImplementation(okDownload)
  m.from.mockReset().mockImplementation(() => ({ download: m.download }))
  m.flatten.mockReset().mockImplementation((buf: Buffer, opts?: FlattenOptions) => m.realFlatten(buf, opts))
  m.fetch.mockReset().mockImplementation(async () => new Response(new Uint8Array(await solidPng(8, 4))))
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', OWN)
  vi.stubGlobal('fetch', m.fetch)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const JPEG_URL = /^data:image\/jpeg;base64,/

describe('signatureDataUrl', () => {
  it.each(['', '   ', '\n'])('blank %j → null, nothing read', async (ref) => {
    expect(await signatureDataUrl(ref, 'ddo-president')).toBeNull()
    expect(m.download).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('sig:<path> → downloads that object from the private `signatures` bucket as a flattened JPEG data URL', async () => {
    const url = await signatureDataUrl('sig:ddo-president/0001.png', 'ddo-president')
    expect(url).toMatch(JPEG_URL)
    expect(m.from).toHaveBeenCalledWith('signatures')
    expect(m.download).toHaveBeenCalledWith('ddo-president/0001.png')
    const meta = await sharp(Buffer.from(url!.split(',')[1], 'base64')).metadata()
    expect(meta.format).toBe('jpeg')
    expect(meta.hasAlpha).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('shrinks a large upload to fit inside the signature box (never larger than the cap)', async () => {
    const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#223344' } }).png().toBuffer()
    m.download.mockResolvedValue({ data: new Blob([new Uint8Array(big)], { type: 'image/png' }), error: null })
    const url = await signatureDataUrl('sig:ddo-president/big.png', 'ddo-president')
    const meta = await sharp(Buffer.from(url!.split(',')[1], 'base64')).metadata()
    expect(meta.width!).toBeLessThanOrEqual(SIGNATURE_MAX_FIT.width)
    expect(meta.height!).toBeLessThanOrEqual(SIGNATURE_MAX_FIT.height)
    // 4:3 source, height-bound → 600x450
    expect([meta.width, meta.height]).toEqual([600, 450])
  })

  it('does not enlarge a small upload', async () => {
    const url = await signatureDataUrl('sig:ddo-president/small.png', 'ddo-president')
    const meta = await sharp(Buffer.from(url!.split(',')[1], 'base64')).metadata()
    expect([meta.width, meta.height]).toEqual([8, 4])
  })

  it.each([
    ['/ddo/sample-signature.png', 'ddo-president'],
    ['ddo/sample-signature.png', 'ddo-ops-manager'],
    ['/signatures/sample.png', 'ao-approver'],
    ['signatures/sample.png', 'ao-preparer'],
  ] as const)('legacy path %s → the slot\'s legacy/<slot>.png object', async (ref, slot) => {
    expect(await signatureDataUrl(ref, slot)).toMatch(JPEG_URL)
    expect(m.download).toHaveBeenCalledTimes(1)
    expect(m.download).toHaveBeenCalledWith(`legacy/${slot}.png`)
  })

  it('the same legacy path in two roles reads two different objects (the path itself is never read)', async () => {
    await signatureDataUrl('/signatures/sample.png', 'ao-approver')
    await signatureDataUrl('/signatures/sample.png', 'ao-preparer')
    expect(m.download.mock.calls.map((c) => c[0]).sort()).toEqual(['legacy/ao-approver.png', 'legacy/ao-preparer.png'])
  })

  it('the letterhead banner is not a signature: no bucket read, null', async () => {
    expect(await signatureDataUrl('/ddo/banner.png', 'ddo-president')).toBeNull()
    expect(m.download).not.toHaveBeenCalled()
  })

  it.each([
    ['dot-dot', 'sig:../employee-documents/x.png'],
    ['nested dot-dot', 'sig:ddo-president/../../x.png'],
    ['a leading slash', 'sig:/ddo-president/x.png'],
    ['an empty path', 'sig:'],
    ['percent-encoded dot-dot', 'sig:%2e%2e/%2e%2e/employee-documents/x.png'],
    ['an encoded slash', 'sig:ddo-president%2F..%2Fx.png'],
    ['dot-dot + encoded slash', 'sig:..%2fx.png'],
    ['a ./ segment', 'sig:./ddo-president/x.png'],
    ['a fullwidth-dot lookalike', 'sig:\uff0e\uff0e/x.png'],
    ['a trailing slash', 'sig:ddo-president/x.png/'],
    ['a non-image object', 'sig:ddo-president/x.txt'],
  ])('refuses %s without reading anything', async (_label, ref) => {
    expect(await signatureDataUrl(ref, 'ddo-president')).toBeNull()
    expect(m.download).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('a legacy-looking ref reaches storage only as the slot\'s FIXED object, whatever the ref says', async () => {
    await signatureDataUrl('/signatures/%2e%2e%2fother-bucket%2fx.png', 'ao-approver')
    await signatureDataUrl('/ddo/..%2f..%2fx.png', 'ddo-ops-manager')
    expect(m.download.mock.calls.map((c) => c[0]).sort()).toEqual(['legacy/ao-approver.png', 'legacy/ddo-ops-manager.png'])
  })

  it('an unknown slot (untyped caller) is refused before anything is read', async () => {
    expect(await signatureDataUrl('/ddo/sample-signature.png', '../employee-documents/x' as never)).toBeNull()
    expect(await signatureDataUrl('sig:ddo-president/a.png', 'nope' as never)).toBeNull()
    expect(m.download).not.toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('employee-documents')
  })

  it('a missing object → null, no throw, ONE warning that carries the slot and the ref kind but never the ref', async () => {
    m.download.mockResolvedValue({ data: null, error: { message: 'Object not found' } })
    const ref = 'sig:ddo-president/secret-looking-name.png'
    await expect(signatureDataUrl(ref, 'ddo-president')).resolves.toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    const [message, params] = warn.mock.calls[0]
    expect(message).toBe('[signatures] could not resolve a signature image')
    expect(params).toEqual({ label: 'ddo-president', kind: 'sig', code: 'download-failed' })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-looking-name')
  })

  it('a download that THROWS → null, no throw', async () => {
    m.download.mockRejectedValue(new Error('socket hang up'))
    await expect(signatureDataUrl('sig:ao-approver/a.png', 'ao-approver')).resolves.toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('an undecodable object → null, no throw', async () => {
    m.download.mockResolvedValue({ data: new Blob(['not an image'], { type: 'image/png' }), error: null })
    await expect(signatureDataUrl('sig:ao-approver/a.png', 'ao-approver')).resolves.toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toMatchObject({ code: 'decode-failed' })
  })

  it('an oversize object → null (never decoded)', async () => {
    m.download.mockResolvedValue({ data: new Blob([new Uint8Array(2 * 1024 * 1024 + 1)]), error: null })
    expect(await signatureDataUrl('sig:ao-approver/big.png', 'ao-approver')).toBeNull()
    expect(warn.mock.calls[0][1]).toMatchObject({ code: 'too-large' })
  })

  describe('memoization', () => {
    it('a second call for the same object does not download again (sig: and legacy alike)', async () => {
      const a = await signatureDataUrl('sig:ddo-president/0001.png', 'ddo-president')
      const b = await signatureDataUrl('sig:ddo-president/0001.png', 'ddo-president')
      expect(b).toBe(a)
      expect(m.download).toHaveBeenCalledTimes(1)

      await signatureDataUrl('/ddo/sample-signature.png', 'ddo-ops-manager')
      await signatureDataUrl('ddo/other-name.png', 'ddo-ops-manager') // a different legacy path, same object
      expect(m.download).toHaveBeenCalledTimes(2)
    })

    it('callers that overlap share ONE download', async () => {
      const [a, b, c] = await Promise.all([
        signatureDataUrl('sig:ao-approver/a.png', 'ao-approver'),
        signatureDataUrl('sig:ao-approver/a.png', 'ao-approver'),
        signatureDataUrl('sig:ao-approver/a.png', 'ao-approver'),
      ])
      expect(a).toMatch(JPEG_URL)
      expect(b).toBe(a)
      expect(c).toBe(a)
      expect(m.download).toHaveBeenCalledTimes(1)
    })

    it('a FAILURE is not remembered: once the owner uploads the object it resolves', async () => {
      m.download.mockResolvedValueOnce({ data: null, error: { message: 'Object not found' } })
      expect(await signatureDataUrl('/ddo/sample-signature.png', 'ddo-president')).toBeNull()
      expect(await signatureDataUrl('/ddo/sample-signature.png', 'ddo-president')).toMatch(JPEG_URL)
      expect(m.download).toHaveBeenCalledTimes(2)
    })
  })

  describe('data: refs', () => {
    it('a PNG data URL → a flattened RGB JPEG data URL, no download, no fetch', async () => {
      const url = await signatureDataUrl(dataUrl(await solidPng(8, 4)), 'ddo-president')
      expect(url).toMatch(JPEG_URL)
      expect(await sizeOf(url!)).toEqual({ format: 'jpeg', width: 8, height: 4, hasAlpha: false })
      expect(m.download).not.toHaveBeenCalled()
      expect(m.fetch).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    })

    it.each(['image/png', 'image/jpeg', 'image/webp'])('%s is accepted', async (type) => {
      const img = sharp({ create: { width: 6, height: 6, channels: 3, background: '#123456' } })
      const buf = await (type === 'image/png' ? img.png() : type === 'image/jpeg' ? img.jpeg() : img.webp()).toBuffer()
      expect(await signatureDataUrl(dataUrl(buf, type), 'ao-approver')).toMatch(JPEG_URL)
    })

    it('a large image is shrunk to fit inside the signature box', async () => {
      const url = await signatureDataUrl(dataUrl(await solidPng(4000, 3000)), 'ddo-president')
      const { width, height } = await sizeOf(url!)
      expect(width!).toBeLessThanOrEqual(SIGNATURE_MAX_FIT.width)
      expect(height!).toBeLessThanOrEqual(SIGNATURE_MAX_FIT.height)
      expect([width, height]).toEqual([600, 450])
    })

    it('more than 2 MB decoded → null + ONE too-large warning, never decoded', async () => {
      const ref = `data:image/png;base64,${base64Of(MAX_BYTES + 1)}`
      expect(await signatureDataUrl(ref, 'ddo-president')).toBeNull()
      expect(m.flatten).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'data', code: 'too-large' })
      expect(JSON.stringify(warn.mock.calls)).not.toContain('BwcH')
    })

    it('the size is read from the base64 length: exactly 2 MB gets as far as decoding, one byte more does not', async () => {
      const at = await signatureDataUrl(`data:image/png;base64,${base64Of(MAX_BYTES)}`, 'ddo-president')
      expect(at).toBeNull() // junk bytes: undecodable, but it WAS tried
      expect(m.flatten).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toMatchObject({ code: 'decode-failed' })
    })

    it.each([
      ['svg', 'data:image/svg+xml;base64,PHN2Zy8+'],
      ['plain text', 'data:text/plain;base64,aGVsbG8='],
      ['html', 'data:text/html;base64,PGI+aGk8L2I+'],
      ['gif', 'data:image/gif;base64,R0lGODlhAQABAAAAACw='],
      ['an image type with a parameter', 'data:image/png;charset=utf-8;base64,AAAA'],
      ['no base64 marker (percent-encoded)', 'data:image/png,%89PNG'],
      ['no media type', 'data:;base64,AAAA'],
    ])('%s → null + one unsupported-ref warning, never decoded', async (_label, ref) => {
      expect(await signatureDataUrl(ref, 'ddo-president')).toBeNull()
      expect(m.flatten).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'data', code: 'unsupported-ref' })
    })

    it('an undecodable payload of an allowed type → null + decode-failed, no throw', async () => {
      const ref = `data:image/png;base64,${Buffer.from('not an image').toString('base64')}`
      await expect(signatureDataUrl(ref, 'ao-preparer')).resolves.toBeNull()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ao-preparer', kind: 'data', code: 'decode-failed' })
    })
  })

  describe('http(s) refs', () => {
    it('own storage → fetched (no redirects, bounded time), flattened to a JPEG', async () => {
      const url = await signatureDataUrl(` ${OWN_URL} `, 'ddo-president')
      expect(url).toMatch(JPEG_URL)
      expect(await sizeOf(url!)).toEqual({ format: 'jpeg', width: 8, height: 4, hasAlpha: false })
      expect(m.fetch).toHaveBeenCalledTimes(1)
      expect(m.fetch.mock.calls[0][0]).toBe(OWN_URL)
      expect(m.fetch.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
      expect(m.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
      expect(m.download).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    })

    it('a large own-storage image is shrunk to fit inside the signature box', async () => {
      m.fetch.mockImplementation(async () => new Response(new Uint8Array(await solidPng(4000, 3000))))
      const { width, height } = await sizeOf((await signatureDataUrl(OWN_URL, 'ddo-president'))!)
      expect([width, height]).toEqual([600, 450])
    })

    it.each([
      ['a metadata endpoint', 'http://169.254.169.254/latest/meta-data/'],
      ['another host', 'https://evil.example/storage/v1/object/public/a.png'],
      ['our REST api, not storage', `${OWN}/rest/v1/employees`],
      ['another port of our host', 'https://abcd.supabase.co:8443/storage/v1/object/public/a.png'],
    ])('%s → null + remote-refused, fetch never called', async (_label, ref) => {
      expect(await signatureDataUrl(ref, 'ddo-president')).toBeNull()
      expect(m.fetch).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'remote', code: 'remote-refused' })
      expect(JSON.stringify(warn.mock.calls)).not.toContain('169.254')
    })

    it('over 2 MB by its declared content-length → null + too-large (body never read)', async () => {
      m.fetch.mockImplementation(async () => new Response(new Uint8Array(4), { headers: { 'content-length': String(MAX_BYTES + 1) } }))
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toBeNull()
      expect(m.flatten).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'remote', code: 'too-large' })
    })

    it('over 2 MB streamed with no length header → null + too-large, stream cancelled', async () => {
      const chunk = new Uint8Array(1024 * 1024)
      let sent = 0
      let cancelled = false
      m.fetch.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
        pull(c) { if (sent++ > 8) c.close(); else c.enqueue(chunk) },
        cancel() { cancelled = true },
      })))
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toBeNull()
      expect(m.flatten).not.toHaveBeenCalled()
      expect(cancelled).toBe(true)
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'remote', code: 'too-large' })
    })

    it('a fetch that fails (HTTP error or thrown) → null + download-failed', async () => {
      m.fetch.mockResolvedValueOnce(new Response('gone', { status: 404 }))
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toBeNull()
      m.fetch.mockRejectedValueOnce(new TypeError('fetch failed'))
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toBeNull()
      expect(warn.mock.calls.map((c: unknown[]) => c[1])).toEqual([
        { label: 'ddo-president', kind: 'remote', code: 'download-failed' },
        { label: 'ddo-president', kind: 'remote', code: 'download-failed' },
      ])
    })

    it('a body that is not an image → null + decode-failed', async () => {
      m.fetch.mockImplementation(async () => new Response('not an image'))
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toBeNull()
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'remote', code: 'decode-failed' })
    })

    it('a success is memoized: two calls, one fetch', async () => {
      const a = await signatureDataUrl(OWN_URL, 'ddo-president')
      const b = await signatureDataUrl(OWN_URL, 'ao-approver') // the image does not depend on the slot
      expect(a).toMatch(JPEG_URL)
      expect(b).toBe(a)
      expect(m.fetch).toHaveBeenCalledTimes(1)
    })

    it('callers that overlap share ONE fetch', async () => {
      const [a, b] = await Promise.all([signatureDataUrl(OWN_URL, 'ddo-president'), signatureDataUrl(OWN_URL, 'ddo-president')])
      expect(a).toMatch(JPEG_URL)
      expect(b).toBe(a)
      expect(m.fetch).toHaveBeenCalledTimes(1)
    })

    it('a FAILURE is not remembered: the next call fetches again and can succeed', async () => {
      m.fetch.mockResolvedValueOnce(new Response('gone', { status: 404 }))
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toBeNull()
      expect(await signatureDataUrl(OWN_URL, 'ddo-president')).toMatch(JPEG_URL)
      expect(m.fetch).toHaveBeenCalledTimes(2)
    })
  })

  describe('other ref kinds', () => {
    it.each(['/icons/anything.png', 'relative.png', 'blob:abc', 'javascript:alert(1)'])('%s → null', async (ref) => {
      expect(await signatureDataUrl(ref, 'ddo-president')).toBeNull()
      expect(m.download).not.toHaveBeenCalled()
      expect(m.fetch).not.toHaveBeenCalled()
      expect(warn.mock.calls[0][1]).toEqual({ label: 'ddo-president', kind: 'other', code: 'unsupported-ref' })
    })
  })
})

describe('resolveSignatureMap', () => {
  it('resolves each unique slot+ref pair once, keyed `${slot}|${ref}`', async () => {
    const out = await resolveSignatureMap([
      { ref: 'sig:ddo-president/a.png', slot: 'ddo-president' },
      { ref: 'sig:ddo-president/a.png', slot: 'ddo-president' },
      { ref: ' sig:ddo-president/a.png ', slot: 'ddo-president' },
      { ref: '/ddo/sample-signature.png', slot: 'ddo-ops-manager' },
      { ref: '/ddo/sample-signature.png', slot: 'ddo-ops-manager' },
    ])
    expect(Object.keys(out).sort()).toEqual([
      signatureKey('ddo-ops-manager', '/ddo/sample-signature.png'),
      signatureKey('ddo-president', 'sig:ddo-president/a.png'),
    ].sort())
    expect(m.download).toHaveBeenCalledTimes(2)
    for (const url of Object.values(out)) expect(url).toMatch(JPEG_URL)
  })

  it('the same ref in two roles is two entries (each role has its own legacy object)', async () => {
    const out = await resolveSignatureMap([
      { ref: '/signatures/sample.png', slot: 'ao-approver' },
      { ref: '/signatures/sample.png', slot: 'ao-preparer' },
    ])
    expect(Object.keys(out).sort()).toEqual([
      signatureKey('ao-approver', '/signatures/sample.png'),
      signatureKey('ao-preparer', '/signatures/sample.png'),
    ])
    expect(m.download).toHaveBeenCalledTimes(2)
  })

  it('skips blank refs and leaves unresolved ones out instead of throwing', async () => {
    m.download.mockImplementation(async (p: string) =>
      p === 'ao-approver/ok.png' ? okDownload() : { data: null, error: { message: 'Object not found' } })
    const out = await resolveSignatureMap([
      { ref: '', slot: 'ddo-president' },
      { ref: '   ', slot: 'ddo-president' },
      { ref: 'sig:ao-approver/ok.png', slot: 'ao-approver' },
      { ref: 'sig:ao-approver/gone.png', slot: 'ao-approver' },
    ])
    expect(Object.keys(out)).toEqual([signatureKey('ao-approver', 'sig:ao-approver/ok.png')])
  })

  it('no entries → empty map, nothing read', async () => {
    expect(await resolveSignatureMap([])).toEqual({})
    expect(m.from).not.toHaveBeenCalled()
  })
})

describe('resolveDdoPageSignatures', () => {
  const signatories = {
    presidentName: '', presidentTitle: '', presidentSignatureUrl: 'sig:ddo-president/a.png',
    opsManagerName: '', opsManagerTitle: '', opsManagerSignatureUrl: 'sig:ddo-ops-manager/b.png',
    custodianName: '', custodianTitle: '', custodianSignatureUrl: 'sig:ddo-custodian/c.png',
    adminOfficerName: '', adminOfficerTitle: '', adminOfficerSignatureUrl: 'sig:ddo-admin-officer/d.png',
  }
  const page = (over: { showCustodian?: boolean; showAdminOfficer?: boolean } = {}) => ({
    agencyEmail: '', ddoNo: 'DDO-1', dateLong: '', durationLabel: '', place: '', shiftLabel: '',
    signatories, rows: [], ...over,
  })

  it('covers every page of a bundle once, and skips signatories that do not print', async () => {
    const out = await resolveDdoPageSignatures([page(), page({ showCustodian: false }), page({ showAdminOfficer: false })])
    expect(Object.keys(out)).toHaveLength(4)
    expect(m.download).toHaveBeenCalledTimes(4)

    clearSignatureMemo()
    m.download.mockClear()
    const hidden = await resolveDdoPageSignatures([page({ showCustodian: false, showAdminOfficer: false })])
    expect(Object.keys(hidden).sort()).toEqual([
      signatureKey('ddo-ops-manager', 'sig:ddo-ops-manager/b.png'),
      signatureKey('ddo-president', 'sig:ddo-president/a.png'),
    ].sort())
    expect(m.download).toHaveBeenCalledTimes(2)
  })
})
