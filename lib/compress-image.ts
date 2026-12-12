// Client-side image compression. Modern phones happily produce 8–15 MB JPEGs
// from a single shot, which exceeds Vercel's Server Action body limit (4.5 MB
// hard cap, regardless of next.config bodySizeLimit) and returns the user a
// generic "An unexpected response was received from the server" error.
//
// HEIC handling: iOS Camera defaults to HEIC. Non-Safari browsers (and
// in-app webviews like Facebook/Instagram on iOS) can't decode HEIC via
// `<img>`, so we detect HEIC up front and convert to JPEG via heic2any
// before the canvas compression pass. heic2any is ~1 MB so we dynamic-import
// it to keep it out of the main bundle.
//
// Strategy: re-encode to JPEG at progressively smaller dimensions/qualities
// until under COMPRESSION_TARGET_BYTES. The last attempt is aggressive enough that any
// real photo will fit. If even that fails (e.g. browser can't decode HEIC),
// throws so callers can surface a clear "couldn't process photo" message
// instead of letting an oversized file ship to the server.
//
// Tuning rationale (revised 2026-05-08): the original 3.5 MB target was
// chosen to fit just under Vercel's body-size cap. The actual evidence use
// case is much narrower — readable faces, uniforms, store signage, logbook
// entries — and 500 KB at 1024–1280 px / quality ~0.75 covers all of that
// while uploading ~7× faster on mobile and costing ~7× less in storage.
// Exported so scripts/recompress-photos.mjs re-encodes old uploads on the SAME
// ladder (it imports these through scripts/alias-hook.mjs; sharp takes 0-100).
export const COMPRESSION_TARGET_BYTES = 500 * 1024   // 500 KB
const SKIP_BELOW   = 200 * 1024            // already small, don't bother

export const COMPRESSION_ATTEMPTS: ReadonlyArray<{ dim: number; quality: number }> = [
  { dim: 1280, quality: 0.78 },  // best — crisp on screen, readable text
  { dim: 1024, quality: 0.75 },
  { dim: 1024, quality: 0.65 },
  { dim: 800,  quality: 0.70 },
  { dim: 640,  quality: 0.65 },  // last-resort thumbnail
]

import { withTimeout } from '@/lib/with-timeout'

// Every async step below is bounded by a timeout. Some mobile browsers and
// in-app webviews neither resolve NOR reject on certain inputs — a mislabeled
// HEIC, a corrupt/huge image, a stalled wasm decode — leaving compression hung
// forever. When that happened the sound-off form sat on "Optimizing photo…"
// with no photo ever reaching the uploader, so the guard could never submit
// (reported: SG Sagisi, 2026-07). A timeout turns a hang into a normal
// failure, which the caller already handles: a sub-cap original is used as-is,
// an oversized one surfaces a clear "retake as JPEG" message.
const DECODE_TIMEOUT_MS = 15000  // <img> decode
const HEIC_TIMEOUT_MS   = 30000  // heic2any wasm (slower than a plain decode)
const ENCODE_TIMEOUT_MS = 15000  // canvas.toBlob

function isHeic(file: File): boolean {
  const t = (file.type || '').toLowerCase()
  if (t === 'image/heic' || t === 'image/heif') return true
  // Some iOS browsers / in-app webviews don't fill `file.type` for HEIC.
  // Fall back to extension.
  return /\.(heic|heif)$/i.test(file.name)
}

async function heicToJpeg(file: File): Promise<File> {
  // Dynamic import keeps the ~1 MB heic2any wasm out of the main bundle —
  // only mobile-photo forms ever pay the download cost, and only when the
  // user actually picks an HEIC file.
  const { default: heic2any } = await import('heic2any')
  const out = await withTimeout(
    heic2any({ blob: file, toType: 'image/jpeg', quality: 0.9 }),
    HEIC_TIMEOUT_MS,
    'HEIC conversion timed out',
  )
  const blob = Array.isArray(out) ? out[0] : out
  const renamed = file.name.replace(/\.(heic|heif)$/i, '') + '.jpg'
  return new File([blob], renamed, { type: 'image/jpeg', lastModified: Date.now() })
}

async function loadImage(file: File): Promise<HTMLImageElement> {
  const img = new Image()
  const objectUrl = URL.createObjectURL(file)
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('Could not decode image'))
        img.src = objectUrl
      }),
      DECODE_TIMEOUT_MS,
      'Image decode timed out',
    )
  } finally {
    // We need the URL alive only until onload — revoke after loading.
    URL.revokeObjectURL(objectUrl)
  }
  return img
}

function encodeAt(img: HTMLImageElement, maxDim: number, quality: number): Promise<Blob | null> {
  let w = img.naturalWidth
  let h = img.naturalHeight
  if (w === 0 || h === 0) return Promise.resolve(null)
  if (w > maxDim || h > maxDim) {
    const ratio = Math.min(maxDim / w, maxDim / h)
    w = Math.round(w * ratio)
    h = Math.round(h * ratio)
  }
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.resolve(null)
  ctx.drawImage(img, 0, 0, w, h)
  return new Promise<Blob | null>((resolve) => {
    // Bounded like the decode: a toBlob that never calls back resolves null so
    // the attempt loop moves on instead of hanging (see timeout note above).
    const timer = setTimeout(() => resolve(null), ENCODE_TIMEOUT_MS)
    canvas.toBlob((b) => { clearTimeout(timer); resolve(b) }, 'image/jpeg', quality)
  })
}

export type CompressOptions = {
  targetBytes?: number
  skipBelow?: number
  attempts?: Array<{ dim: number; quality: number }>
}

/** Higher-fidelity profile for DOCUMENT scans (201 renewals): fine print on
 *  an NBI/police clearance is unreadable at the 1280px evidence-photo ladder,
 *  and an unreadable scan just becomes a rejection. ~1 MB at 2048px keeps the
 *  text legible while still cutting a raw 4–8 MB phone photo ~5–8×. */
export const DOCUMENT_SCAN_COMPRESSION: CompressOptions = {
  targetBytes: 1024 * 1024,
  skipBelow: 400 * 1024,
  attempts: [
    { dim: 2048, quality: 0.8 },
    { dim: 1600, quality: 0.78 },
    { dim: 1280, quality: 0.75 },
    { dim: 1024, quality: 0.7 },
    { dim: 800, quality: 0.65 },
  ],
}

/** A document scan whose largest side lands at or below this is very likely too
 *  low-resolution for an admin to read the fine print (document number, issue
 *  date, signature). It is the bottom rung of the DOCUMENT_SCAN_COMPRESSION
 *  ladder, so hitting it means either the source photo was already small or the
 *  ladder had to fall all the way down — both produce the same rejection
 *  round-trip, which a warning at pick time avoids. */
export const SCAN_LOW_RES_MAX_DIM = 800

/**
 * Largest pixel dimension (max of width/height) of an image file, or null when
 * it can't be measured — a non-image (PDF), or a file the browser can't decode.
 * Callers treat null as "no opinion" and show no warning.
 *
 * Deliberately a second decode rather than a value threaded out of
 * `compressImage`: it runs on the ALREADY-COMPRESSED file (~1 MB), keeps
 * `compressImage`'s signature untouched for its ~20 call sites, and correctly
 * measures files that skipped compression entirely (a small file is exactly
 * the low-resolution case worth warning about).
 */
export async function imageMaxDimension(file: File): Promise<number | null> {
  if (!file.type.startsWith('image/')) return null
  try {
    const img = await loadImage(file)
    const max = Math.max(img.naturalWidth, img.naturalHeight)
    return max > 0 ? max : null
  } catch {
    return null
  }
}

export async function compressImage(file: File, opts: CompressOptions = {}): Promise<File> {
  const targetBytes = opts.targetBytes ?? COMPRESSION_TARGET_BYTES
  const skipBelow = opts.skipBelow ?? SKIP_BELOW
  const attempts = opts.attempts ?? COMPRESSION_ATTEMPTS
  // Non-images pass through unchanged (videos, PDFs, etc).
  // Note: HEIC is detected by name/extension below — file.type may be empty
  // on iOS in-app webviews, so we can't bail purely on the type check here.
  if (!isHeic(file) && !file.type.startsWith('image/')) return file

  // Convert HEIC -> JPEG up front. We do this even for files smaller than
  // SKIP_BELOW because the *browser* still can't render HEIC inline.
  let working = file
  if (isHeic(working)) {
    try {
      working = await heicToJpeg(working)
    } catch (e) {
      throw new Error('Could not process this HEIC photo. Try retaking it as JPEG.')
    }
  }

  if (working.size <= skipBelow) return working

  let img: HTMLImageElement
  try {
    img = await loadImage(working)
  } catch {
    // Browser couldn't decode. Surface so PhotoInput can show a helpful
    // message instead of silently shipping an oversized file that will
    // fail at the server.
    if (working.size > targetBytes) {
      throw new Error('Could not process this photo. Try retaking it as JPEG.')
    }
    return working
  }

  let best: Blob | null = null
  for (const a of attempts) {
    const blob = await encodeAt(img, a.dim, a.quality)
    if (!blob) continue
    if (!best || blob.size < best.size) best = blob
    if (blob.size <= targetBytes) {
      best = blob
      break
    }
  }
  if (!best) return working

  // Don't swap to a larger blob than the input.
  if (best.size >= working.size) return working

  const renamed = working.name.replace(/\.[^/.]+$/, '') + '.jpg'
  return new File([best], renamed, { type: 'image/jpeg', lastModified: Date.now() })
}
