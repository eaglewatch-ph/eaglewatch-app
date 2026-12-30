import 'server-only'
import path from 'path'
import { mediaOwnerId, parseMediaRef } from '@/lib/storage/media-ref'
import { isOwnStorageUrl } from '@/lib/storage/own-storage-url'

export type DdoImageKind = 'empty' | 'data' | 'remote' | 'bundled'

/** Classify a frozen DDO image reference (signature/banner) so the resolver
 *  knows how to load it. Pure. */
export function classifyDdoImageRef(ref: string): DdoImageKind {
  const r = (ref ?? '').trim()
  if (!r) return 'empty'
  if (r.startsWith('data:')) return 'data'
  if (/^https?:\/\//i.test(r)) return 'remote'
  return 'bundled'
}

/** Largest remote image we will download (a phone photo is a few MB). */
export const MAX_REMOTE_IMAGE_BYTES = 15 * 1024 * 1024
const REMOTE_TIMEOUT_MS = 10_000
const BUNDLED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])

/**
 * Absolute path of a bundled ref (`/ddo/x.png` / `ddo/x.png` → `<cwd>/public/ddo/x.png`),
 * or `null` when it would leave `public/` (`../.env.local`) or is not an image
 * file. Refs are stored strings — augmentation `photo_urls` come straight from a
 * supervisor's browser — so they are never trusted as paths. Pure.
 */
export function resolveBundledImagePath(ref: string, cwd: string = process.cwd()): string | null {
  if (ref.includes('\0')) return null
  const publicDir = path.resolve(cwd, 'public')
  const full = path.resolve(publicDir, ref.trim().replace(/^\/+/, ''))
  if (!full.startsWith(publicDir + path.sep)) return null
  if (!BUNDLED_EXTENSIONS.has(path.extname(full).toLowerCase())) return null
  return full
}

/** Thrown by `fetchOwnStorageImage` when the body is over the size cap (declared or streamed). */
export class ImageTooLargeError extends Error {
  constructor() {
    super('image too large')
    this.name = 'ImageTooLargeError'
  }
}

/** Download an own-storage image: no redirects (a redirect could leave our
 *  storage), bounded time and size (`maxBytes`, default the 15 MB photo cap;
 *  the signature resolver passes its own 2 MB). The CALLER must have passed
 *  `ref` through `isOwnStorageUrl`. Throws `ImageTooLargeError` over the cap,
 *  a plain Error on anything else. */
export async function fetchOwnStorageImage(ref: string, maxBytes: number = MAX_REMOTE_IMAGE_BYTES): Promise<Buffer> {
  const res = await fetch(ref, { redirect: 'error', signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`fetch ${res.status}`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw new ImageTooLargeError()
  if (!res.body) throw new Error('empty body')
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new ImageTooLargeError()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

export type FlattenOptions = {
  /** Shrink to fit inside this box (aspect ratio kept); an image already inside is never enlarged. */
  fitWithin?: { width: number; height: number }
}

/**
 * Flatten any raster image buffer onto white and re-encode it as an RGB JPEG
 * **data URL** (no alpha — the react-pdf transparency gotcha; also what the HTML
 * prints embed). Shared by the DDO image resolver and the private-bucket
 * signature resolver (lib/signatures/resolve.ts). Full size unless `fitWithin`
 * is given (signatures only — photos and the banner keep their resolution).
 * Throws on an undecodable buffer.
 */
export async function flattenToJpegDataUrl(input: Buffer, opts: FlattenOptions = {}): Promise<string> {
  const sharp = (await import('sharp')).default
  let img = sharp(input)
  if (opts.fitWithin) {
    img = img.resize({ width: opts.fitWithin.width, height: opts.fitWithin.height, fit: 'inside', withoutEnlargement: true })
  }
  const out = await img.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer()
  return `data:image/jpeg;base64,${out.toString('base64')}`
}

// Memoize by ref across a process: a batch/bundle repeats the same bundled
// banner on every page, so flatten it at most once. Only bundled files are kept.
const cache = new Map<string, string | null>()

/** A stored photo is read through a freshly signed link, and only the report submitter's own file is embedded. The bytes
 *  still come through the bounded download. The caller has already authorised the report row. */
async function ownMediaDataUrl(ref: string, ownerId: string | null): Promise<string | null> {
  const media = parseMediaRef(ref)!
  if (!ownerId || mediaOwnerId(media.bucket, media.key) !== ownerId) return null
  try {
    const { getHourlySignedUrl } = await import('@/lib/storage/media-signed')
    const signed = await getHourlySignedUrl(media.bucket, media.key)
    return 'url' in signed ? await flattenToJpegDataUrl(await fetchOwnStorageImage(signed.url)) : null
  } catch {
    return null
  }
}

/**
 * Resolve a DDO image ref to a white-flattened JPEG **data URL** safe for
 * `@react-pdf` `<Image>`. A stored photo (any form parseMediaRef reads) → signed
 * link, the submitter's own file only, never cached; bundled (`/ddo/x.png`) →
 * read `public/` (never outside it); other remote → fetch, but ONLY from this project's Supabase Storage
 * (`isOwnStorageUrl`; anything else is SSRF and resolves to `null`); `data:` →
 * passthrough; empty/unreadable/refused → `null` (caller renders no image).
 * Alpha is flattened onto white and re-encoded as JPEG (RGB, no alpha) per the
 * react-pdf transparency gotcha.
 */
export async function ddoImageDataUrl(ref: string, ownerId: string | null = null): Promise<string | null> {
  if (parseMediaRef(ref)) return ownMediaDataUrl(ref, ownerId)
  // Not readable as stored but readable trimmed: refuse, or the 'remote' branch below would trim and download it with no owner check.
  if (parseMediaRef((ref ?? '').trim())) return null
  const kind = classifyDdoImageRef(ref)
  if (kind === 'empty') return null
  if (kind === 'data') return ref
  if (cache.has(ref)) return cache.get(ref) ?? null
  try {
    let input: Buffer
    if (kind === 'remote') {
      if (!isOwnStorageUrl(ref.trim())) throw new Error('remote image outside own storage')
      input = await fetchOwnStorageImage(ref.trim())
    } else {
      const file = resolveBundledImagePath(ref)
      if (!file) throw new Error('bundled image outside public/')
      input = await import('fs/promises').then((fs) => fs.readFile(file))
    }
    const url = await flattenToJpegDataUrl(input)
    if (kind === 'bundled') cache.set(ref, url)
    return url
  } catch {
    if (kind === 'bundled') cache.set(ref, null)
    return null
  }
}
