// lib/storage/media-href.ts
// What a page or an export puts in a `src` / `href` for a stored photo or video reference. Client-safe: every form is read by
// parseMediaRef (media-ref.ts), which stays import-free.
import { isMediaLike, mediaPath, parseMediaRef, type MediaBucket } from './media-ref'

/** The app's own photo link, relative or behind any host. */
const APP_LINK = /^(?:https?:\/\/[^/]+)?\/media\//
const WEB_URL = /^https?:\/\//

/** True when a stored value is the app's own photo link (relative or behind any host) in a form parseMediaRef reads. */
export function isAppMediaRef(value: string | null | undefined): value is string {
  return typeof value === 'string' && APP_LINK.test(value) && parseMediaRef(value) !== null
}

/**
 * The address a reader shows for a stored value, or null for "no photo".
 * The app's own link becomes the relative local route (a stored host is never loaded); a public storage link stays as it is; a bare
 * object name becomes its public link; anything else that points at stored media but cannot be read is null; external, `data:`,
 * `blob:` and bundled paths stay as they are. `bucket` is the column's own bucket, used for bare names only.
 */
export function photoHref(value: string | null | undefined, bucket: MediaBucket = 'photos'): string | null {
  if (!value) return null
  if (value.startsWith('data:') || value.startsWith('blob:')) return value
  const ref = parseMediaRef(value, bucket)
  if (!ref) return isMediaLike(value) ? null : value
  if (APP_LINK.test(value)) return mediaPath(ref)
  if (WEB_URL.test(value)) return value
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, '')
  return base ? `${base}/storage/v1/object/public/${ref.bucket}/${ref.key}` : null
}

/** For a file leaving the app: the app's own link made absolute on `appOrigin`; every other value unchanged. */
export function exportMediaLink<V extends string | null | undefined>(value: V, appOrigin: string): V | string {
  if (!isAppMediaRef(value)) return value
  return `${appOrigin.replace(/\/+$/, '')}${mediaPath(parseMediaRef(value)!)}`
}
