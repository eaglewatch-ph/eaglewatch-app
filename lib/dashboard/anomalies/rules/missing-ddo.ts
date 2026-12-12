// Drill: active detachments with NO non-voided Duty Detail Order covering today.
// The DDO is filed monthly with the PNP; a missing current-month DDO is a
// compliance gap. Each item deep-links to the detachment's DDO generator.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { ddoCoversToday } from '@/lib/ddo/format'
import { ddoComplianceStatus } from '@/lib/ddo/compliance'
import { getDdoDueDay } from '@/lib/ddo/settings'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { readDetachmentsIdNameStatus } from '../shared-reads'

type DetRow = { id: string; name: string }
type DdoRow = { detachment_id: string; period_start: string; period_end: string; voided_at: string | null }

/** Pure predicate: detachments with no non-voided DDO covering `today`. */
export function detachmentsMissingDdo(dets: DetRow[], ddos: DdoRow[], today: string): DetRow[] {
  const covered = new Set<string>()
  for (const d of ddos) {
    if (d.voided_at) continue
    if (ddoCoversToday(d.period_start, d.period_end, today)) covered.add(d.detachment_id)
  }
  return dets.filter((d) => !covered.has(d.id))
}

const DRILL_HREF = '/dashboard/admin/anomalies/missing-ddo'

const EMPTY_OK: AnomalyResult = {
  key: 'missing-ddo',
  label: 'Detachments missing this month’s DDO',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const missingDdoRule: AnomalyRule = {
  key: 'missing-ddo',
  label: 'Detachments missing this month’s DDO',
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase, today } = ctx

    const { data: allDets, error: detError } = await readDetachmentsIdNameStatus(supabase)
    if (detError) return UNAVAILABLE

    const activeStatuses = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
    const dets: DetRow[] = (allDets ?? []).filter((d) => !!d.status && activeStatuses.has(d.status))
    if (dets.length === 0) return EMPTY_OK

    const { data: ddoRows, error: ddoError } = await (supabase as any)
      .from('detachment_ddos')
      .select('detachment_id, period_start, period_end, voided_at')
      .lte('period_start', today)
      .gte('period_end', today)
      .is('voided_at', null)
    if (ddoError) return UNAVAILABLE

    const missing = detachmentsMissingDdo(dets, (ddoRows ?? []) as DdoRow[], today)

    const dueDay = await getDdoDueDay(supabase as any)
    // Anomaly = compliance gaps PAST grace. Early-month "Due" sites are not flagged.
    const overdue = missing.filter(() => ddoComplianceStatus(false, today, dueDay) === 'overdue')

    const items: AnomalyItem[] = overdue.map((d) => ({
      id: d.id,
      name: d.name,
      subText: 'Overdue — no DDO covering today',
      href: `/dashboard/admin/clients/detachments/${d.id}/ddo`,
      severity: 'warn',
    }))

    const count = items.length
    return {
      key: 'missing-ddo',
      label: 'Detachments missing this month’s DDO',
      classification: 'deployment',
      count,
      severity: count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL_HREF,
    }
  },
}
