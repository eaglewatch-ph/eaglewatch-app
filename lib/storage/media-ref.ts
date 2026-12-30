// lib/storage/media-ref.ts
// Pure, no imports: the ONE TypeScript reader of a stored photo / video reference. Every stored link form goes through parseMediaRef, so
// the object a page shows, a purge removes and a log names is always the same (bucket, key).
//
// Forms accepted, exactly as stored (case-sensitive, nothing trimmed, nothing decoded, no `new URL()`):
//   1. http(s)://<host>/storage/v1/object/(public/)?(photos|videos)/<key>
//   2. /media/<bucket>/<key>, and the same path behind http(s)://<host>
//   3. a bare key (its bucket is the column's own default bucket)
//
// SQL's reader is public.storage_ref_candidates(text, text). It reads the text as stored, and also as a browser would tidy it (which only
// adds names). Nothing is tidied HERE: a trim or a decode could show an object the database clean-up does not see is in use. The contract,
// tested on both sides with media-ref.fixture.json: whenever parseMediaRef returns (bucket, key), storage_ref_candidates returns that same
// pair among its candidates. SQL may return more names (it protects too much on purpose), never fewer.

export type MediaBucket = 'photos' | 'videos'

export interface MediaRef {
  bucket: MediaBucket
  key: string
}

/** Longest object name accepted (the longest stored one is well below it). */
export const MEDIA_KEY_MAX = 200

/** At least two segments of plain characters. No percent sign, so a key is the same bytes in a URL, in a log and in storage. */
const STRICT_KEY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/
const STORAGE_URL = /^https?:\/\/[^/]+\/storage\/v1\/object\/(?:public\/)?(photos|videos)\/(.+)$/
const APP_LINK = /^(?:https?:\/\/[^/]+)?\/media\/(photos|videos)\/(.+)$/
/** Another (private) bucket's reference form: lib/movements/attachment-ref.ts reads it, never this file. */
const OTHER_BUCKET_PREFIX = 'movement-documents/'

/** True for an object name this app can show, sign, log and remove without any encoding. */
export function isStrictMediaKey(key: string): boolean {
  return key.length <= MEDIA_KEY_MAX && STRICT_KEY.test(key) && !key.split('/').some((s) => s === '.' || s === '..')
}

/** The object a stored reference names, or null when it is not one of our photo / video references in a form listed above. */
export function parseMediaRef(value: string | null | undefined, defaultBucket: MediaBucket = 'photos'): MediaRef | null {
  if (typeof value !== 'string') return null
  const m = STORAGE_URL.exec(value) ?? APP_LINK.exec(value)
  if (m) return isStrictMediaKey(m[2]) ? { bucket: m[1] as MediaBucket, key: m[2] } : null
  if (value.startsWith(OTHER_BUCKET_PREFIX)) return null
  // A bare key. Every other URL, `data:` and `blob:` holds a character the strict key refuses (a colon, a leading slash).
  return isStrictMediaKey(value) ? { bucket: defaultBucket, key: value } : null
}

/**
 * True when a value points at a stored object's address in ANY spelling, even one parseMediaRef refuses. A reader shows its "no photo"
 * state for such a value instead of rendering it: whatever renders one of our objects has a parsed key. Tabs, line breaks and backslashes
 * are read the way a browser reads them in an address.
 */
export function isMediaLike(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false
  const asBrowser = value.replace(/[\t\n\r]/g, '').replace(/\\/g, '/')
  return /\/storage\/v1\//i.test(asBrowser) || /\/media\//i.test(asBrowser)
}

/** The app link of an object: `/media/<bucket>/<key>`. */
export function mediaPath(ref: MediaRef): string {
  return `/media/${ref.bucket}/${ref.key}`
}

/** True only for the relative app link in its one exact spelling, the only new spelling a write may store. */
export function isCanonicalMediaLink(value: string | null | undefined): boolean {
  const ref = parseMediaRef(value)
  return ref !== null && mediaPath(ref) === value
}

/** One comparison key per object, whatever form it is stored in; the raw value when it is not one of our references. */
export function sameMediaKey(value: string, defaultBucket: MediaBucket = 'photos'): string {
  const ref = parseMediaRef(value, defaultBucket)
  return ref ? `${ref.bucket}/${ref.key}` : value
}

/**
 * Where the uploader's id sits in an object name: bucket + folder -> 1-based segment. The longest matching folder wins.
 * Folders with no uploader id in the name, on purpose not listed: soundoffs (import), dar-evidence, guard-movements, discipline.
 */
export const MEDIA_OWNER_SEGMENT: Readonly<Record<MediaBucket, Readonly<Record<string, number>>>> = {
  photos: {
    'guard-soundoffs': 2,
    'sa-soundoffs': 2,
    'deployment-soundoffs': 2,
    uir: 2,
    'sa-inspections-sp': 2,
    'sa-inspections-det': 2,
    'sa-inspections-planet-sports-sp': 2,
    'sa-inspections-planet-sports-det': 2,
    'sa-other-activities': 2,
    incidents: 2,
    'incidents/cctv': 3,
    idof: 2,
    detachments: 2,
    'daily-reports': 2,
    'post-inspections': 2,
    employees: 2,
    'guard-requests/letter': 3,
    'guard-requests/ticket': 3,
  },
  videos: {
    'incidents/video': 3,
  },
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The listed folder an object name sits in (the longest one that matches), or null when it is in none. */
export function mediaFolder(bucket: MediaBucket, key: string): string | null {
  if (!isStrictMediaKey(key)) return null
  const segments = key.split('/')
  for (let n = segments.length - 1; n > 0; n--) {
    const folder = segments.slice(0, n).join('/')
    if (Object.hasOwn(MEDIA_OWNER_SEGMENT[bucket], folder)) return folder
  }
  return null
}

/**
 * The uploader's profile id written in an object name, or null (unknown folder, the segment is not an id, or nothing follows it).
 * A thumbnail sits next to its original, so it has the same owner.
 */
export function mediaOwnerId(bucket: MediaBucket, key: string): string | null {
  const folder = mediaFolder(bucket, key)
  if (folder === null) return null
  const segments = key.split('/')
  const at = MEDIA_OWNER_SEGMENT[bucket][folder]
  const id = segments[at - 1]
  return segments.length > at && UUID.test(id) ? id : null
}
