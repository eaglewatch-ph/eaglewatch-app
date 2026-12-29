// lib/storage/media-signed.ts
// Short-lived storage links for stored photos and videos, made with the service role. NEITHER function says who may see an object:
// the caller decides that first, on every request (canOpenMedia), and signSharedMedia decides for a shared report.
import 'server-only'
import { unstable_cache } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { isMediaStaff } from './media-access'
import { isAppMediaRef, photoHref } from './media-href'
import { isMediaLike, mediaFolder, mediaOwnerId, parseMediaRef, type MediaBucket, type MediaRef } from './media-ref'

/** How long a signed link works. It is reused for at most one clock hour, so a link handed out has at least an hour left. */
const SIGNED_LINK_SECONDS = 2 * 60 * 60
const HOUR_MS = 60 * 60 * 1000

export type SignedMediaUrl = { url: string } | { error: 'missing' | 'unavailable' }

function isMissingObject(error: unknown): boolean {
  const e = error as { status?: unknown; statusCode?: unknown } | null
  return e?.status === 404 || String(e?.statusCode) === '404'
}

/** The signed link of an object, the same one for every caller within a clock hour. A failure is never cached. */
export async function getHourlySignedUrl(bucket: MediaBucket, key: string, now: number = Date.now()): Promise<SignedMediaUrl> {
  const sign = unstable_cache(
    async () => {
      const { data, error } = await createAdminClient().storage.from(bucket).createSignedUrl(key, SIGNED_LINK_SECONDS)
      // Thrown, not returned: unstable_cache would keep a returned failure for the hour.
      if (error || !data?.signedUrl) throw error ?? new Error('storage returned no signed link')
      return data.signedUrl
    },
    ['media-signed-url', bucket, key, String(Math.floor(now / HOUR_MS))],
    { revalidate: HOUR_MS / 1000 },
  )
  try {
    return { url: await sign() }
  } catch (error) {
    if (isMissingObject(error)) return { error: 'missing' }
    console.error('[media] could not sign a stored object', { kind: bucket, error })
    return { error: 'unavailable' }
  }
}

/**
 * Which of these uploaders hold a staff role, whatever their account status today: a photo staff put on a report stays on it after
 * they leave. Nobody signs in through this, it only says whose file a shared report may show. A failed read names nobody.
 */
async function staffUploadersAmong(ids: string[]): Promise<Set<string>> {
  try {
    const rows = await selectInChunksStrict<{ id: string; roles: string[] | null }>(ids, (chunk) =>
      // profile-roles-ok: the uploader of a stored file, not the caller; no access is granted to that account
      createAdminClient().from('profiles').select('id, roles').in('id', chunk))
    return new Set(rows.filter((row) => isMediaStaff(row.roles ?? [])).map((row) => row.id))
  } catch (error) {
    console.error('[media] could not read uploader roles for a shared report', { error })
    return new Set()
  }
}

/**
 * The media of ONE shared report, in order: an address, or null for "left out". Call it only after the share token is checked.
 * A public link, a bare name or an external link is shown as before. The app's own link is signed only when the object belongs to
 * the report: the right bucket, a folder allowed for this kind of report, and an uploader who is the report's submitter (or, where
 * staff may edit the report, anyone holding a staff role). Left out means left out: there is no other address to fall back to.
 */
export async function signSharedMedia({ values, bucket, allowedFolders, ownerId, staffUploaderAllowed }: {
  values: readonly (string | null | undefined)[]
  /** The column's bucket: an app link naming the other bucket is left out. */
  bucket: MediaBucket
  /** Folders of this report kind, matched whole ('incidents' does not allow 'incidents/cctv'). */
  allowedFolders: readonly string[]
  /** The report row's submitter. */
  ownerId: string | null
  staffUploaderAllowed: boolean
}): Promise<(string | null)[]> {
  const items = values.map((value): { shown: string | null } | { ref: MediaRef; uploader: string } => {
    if (!isAppMediaRef(value)) return { shown: photoHref(value, bucket) }
    const ref = parseMediaRef(value)!
    const folder = mediaFolder(ref.bucket, ref.key)
    const uploader = mediaOwnerId(ref.bucket, ref.key)
    if (ref.bucket !== bucket || folder === null || !allowedFolders.includes(folder) || uploader === null) return { shown: null }
    return { ref, uploader }
  })

  const others = staffUploaderAllowed
    ? [...new Set(items.flatMap((item) => ('uploader' in item && item.uploader !== ownerId ? [item.uploader] : [])))]
    : []
  const staff = others.length > 0 ? await staffUploadersAmong(others) : new Set<string>()

  const shown = await Promise.all(items.map(async (item) => {
    if ('shown' in item) return item.shown
    if (item.uploader !== ownerId && !staff.has(item.uploader)) return null
    const signed = await getHourlySignedUrl(item.ref.bucket, item.ref.key)
    return 'url' in signed ? signed.url : null
  }))

  const count = values.filter((value, i) => shown[i] === null && (isAppMediaRef(value) || isMediaLike(value))).length
  if (count > 0) console.warn('[media] left stored files out of a shared report', { kind: bucket, count })
  return shown
}
