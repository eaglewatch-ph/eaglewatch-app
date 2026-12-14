// lib/soundoff/end-edit-gate.ts
//
// #3342: the app-side belt in front of edit_guard_soundoff_locked for a material End change. Fresh service-role reads (the End's linked reports,
// the caller's own employee ids) feed endEditAccess, so a refusal the database would give comes back as a fixed message before the RPC call.
// The database stays the authority (it re-judges under its locks); this is the early answer, and the cover while an old database is live.
// Fails closed: an unreadable answer is 'unreadable', never 'ok'.
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { getRequestNow } from '@/lib/datetime/request-now'
import { endEditAccess, type EndEditRight, type EndEditStatus } from '@/lib/soundoff/end-edit-window'

export async function readEndEditStatus(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  a: {
    actorId: string
    right: EndEditRight
    soundoffId: string
    guardId: string
    submittedAt: string
    /** The store (post) the End would have after the edit. */
    storeId: string | null
    /** A staff correction carries an edit_reason_code. */
    hasReason: boolean
  },
): Promise<EndEditStatus | 'unreadable'> {
  const [own, ext, und] = await Promise.all([
    loadOwnEmployeeIds(admin, a.actorId),
    admin.from('duty_extensions').select('review_status').eq('soundoff_id', a.soundoffId),
    admin.from('undertime_reports').select('review_status').eq('soundoff_id', a.soundoffId),
  ])
  if (!own.ok || ext.error || und.error) return 'unreadable'
  const statuses = [...(ext.data ?? []), ...(und.data ?? [])].map((r: { review_status: string }) => r.review_status)
  const linkedReports = statuses.some((st) => st === 'pending') ? 'pending' : statuses.length > 0 ? 'decided' : 'none'
  const submittedAtMs = Date.parse(a.submittedAt)
  if (Number.isNaN(submittedAtMs)) return 'unreadable'
  return endEditAccess({
    right: a.right, material: true, ownsRecord: own.ids.has(a.guardId), submittedAtMs, nowMs: getRequestNow(),
    linkedReports, storeId: a.storeId, hasReason: a.hasReason,
  })
}
