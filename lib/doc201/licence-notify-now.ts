// lib/doc201/licence-notify-now.ts
//
// "Notify now" (the licence lists): enqueue a MANUAL batch for the ticked guards, deliver it at once (runLicenceNoticeSweep in manual mode),
// and tell each guard what happened. The per-guard status is read from the database (doc201_licence_notice_batch_outcome: judged only
// from that guard's own participating members, so a dropped guard never inherits a shared row's state) and falls back to the enqueue's own
// verdict for guards that got no member row (recently_sent, already_queued, out_of_scope, no_recipient, disabled, not_eligible).
// Never "sent" unless something was really delivered: an email-only registry setting whose email did not go out is `not_sent`.
import 'server-only'
import { randomUUID } from 'node:crypto'
import { runLicenceNoticeSweep } from './licence-notice-sweep'
import { MAX_NOTIFY_NOW, type NotifyNowResult, type NotifyNowStatus } from './licence-notify-summary'

export { MAX_NOTIFY_NOW }
export type { NotifyNowStatus, NotifyNowResult }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

type OutcomeRow = { employee_id: string; status: string; guard_delivered: boolean | null; oversight_delivered: boolean | null }

const OUTCOME_STATUSES: readonly string[] = ['sent', 'queued', 'failed', 'not_eligible', 'not_sent']
const ENQUEUE_STATUSES: readonly string[] = ['queued', 'recently_sent', 'already_queued', 'not_eligible', 'out_of_scope', 'no_recipient', 'disabled']

export async function runLicenceNotifyNow(
  sb: AdminClient, i: { actorUserId: string; employeeIds: string[]; today: string },
): Promise<{ batchKey: string; results: NotifyNowResult[] }> {
  const batchKey = `manual:${randomUUID()}`
  const sweep = await runLicenceNoticeSweep(sb, { today: i.today, actorUserId: i.actorUserId, employeeIds: i.employeeIds, batchKey })
  const { data, error } = await sb.rpc('doc201_licence_notice_batch_outcome', { p_batch_key: batchKey })
  if (error) throw new Error('doc201_licence_notice_batch_outcome failed')
  const outcome = new Map<string, OutcomeRow>(((Array.isArray(data) ? data : []) as OutcomeRow[]).map((o) => [o.employee_id, o]))
  const enqueued = new Map(sweep.results.map((r) => [r.employeeId, r.status]))

  const results = i.employeeIds.map((employeeId): NotifyNowResult => {
    const o = outcome.get(employeeId)
    if (o && OUTCOME_STATUSES.includes(o.status)) {
      const guardDelivered = o.guard_delivered === true
      const oversightDelivered = o.oversight_delivered === true
      // A "sent" with nothing delivered would be a lie: report it as not sent.
      if (o.status === 'sent' && !guardDelivered && !oversightDelivered) return { employeeId, status: 'not_sent' }
      return o.status === 'sent'
        ? { employeeId, status: 'sent', guardDelivered, oversightDelivered }
        : { employeeId, status: o.status as NotifyNowStatus }
    }
    const e = enqueued.get(employeeId)
    // 'queued' with no member row: the guard was accepted but nothing participates (e.g. every channel off for its stage).
    if (e && e !== 'queued' && ENQUEUE_STATUSES.includes(e)) return { employeeId, status: e as NotifyNowStatus }
    return { employeeId, status: 'not_sent' }
  })
  return { batchKey, results }
}
