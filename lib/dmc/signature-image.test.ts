import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { parseSignatureDataUrl, reencodeSignaturePng, MAX_SIGNATURE_BYTES, MAX_SIGNATURE_SIDE } from './signature-image'

const PREFIX = 'data:image/png;base64,'

/** A transparent 420×160 pad (the portal canvas size) with one black stroke. */
async function signaturePng(width = 420, height = 160): Promise<Buffer> {
  const stroke = await sharp({ create: { width: 200, height: 6, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } })
    .png()
    .toBuffer()
  return sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: stroke, left: 20, top: 40 }])
    .png()
    .toBuffer()
}

async function normalize(input: unknown) {
  const raw = parseSignatureDataUrl(input)
  return raw ? reencodeSignaturePng(raw) : null
}

describe('client DMC signature — parse (cheap gate) + re-encode (SSRF guard)', () => {
  it('accepts a real canvas PNG and re-encodes it with the same pixels and transparency', async () => {
    const src = await signaturePng()
    const out = await normalize(PREFIX + src.toString('base64'))
    expect(out).not.toBeNull()
    expect(out!.dataUrl).toBe(PREFIX + out!.png.toString('base64'))
    const meta = await sharp(out!.png).metadata()
    expect([meta.format, meta.width, meta.height, meta.hasAlpha]).toEqual(['png', 420, 160, true])
    const [a, b] = await Promise.all([src, out!.png].map((p) => sharp(p).ensureAlpha().raw().toBuffer()))
    expect(b.equals(a)).toBe(true) // stroke pixels + transparent background survive
  })

  it.each([
    ['http URL', 'http://169.254.169.254/latest/meta-data/'],
    ['https URL', 'https://example.com/sig.png'],
    ['file URL', 'file:///etc/passwd'],
    ['svg data URL', 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')],
    ['jpeg-typed data URL', 'data:image/jpeg;base64,/9j/4AAQ'],
    ['non-base64 data URL', 'data:image/png,%89PNG'],
    ['empty string', ''],
    ['non-string', 42],
    ['trailing junk after base64', PREFIX + 'iVBORw0KGgo=\nhttp://x'],
  ])('parse rejects %s', (_label, input) => {
    expect(parseSignatureDataUrl(input)).toBeNull()
  })

  it('parse rejects base64 that is not a PNG (magic-byte check)', async () => {
    const jpeg = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).jpeg().toBuffer()
    expect(parseSignatureDataUrl(PREFIX + jpeg.toString('base64'))).toBeNull()
  })

  it('PNG magic + IHDR header followed by garbage passes parse but fails the full decode', async () => {
    const head = (await signaturePng()).subarray(0, 33) // magic + complete IHDR chunk
    const fake = Buffer.concat([head, Buffer.alloc(64, 7)])
    const raw = parseSignatureDataUrl(PREFIX + fake.toString('base64'))
    expect(raw).not.toBeNull()
    expect(await reencodeSignaturePng(raw!)).toBeNull()
  })

  it('parse rejects an oversized payload without decoding it', () => {
    const big = Buffer.alloc(MAX_SIGNATURE_BYTES + 1, 0)
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(parseSignatureDataUrl(PREFIX + big.toString('base64'))).toBeNull()
  })

  it('parse rejects a small PNG declaring a bitmap over the side cap (decompression bomb), from the header alone', async () => {
    const bomb = await sharp({ create: { width: MAX_SIGNATURE_SIDE + 1, height: 10, channels: 3, background: '#fff' } })
      .png({ compressionLevel: 9 })
      .toBuffer()
    expect(bomb.length).toBeLessThan(MAX_SIGNATURE_BYTES)
    expect(parseSignatureDataUrl(PREFIX + bomb.toString('base64'))).toBeNull()
  })

  it('re-encode still refuses a bitmap over the pixel cap if handed one directly (backstop)', async () => {
    const bomb = await sharp({ create: { width: MAX_SIGNATURE_SIDE + 1, height: MAX_SIGNATURE_SIDE, channels: 3, background: '#fff' } })
      .png({ compressionLevel: 9 })
      .toBuffer()
    expect(await reencodeSignaturePng(bomb)).toBeNull()
  })
})
