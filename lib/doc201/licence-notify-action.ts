// lib/doc201/licence-notify-action.ts
//
// What the two "Notify now" server actions (admin Licences tab, supervisor portal) share AFTER their own gate and scope decisions: the id
// validation (1..50 distinct guard ids), the send + summary line, the audit event, and the fixed error texts. Not a 'use server' module:
// each action file owns its authorization (h13) and calls this with the ids the caller may act on.
import 'server-only'
import { logAuditEvent } from '@/lib/audit-log'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { LicenceNoticeBusyError } from './licence-notice-sweep'
import { runLicenceNotifyNow } from './licence-notify-now'
import {
  MAX_NOTIFY_NOW, NOTIFY_NOW_BUSY_MESSAGE, NOTIFY_NOW_FAILED_MESSAGE, NOTIFY_NOW_TOO_MANY_MESSAGE,
  isRefusedStatus, summarizeNotifyNow, type NotifyNowResult,
} from './licence-notify-summary'

export type NotifyNowActionResult =
  | { ok: true; data: { results: NotifyNowResult[]; summary: string } }
  | { error: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseNotifyIds(raw: unknown): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || !UUID_RE.test(x))) return { ok: false, error: 'Pick the guards from the list and try again.' }
  const ids = [...new Set(raw as string[])]
  if (ids.length === 0) return { ok: false, error: 'Tick at least one guard.' }
  if (ids.length > MAX_NOTIFY_NOW) return { ok: false, error: NOTIFY_NOW_TOO_MANY_MESSAGE }
  return { ok: true, ids }
}

/** `ids` = the guards the caller may act on (sent to SQL); `outOfScope` = ticked guards refused here, never sent to SQL. */
export async function sendLicenceNotifyNow(i: { actorUserId: string; ids: string[]; outOfScope: string[] }): Promise<NotifyNowActionResult> {
  let batchKey: string | null = null
  let sent: NotifyNowResult[] = []
  if (i.ids.length > 0) {
    try {
      const r = await runLicenceNotifyNow(createAdminClient(), { actorUserId: i.actorUserId, employeeIds: i.ids, today: todayPHT() })
      batchKey = r.batchKey
      sent = r.results
    } catch (e) {
      if (e instanceof LicenceNoticeBusyError) return { error: NOTIFY_NOW_BUSY_MESSAGE }
      if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
      console.error('[doc201-licence-notify] failed', { code: 'notify_now' })
      return { error: NOTIFY_NOW_FAILED_MESSAGE }
    }
  }
  const results = [...sent, ...i.outOfScope.map((employeeId): NotifyNowResult => ({ employeeId, status: 'out_of_scope' }))]
  const count = (pred: (r: NotifyNowResult) => boolean) => results.filter(pred).length
  await logAuditEvent({
    action: 'doc201_licence.notify_now',
    resourceType: 'employees',
    metadata: {
      batch_key: batchKey, count: results.length,
      sent: count((r) => r.status === 'sent'), queued: count((r) => r.status === 'queued'), refused: count((r) => isRefusedStatus(r.status)),
    },
  })
  return { ok: true, data: { results, summary: summarizeNotifyNow(results) } }
}

/** The ids of `ids` that are in `listed` (the filtered list), at most `max` of them asked about. */
export function intersectListed(listed: readonly { employeeId: string }[], ids: readonly string[], max = 200): { ok: true; data: string[] } | { error: string } {
  if (!Array.isArray(ids) || ids.length > max || ids.some((x) => typeof x !== 'string')) return { error: `Ask about at most ${max} guards at a time.` }
  const set = new Set(listed.map((r) => r.employeeId))
  return { ok: true, data: ids.filter((id) => set.has(id)) }
}
