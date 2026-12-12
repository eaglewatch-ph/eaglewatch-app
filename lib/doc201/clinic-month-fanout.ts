// lib/doc201/clinic-month-fanout.ts
//
// Month-end supervisor nudge fan-out. Driven by the weekly medical digest cron
// via planClinicNudge — normally the last run of the month (targeting next
// month), or an early-next-month catch-up when that run was missed (targeting
// the current month). One notifySupervisors call per detachment with guards due
// in `targetMonth`; the caller's CAS claim guarantees only one of the two paths
// ever reaches this function for a given month.
//
// Volume: roughly the number of detachments with medical dues in that month
// (~50-100), once a month — well under any fan-out cap.

import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { monthBoundsPHT } from '@/lib/datetime/pht'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { createDigestRunCadence } from '@/lib/notifications/digest-cadence'
import { buildClinicMonthMessage } from './clinic-month'
import { medicalTypeIds } from './medical-reader'

/* eslint-disable @typescript-eslint/no-explicit-any */

const INACTIVE_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`
const KIND = 'document.clinic_month'

export async function runClinicMonthNudge(
  supabase: any,
  targetMonth: string,
): Promise<{ detachments: number; guards: number; errors: number }> {
  const { ids: typeIds } = await medicalTypeIds(supabase)
  if (typeIds.length === 0) return { detachments: 0, guards: 0, errors: 0 }

  const { from, to } = monthBoundsPHT(targetMonth)
  const rows = await fetchAllRows<any>(() =>
    supabase
      .from('v_expiring_document_records')
      .select('detachment_id, employee_id, employee_name')
      .in('document_type_id', typeIds)
      .gte('expiry_date', from)
      .lt('expiry_date', to)
      .is('pending_renewal_id', null)
      .not('employee_status', 'in', INACTIVE_LIST)
      .not('detachment_id', 'is', null),
  )

  // One entry per guard per detachment — a guard with BOTH APE and Chest PA
  // due next month is one person to schedule, not two.
  const byDet = new Map<string, Map<string, string>>()
  for (const r of rows) {
    const det = r.detachment_id as string
    if (!byDet.has(det)) byDet.set(det, new Map())
    byDet.get(det)!.set(r.employee_id as string, (r.employee_name as string) ?? 'Unnamed guard')
  }

  // Owner's cadence dial on the Email Notification Controls page. Claimed once
  // per run (not per detachment) so one held/off decision applies to the whole
  // fan-out. 'off' suppresses the EMAIL leg only — the in-app notification
  // still reaches every supervisor, matching the doctrine the other digests
  // follow. Seeded cadence is null => gate returns send:true, so the default
  // behaviour is unchanged until the owner touches the dial. A granted slot is given back after the loop when no detachment's email
  // went out and no notify threw (#1996); a throw keeps it (an email may already have left).
  const cadence = createDigestRunCadence('supervisor', KIND)
  const gate = await cadence.gate()
  const restrictChannels = gate.send ? undefined : (['in_app'] as const)

  let detachments = 0
  let guards = 0
  let errors = 0
  for (const [detachmentId, guardMap] of byDet) {
    const names = [...guardMap.values()].sort((a, b) => a.localeCompare(b))
    const msg = buildClinicMonthMessage(targetMonth, names)
    if (!msg) continue
    try {
      await cadence.send(() => notifySupervisors({
        allFailed: 'queue',
        type: KIND,
        priority: 'medium',
        detachmentId,
        title: msg.title,
        body: msg.body,
        payload: { month: targetMonth, count: names.length },
        ...(restrictChannels ? { restrictChannels: [...restrictChannels] } : {}),
        // Stable per target month and site: a retry after the slot was released cannot email a supervisor twice (#1995).
        idempotencyBase: `${KIND}:${targetMonth}:${detachmentId}`,
      }))
      detachments += 1
      guards += names.length
    } catch (e) {
      console.error('[clinic-month] notify failed', { detachmentId, error: e })
      errors += 1
    }
  }
  await cadence.finish()
  return { detachments, guards, errors }
}
