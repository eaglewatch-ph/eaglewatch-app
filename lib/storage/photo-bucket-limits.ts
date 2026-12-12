// Limits of the public `photos` storage bucket, plus the content-type helper
// every browser-direct uploader uses so the bucket's MIME allow-list sees a
// real type. Its only import is video-bucket-limits (itself import-free) — safe in client components, server code and tests.

import { VIDEO_BAD_TYPE_MESSAGE, VIDEO_TOO_LARGE_MESSAGE } from '@/lib/storage/video-bucket-limits'

// Keep in sync with supabase/migrations/20261014130000_photos_bucket_limits.sql
// (photo-bucket-limits.test.ts reads that file and fails on drift).
export const PHOTOS_MAX_BYTES = 10 * 1024 * 1024
export const PHOTOS_ALLOWED_MIME = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/gif',
  'image/bmp',
  'image/avif',
  'application/pdf',
] as const

export const PHOTO_TOO_LARGE_MESSAGE = 'This file is too large (max 10 MB).'
export const PHOTO_BAD_TYPE_MESSAGE =
  "This file type isn't allowed — use a photo (JPG, PNG, WebP, HEIC, GIF, BMP, AVIF) or a PDF."

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  // Video picks (the `videos` bucket, see video-bucket-limits.ts): a type-less offline-queue blob must not upload as
  // octet-stream or an image. avi/mkv are not in the bucket's MIME allow-list; they map so storage rejects them with a clear type error.
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
}

/**
 * The content-type to upload a file with: its own `type` when set, else a type
 * derived from the extension, else `application/octet-stream`. Browsers leave
 * `type` empty for some HEIC/PDF picks and the offline queue can hand back a
 * type-less blob; without a header storage reads the body as octet-stream and
 * the bucket's MIME allow-list rejects it.
 */
export function contentTypeFor(file: { name?: string | null; type?: string | null }): string {
  const type = (file.type ?? '').trim().toLowerCase()
  if (type) return type
  const name = file.name ?? ''
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) {
    const fromExt = MIME_BY_EXT[name.slice(dot + 1).toLowerCase()]
    if (fromExt) return fromExt
  }
  return 'application/octet-stream'
}

/** Would the `photos` bucket accept this file (type and size)? */
export function isAllowedPhotoUpload(file: { name?: string | null; type?: string | null; size: number }): boolean {
  return (
    file.size <= PHOTOS_MAX_BYTES &&
    (PHOTOS_ALLOWED_MIME as readonly string[]).includes(contentTypeFor(file))
  )
}

/**
 * Is this a type-less pick with no recognised extension (name 'VID_0001', an offline-queue blob that lost its name)? For the `videos` bucket that
 * file is REFUSED, never guessed as video/mp4: every pick path (the picker and the eager uploader check the whole allow-list up front; both
 * transports, the NO_SESSION fallback and uploadVideoDirect apply this narrower last-line check) shows VIDEO_BAD_TYPE_MESSAGE.
 */
export function hasNoRecognisedType(file: { name?: string | null; type?: string | null }): boolean {
  return contentTypeFor(file) === 'application/octet-stream'
}

export type StorageRejection = 'too-large' | 'bad-type'

/**
 * Classify a storage-api rejection. Supabase storage returns these as HTTP 400
 * with a JSON body `{statusCode:"413"|"415", error:"Payload too large" |
 * "invalid_mime_type", code:"EntityTooLarge"|"InvalidMimeType"}` (probed on the
 * local stack), but a proxy in front may surface a bare HTTP 413/415, so both
 * shapes are accepted.
 */
export function classifyStorageRejection(status: number, body: string): StorageRejection | null {
  let parsed: { statusCode?: unknown; error?: unknown; code?: unknown } = {}
  try { parsed = JSON.parse(body) ?? {} } catch { /* not JSON — rely on status */ }
  const sc = Number(parsed.statusCode ?? status)
  const code = String(parsed.code ?? parsed.error ?? '')
  if (sc === 413 || status === 413 || /EntityTooLarge|Payload too large/i.test(code)) return 'too-large'
  if (sc === 415 || status === 415 || /InvalidMimeType|invalid_mime_type/i.test(code)) return 'bad-type'
  return null
}

/**
 * Classify a supabase-js `StorageError` (the direct-upload fallback). A
 * `StorageApiError` carries the HTTP `status` (400) and the storage
 * `statusCode` ("413"/"415"); its message is e.g. "The object exceeded the
 * maximum allowed size" / "mime type text/plain is not supported".
 */
export function classifyStorageError(
  err: { message?: string; status?: unknown; statusCode?: unknown } | null | undefined,
): StorageRejection | null {
  if (!err) return null
  const message = String(err.message ?? '')
  const byCode = classifyStorageRejection(
    Number(err.status) || 0,
    JSON.stringify({ statusCode: err.statusCode, error: message }),
  )
  if (byCode) return byCode
  if (/exceeded the maximum allowed size|payload too large|entity too large/i.test(message)) return 'too-large'
  if (/mime type .* is not supported|invalid_mime_type|invalid mime/i.test(message)) return 'bad-type'
  return null
}

/** The text for a storage refusal. The `videos` bucket gets the video wording (50 MB, video types); every other bucket the photo wording. */
export function storageRejectionMessage(r: StorageRejection, bucket?: string): string {
  if (bucket === 'videos') return r === 'too-large' ? VIDEO_TOO_LARGE_MESSAGE : VIDEO_BAD_TYPE_MESSAGE
  return r === 'too-large' ? PHOTO_TOO_LARGE_MESSAGE : PHOTO_BAD_TYPE_MESSAGE
}
