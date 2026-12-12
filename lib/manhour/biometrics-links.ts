// lib/manhour/biometrics-links.ts — deep links into the admin Biometrics Audit
// list. `det` is the same query param the list's CSV/PDF exports already read.
import { UUID_RE } from '@/lib/uuid'

export const BIOMETRICS_AUDIT_PATH = '/dashboard/admin/manhour/biometrics'
export const CROSSCHECK_TRENDS_PATH = '/dashboard/admin/manhour/crosscheck-trends'

export function isDetachmentId(v: string | null | undefined): v is string {
  return typeof v === 'string' && UUID_RE.test(v)
}

/** Biometrics Audit list filtered to one detachment's uploads, or null when the
 *  key is not a detachment id (e.g. an unresolved trend group key). */
export function biometricsForDetachmentHref(detachmentId: string): string | null {
  return isDetachmentId(detachmentId)
    ? `${BIOMETRICS_AUDIT_PATH}?det=${encodeURIComponent(detachmentId)}`
    : null
}
