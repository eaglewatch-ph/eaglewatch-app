import 'server-only'
import { gate, RateLimitError } from '@/lib/rate-limit/wrap'

/**
 * Rate-limited server-side photo upload. Throws RateLimitError when the
 * per-user quota (photo_upload: 150/hr) is exceeded; callers catch and
 * convert to their action's error shape.
 *
 * Browser-direct uploads (lib/storage/upload-photo.ts:uploadPhotoDirect)
 * are NOT covered by this helper — they hit Supabase storage directly
 * from the browser, bypassing our server. Those paths rely on the
 * containing form's server-action rate limit (e.g. soundoff_submit)
 * as indirect throttling.
 *
 * Returns the storage object path on success (matches the existing
 * `await supabase.storage.from('photos').upload(...)` return shape's
 * useful field).
 */
export async function uploadPhotoServer(opts: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  userId: string
  /** Storage bucket name, default 'photos' (matches existing call sites). */
  bucket?: string
  /** Object path inside the bucket. */
  path: string
  /** File body. */
  file: Blob | File
  /** MIME type. */
  contentType?: string
}): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const limit = await gate('photo_upload', `user:${opts.userId}`, { userId: opts.userId })
  if (!limit.allowed) {
    throw new RateLimitError(150, limit.retryAfter, 'photo_upload')
  }

  const bucket = opts.bucket ?? 'photos'
  const contentType = opts.contentType
    ?? (opts.file instanceof File ? opts.file.type : undefined)
    ?? 'application/octet-stream'

  const { error } = await opts.supabase.storage
    .from(bucket)
    .upload(opts.path, opts.file, { contentType, upsert: false })

  if (error) return { ok: false, error: String(error.message ?? error) }
  return { ok: true, path: opts.path }
}
