// lib/storage/photo-thumb.ts
// Pure (no imports, erasable TS only: scripts/lib/photo-thumb-backfill.mjs loads this file with bare node).
//
// Photo THUMBNAILS (PR #1533 part B, migration 20261019122000). The phone makes a small JPEG copy of a photo when it uploads it and
// puts it next to the original: the thumbnail of object <k> is `<k>.thumb.jpg`, <k> being the FULL object name
// (photos/a/b.jpg -> photos/a/b.jpg.thumb.jpg). The naming is fixed by 20261019121900 (R): storage_refs_among and the orphan cron treat a
// thumbnail as referenced iff its original is, and pair the two in a retirement claim.
//
// Only the `photos` bucket has thumbnails, and never for `guard-movements/` keys: those attachments move to the private
// movement-documents bucket (part A), and the thumbnail INSERT policy refuses that prefix. thumbKeyFor is the one place that says so.

export const THUMB_SUFFIX = '.thumb.jpg'
/** Longest side of a thumbnail, in pixels. ~320 px JPEG is 20-30 KB; the cards that show it are at most ~200 CSS px wide. */
export const THUMB_MAX_DIM = 320
export const THUMB_QUALITY = 0.72
/** Second try when the first encode is still bigger than THUMB_TARGET_BYTES (a very detailed photo). */
export const THUMB_FALLBACK_QUALITY = 0.55
export const THUMB_TARGET_BYTES = 40 * 1024

const GUARD_MOVEMENTS_PREFIX = 'guard-movements/'

/** The object name of the thumbnail of `key`, or null when this object gets none (wrong bucket, guard-movements/, already a thumbnail, empty). */
export function thumbKeyFor(bucket: string, key: string): string | null {
  if (bucket !== 'photos') return null
  if (typeof key !== 'string' || key.length === 0) return null
  if (key.startsWith(GUARD_MOVEMENTS_PREFIX)) return null
  if (key.endsWith(THUMB_SUFFIX)) return null
  return key + THUMB_SUFFIX
}

/** True for a name that is itself a thumbnail (`<k>.thumb.jpg`). */
export function isThumbKey(key: string): boolean {
  return typeof key === 'string' && key.endsWith(THUMB_SUFFIX)
}

/** The original's object name for a thumbnail name, or null when `key` is not a thumbnail. */
export function originalKeyOf(key: string): string | null {
  return isThumbKey(key) ? key.slice(0, -THUMB_SUFFIX.length) : null
}

const PUBLIC_PHOTOS_URL = /^(https?:\/\/[^/?#]+\/storage\/v1\/object\/public\/photos\/)([^?#]+)([?#].*)?$/

// The app's own link (`/media/photos/<key>`, relative or behind a host). An object name here has no encoding, query or fragment.
const APP_PHOTOS_LINK = /^(?:https?:\/\/[^/?#]+)?\/media\/photos\/([A-Za-z0-9._\/-]+)$/

/**
 * The thumbnail address of a public photos URL or of the app's own photo link, or null when none applies (neither, guard-movements/,
 * already a thumbnail). The key part of a stored public URL is percent-encoded (getPublicUrl writes encodeURI(key)), so the suffix is
 * appended to the encoded text unchanged; the encoded form is decoded only to apply thumbKeyFor's rules.
 */
export function thumbUrlFor(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null
  const app = APP_PHOTOS_LINK.exec(url)
  if (app) return thumbKeyFor('photos', app[1]) === null ? null : `${url}${THUMB_SUFFIX}`
  const m = PUBLIC_PHOTOS_URL.exec(url.trim())
  if (!m) return null
  let key = m[2]
  try { key = decodeURIComponent(m[2]) } catch { /* keep the raw text: the prefix rules below still apply */ }
  if (thumbKeyFor('photos', key) === null) return null
  return `${m[1]}${m[2]}${THUMB_SUFFIX}${m[3] ?? ''}`
}

/** Pixel size of a thumbnail: longest side THUMB_MAX_DIM, aspect kept, never enlarged, at least 1 px. */
export function thumbDims(width: number, height: number, max: number = THUMB_MAX_DIM): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 }
  if (width <= max && height <= max) return { width: Math.round(width), height: Math.round(height) }
  const ratio = Math.min(max / width, max / height)
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) }
}
