// scripts/lib/photo-thumb-backfill.mjs
// Pure planning half of scripts/storage-cleanup/backfill-photo-thumbs.mjs (PR #1533 part B): which objects of the photos bucket get a
// thumbnail, which existing `.thumb.jpg` objects are trusted, and whether the paged listing is complete. No I/O: unit-tested in
// scripts/__tests__/photo-thumb-backfill.test.ts. The naming comes from lib/storage/photo-thumb.ts (loaded by bare node: erasable TS only).
import { THUMB_SUFFIX, isThumbKey, originalKeyOf, thumbKeyFor } from '../../lib/storage/photo-thumb.ts'

export const BUCKET = 'photos'
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i

/**
 * Why a listed row is NOT a thumbnail candidate, or null when it is one. Every row of the bucket is exactly one of: candidate (null),
 * or skipped for exactly one reason, so listed + skipped === storage_objects_count.
 * Order matters and is part of the contract: a folder placeholder first, then thumbnails (they are inventory for the trust check, not
 * work), then guard-movements/ (their thumbnails are refused by thumbKeyFor and by the INSERT policy), then non-images.
 */
export function skipReason(row) {
  const name = row.name
  if (row.size == null || name.endsWith('/.emptyFolderPlaceholder')) return 'folder'
  if (isThumbKey(name)) return 'thumb'
  if (thumbKeyFor(BUCKET, name) === null) return 'guard-movements'
  const mime = (row.mimetype ?? '').toLowerCase()
  if (mime ? !IMAGE_MIME.has(mime) : !IMAGE_EXT.test(name)) return 'not-image'
  return null
}

/**
 * Trust rule (plan rev 2, B): a thumbnail is trusted iff its original exists AND (the thumbnail's owner is null, i.e. a service-role
 * upload, OR it equals the original's owner). A thumbnail under guard-movements/ is never trusted (its original is leaving the public
 * bucket in part A and thumbKeyFor refuses the prefix). Returns { trusted, reason }.
 */
export function trustThumb(thumb, original) {
  if (thumbKeyFor(BUCKET, originalKeyOf(thumb.name) ?? '') === null) return { trusted: false, reason: 'refused-name' }
  if (!original) return { trusted: false, reason: 'no-original' }
  if (thumb.owner_id == null) return { trusted: true, reason: 'service-role' }
  if (thumb.owner_id === original.owner_id) return { trusted: true, reason: 'same-owner' }
  return { trusted: false, reason: 'owner-mismatch' }
}

/**
 * Plan from the COMPLETE listing of the bucket (rows: name, size, created_at, owner_id, mimetype).
 *   todo        originals (candidates) with no trusted thumbnail; `replace` = an untrusted thumbnail exists and is deleted first
 *   untrusted   every existing thumbnail failing the trust rule: { name, reason } (deleted under --apply; the ones whose original is a
 *               candidate are regenerated through `todo`)
 *   skipped     counts per reason; listed = number of candidates; listed + sum(skipped) === rows.length
 */
export function planBackfill(rows) {
  const byName = new Map(rows.map((r) => [r.name, r]))
  const skipped = { folder: 0, thumb: 0, 'guard-movements': 0, 'not-image': 0 }
  const candidates = []
  const untrusted = []
  const trustedThumbs = new Set()
  for (const r of rows) {
    const why = skipReason(r)
    if (why === null) { candidates.push(r); continue }
    skipped[why]++
    if (why === 'thumb') {   // inventory: judge every existing thumbnail (skipReason checks thumbs BEFORE guard-movements/)
      const t = trustThumb(r, byName.get(originalKeyOf(r.name)))
      if (t.trusted) trustedThumbs.add(r.name)
      else untrusted.push({ name: r.name, reason: t.reason })
    }
  }
  const untrustedNames = new Set(untrusted.map((u) => u.name))
  const todo = []
  for (const c of candidates) {
    const tk = thumbKeyFor(BUCKET, c.name)
    if (trustedThumbs.has(tk)) continue
    todo.push({ name: c.name, thumb: tk, size: c.size, mimetype: c.mimetype ?? null, replace: untrustedNames.has(tk) })
  }
  todo.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return {
    rows: rows.length,
    listed: candidates.length,
    skipped,
    skippedTotal: Object.values(skipped).reduce((a, b) => a + b, 0),
    todo,
    untrusted: untrusted.sort((a, b) => (a.name < b.name ? -1 : 1)),
    alreadyDone: candidates.length - todo.length,
  }
}

/** listed + skipped must equal what storage_objects_count says, else the listing is incomplete (or the bucket changed under the walk). */
export function reconcile(plan, count) {
  const sum = plan.listed + plan.skippedTotal
  return { ok: sum === Number(count) && plan.rows === Number(count), sum, count: Number(count), rows: plan.rows }
}

export { THUMB_SUFFIX }

/**
 * R12-B1: the step AFTER an upload. The backfill downloads an original, makes the thumbnail and uploads it with the service role, which
 * checks nothing; selfie retention (20261019122200) may claim and delete that original in between, and a thumbnail uploaded after the
 * claim would be left public for years. So once the thumbnail is up, look at the ORIGINAL again: if it is gone, or it has a row in the
 * retirement ledger (claimed / removed / marked; a re-used name is rare and only costs a cache object), remove the thumbnail we just made.
 * A thumbnail that slips past this check (the claim lands right after it) is collected by selfie_retention_candidates, which lists a
 * thumbnail whose original has a retention ledger row whatever its age.
 *
 * io = { originalExists(name) -> Promise<boolean>, ledgerRow(name) -> Promise<object|null>, removeThumb(thumbName) -> Promise<void> };
 * each rejects on a transport / permission error. Fails CLOSED: when the check itself errors the thumbnail is removed and the error is thrown
 * (the caller counts a failure and a rerun redoes the thumbnail). Returns { kept: true } or { kept: false, reason: 'original-gone' | 'original-retired' }.
 */
export async function settleAfterUpload(t, io) {
  let exists, ledger
  try {
    ;[exists, ledger] = await Promise.all([io.originalExists(t.name), io.ledgerRow(t.name)])
  } catch (e) {
    await io.removeThumb(t.thumb)
    throw new Error(`post-upload re-check failed, thumbnail removed: ${e?.message ?? e}`)
  }
  if (exists && !ledger) return { kept: true }
  await io.removeThumb(t.thumb)
  return { kept: false, reason: exists ? 'original-retired' : 'original-gone' }
}

/**
 * R13-F1: turn the result of supabase.storage.from(bucket).exists(name) into a boolean. The client answers a missing object with
 * { data: false, error: <StorageError 400/404> } (error is NOT null), so a gone original must read as false, not throw; only an error with
 * data !== false (transport, permission, 5xx) throws, which settleAfterUpload treats as fail-closed.
 */
export function existsResultToBool(r) {
  if (r.error && r.data !== false) throw new Error(`exists: ${r.error.message}`)
  return r.data === true
}
