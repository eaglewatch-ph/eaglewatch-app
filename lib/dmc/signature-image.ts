import 'server-only'

/** Largest decoded signature PNG the client portal accepts. A drawn
 *  signature from the portal canvas is a few KB–tens of KB. */
export const MAX_SIGNATURE_BYTES = 500 * 1024

/** Largest bitmap side we will decode. The portal pad is a fixed 420×160
 *  canvas (components/dmc/SignatureCanvas.tsx); this leaves ~5× headroom and
 *  stops a tiny PNG that declares a huge bitmap (a decompression bomb). */
export const MAX_SIGNATURE_SIDE = 2048

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/
// base64 of MAX_SIGNATURE_BYTES plus the prefix — checked BEFORE the regex so
// an oversized string is rejected without scanning it.
const MAX_DATA_URL_LENGTH = 'data:image/png;base64,'.length + Math.ceil(MAX_SIGNATURE_BYTES / 3) * 4

export type NormalizedSignature = { png: Buffer; dataUrl: string }

/**
 * Cheap, synchronous first gate for a client-supplied signature: strict base64
 * PNG data URL, ≤ MAX_SIGNATURE_BYTES decoded, PNG signature + IHDR chunk with
 * both sides ≤ MAX_SIGNATURE_SIDE. Returns the raw bytes, or `null`.
 *
 * The value is attacker-controlled: `@react-pdf` `<Image src>` FETCHES http(s)
 * URLs server-side (SSRF). This never decodes pixels, so callers run it before
 * checking the signing token, and only pay for `reencodeSignaturePng` once the
 * token and document are known good.
 */
export function parseSignatureDataUrl(input: unknown): Buffer | null {
  if (typeof input !== 'string' || input.length > MAX_DATA_URL_LENGTH) return null
  const m = DATA_URL.exec(input)
  if (!m || m[1].length % 4 !== 0) return null

  const raw = Buffer.from(m[1], 'base64')
  // magic(8) + IHDR length(4) + 'IHDR'(4) + width(4) + height(4)
  if (raw.length < 24 || raw.length > MAX_SIGNATURE_BYTES) return null
  if (!raw.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return null
  if (raw.toString('latin1', 12, 16) !== 'IHDR') return null
  const width = raw.readUInt32BE(16)
  const height = raw.readUInt32BE(20)
  if (width < 1 || height < 1 || width > MAX_SIGNATURE_SIDE || height > MAX_SIGNATURE_SIDE) return null
  return raw
}

/**
 * Fully decode bytes that passed `parseSignatureDataUrl` and re-encode them as
 * a fresh PNG, so the PDF and the stored signature only ever contain pixels we
 * produced. A file that does not decode cleanly → `null`.
 */
export async function reencodeSignaturePng(raw: Buffer): Promise<NormalizedSignature | null> {
  try {
    const sharp = (await import('sharp')).default
    const png = await sharp(raw, { limitInputPixels: MAX_SIGNATURE_SIDE * MAX_SIGNATURE_SIDE, failOn: 'error' })
      .png()
      .toBuffer()
    return { png, dataUrl: `data:image/png;base64,${png.toString('base64')}` }
  } catch {
    return null
  }
}
