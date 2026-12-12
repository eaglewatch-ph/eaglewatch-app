// Pure helpers for the weekly admin drift-digest cron. No DB / no server deps so
// the cron route and unit tests can both call them.
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

/** Order-independent fingerprint of a drift set — sorted, unique
 *  `${detachmentId}:${shift}` keys joined. Drives "fire only when the set
 *  changed since the last digest". */
export function driftFingerprint(stores: DriftingStore[]): string {
  return [...new Set(stores.map((s) => `${s.detachmentId}:${s.shift}`))].sort().join(',')
}

export interface DigestDecision { fire: boolean; fingerprint: string; count: number }

/** Send the digest only when there IS drift AND the set changed since last time. */
export function decideDigest(stores: DriftingStore[], lastFingerprint: string): DigestDecision {
  const fingerprint = driftFingerprint(stores)
  const count = stores.length
  return { fire: count > 0 && fingerprint !== lastFingerprint, fingerprint, count }
}

/** Notification title + body. Lists up to 5 unique detachment names; the deep
 *  link is supplied by the notification href, not inline text. */
export function buildDriftDigestMessage(stores: DriftingStore[]): { title: string; body: string } {
  const n = stores.length
  // Count detachments by id (not name) — two stores can share a name (e.g. the
  // "Mcdo Roving" variants), which would otherwise under-count.
  const detachmentCount = new Set(stores.map((s) => s.detachmentId)).size
  const names = [...new Set(stores.map((s) => s.name))]
  const shown = names.slice(0, 5)
  const more = names.length - shown.length
  const list = shown.join(', ') + (more > 0 ? `, +${more} more` : '')
  return {
    title: `Duty window ↔ IDOF drift: ${n} store-shift${n === 1 ? '' : 's'}`,
    body: `${detachmentCount} detachment${detachmentCount === 1 ? '' : 's'} have a duty window that disagrees with the authorized IDOF hours: ${list}. Open the drift list to review and resolve.`,
  }
}
