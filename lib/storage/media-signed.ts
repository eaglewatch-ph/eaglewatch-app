// lib/storage/media-signed.ts
// Short-lived storage links for stored photos and videos, made with the service role. NEITHER function says who may see an object:
// the caller decides that first, on every request (canOpenMedia), and signSharedMedia decides for a shared report.
import 'server-only'
import { unstable_cache } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { withTimeout } from '@/lib/with-timeout'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { isMediaStaff } from './media-access'
import { photoHref } from './media-href'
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
 * they leave. Nobody signs in through this, it only says whose file a shared report may show. A failed read names nobody, and so does
 * one not done by `deadline` (epoch ms), when the caller has one.
 */
async function staffUploadersAmong(ids: string[], deadline?: number): Promise<Set<string>> {
  try {
    const read = selectInChunksStrict<{ id: string; roles: string[] | null }>(ids, (chunk) =>
      // profile-roles-ok: the uploader of a stored file, not the caller; no access is granted to that account
      createAdminClient().from('profiles').select('id, roles').in('id', chunk))
    const rows = await (deadline === undefined ? read : withTimeout(read, Math.max(0, deadline - Date.now()), 'uploader role read timed out'))
    return new Set(rows.filter((row) => isMediaStaff(row.roles ?? [])).map((row) => row.id))
  } catch (error) {
    console.error('[media] could not read uploader roles for a shared report', { error })
    return new Set()
  }
}

/**
 * Which stored values may leave the app as part of one report, in order: the object each names, or null. One rule for every stored form
 * (public link, bare name, the app's own link): the right bucket, a folder allowed for this kind of report, and an uploader who is the
 * report's submitter (or, where staff may edit the report, anyone holding a staff role). A value that is not one of our references is null.
 */
export async function admitReportMedia({ values, bucket, allowedFolders, ownerId, staffUploaderAllowed, staffLookupDeadline }: {
  values: readonly (string | null | undefined)[]
  /** The column's bucket, also the one a bare name is in: a link naming the other bucket is refused. */
  bucket: MediaBucket
  /** Folders of this report kind, matched whole ('incidents' does not allow 'incidents/cctv'). */
  allowedFolders: readonly string[]
  /** The report row's submitter. */
  ownerId: string | null
  staffUploaderAllowed: boolean
  /** Epoch ms after which the read of uploader roles is given up, as a failed read. Only a caller with a time limit passes it. */
  staffLookupDeadline?: number
}): Promise<(MediaRef | null)[]> {
  const items = values.map((value) => {
    const ref = parseMediaRef(value, bucket)
    if (!ref) return null
    const folder = mediaFolder(ref.bucket, ref.key)
    const uploader = mediaOwnerId(ref.bucket, ref.key)
    if (ref.bucket !== bucket || folder === null || !allowedFolders.includes(folder) || uploader === null) return null
    return { ref, uploader }
  })

  const others = staffUploaderAllowed
    ? [...new Set(items.flatMap((item) => (item && item.uploader !== ownerId ? [item.uploader] : [])))]
    : []
  const staff = others.length > 0 ? await staffUploadersAmong(others, staffLookupDeadline) : new Set<string>()

  return items.map((item) => (item && (item.uploader === ownerId || staff.has(item.uploader)) ? item.ref : null))
}

/**
 * The media of ONE shared report, in order: an address, or null for "left out". Call it only after the share token is checked.
 * Every stored reference of ours is signed only when the object belongs to the report (admitReportMedia); left out means left out,
 * there is no other address to fall back to. An external link is shown as before.
 */
export async function signSharedMedia(report: Parameters<typeof admitReportMedia>[0]): Promise<(string | null)[]> {
  const { values, bucket } = report
  const admitted = await admitReportMedia(report)
  const shown = await Promise.all(values.map(async (value, i) => {
    if (!parseMediaRef(value, bucket)) return photoHref(value, bucket)
    const ref = admitted[i]
    if (!ref) return null
    const signed = await getHourlySignedUrl(ref.bucket, ref.key)
    return 'url' in signed ? signed.url : null
  }))

  const count = values.filter((value, i) => shown[i] === null && (parseMediaRef(value, bucket) !== null || isMediaLike(value))).length
  if (count > 0) console.warn('[media] left stored files out of a shared report', { kind: bucket, count })
  return shown
}
