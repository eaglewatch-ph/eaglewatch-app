// lib/storage/media-href.ts
// What a page or an export puts in a `src` / `href` for a stored photo or video reference. Client-safe: every form is read by
// parseMediaRef (media-ref.ts), which stays import-free.
import { isMediaLike, mediaPath, parseMediaRef, type MediaBucket, type MediaRef } from './media-ref'

/** The app's own photo link, relative or behind any host. */
const APP_LINK = /^(?:https?:\/\/[^/]+)?\/media\//
/** A scheme other than http(s), read after the tidying a browser does (see photoHref). */
const OTHER_SCHEME = /^(?!https?:)[a-z][a-z0-9+.-]*:/i

/** True when a stored value is the app's own photo link (relative or behind any host) in a form parseMediaRef reads. */
export function isAppMediaRef(value: string | null | undefined): value is string {
  return typeof value === 'string' && APP_LINK.test(value) && parseMediaRef(value) !== null
}

/** The public storage link of an object, or null when no storage address is configured. */
function storageLink({ bucket, key }: MediaRef): string | null {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, '')
  return base ? `${base}/storage/v1/object/public/${bucket}/${key}` : null
}

/**
 * The address a reader shows for a stored value, or null for "no photo".
 * Every form of a stored photo or video (public storage link, app link relative or behind any host, bare object name) becomes the
 * relative local route, so a stored host is never loaded. With NEXT_PUBLIC_MEDIA_DIRECT=1 (read at build time) stored photos and
 * videos are served straight from storage instead. Anything else that points at stored media but cannot be read is null, and so is
 * any scheme but http(s), `data:` and `blob:`; external http(s) links, `data:`, `blob:` and bundled paths stay as they are. `bucket`
 * is the column's own bucket, used for bare names only.
 */
export function photoHref(value: string | null | undefined, bucket: MediaBucket = 'photos'): string | null {
  if (!value) return null
  if (value.startsWith('data:') || value.startsWith('blob:')) return value
  const ref = parseMediaRef(value, bucket)
  if (!ref) {
    // A browser drops tabs and line breaks anywhere in an address, and leading spaces and control characters.
    const asBrowser = value.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '')
    return isMediaLike(value) || OTHER_SCHEME.test(asBrowser) ? null : value
  }
  // Read as this literal expression, so the build inlines it into client code.
  return process.env.NEXT_PUBLIC_MEDIA_DIRECT === '1' ? storageLink(ref) : mediaPath(ref)
}

/** For a file leaving the app: every form of a stored photo or video becomes the app's own link, absolute on `appOrigin`; every
 *  other value unchanged. `bucket` is the column's own bucket, used for bare names only. */
export function exportMediaLink<V extends string | null | undefined>(value: V, appOrigin: string, bucket: MediaBucket = 'photos'): V | string {
  const ref = parseMediaRef(value, bucket)
  return ref ? `${appOrigin.replace(/\/+$/, '')}${mediaPath(ref)}` : value
}
