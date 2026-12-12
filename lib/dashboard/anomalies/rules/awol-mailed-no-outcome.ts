import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAwolSettings } from '@/lib/awol/settings'
import { awaitingOutcome, returnedAgingDays } from '@/lib/awol/returned-queue'

const DRILL_HREF = '/dashboard/admin/deployment/awol-notices/active?filter=no_outcome'
const ORDINALS = ['1st', '2nd', '3rd', '4th']
const SELECT = 'id, employee_id, employees(full_name, guard_code), awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_reason, returned_resolution)'
const CLOSED_CASE_LOOKBACK_MS = 60 * 24 * 3600 * 1000

const EMPTY_OK: AnomalyResult = {
  key: 'awol-mailed-no-outcome',
  label: 'AWOL letters mailed — no delivery outcome',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const awolMailedNoOutcomeRule: AnomalyRule = {
  key: 'awol-mailed-no-outcome',
  label: 'AWOL letters mailed — no delivery outcome',
  classification: 'deployment',
  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    try {
      const settings = await getAwolSettings()
      const sb: any = createAdminClient()
      const lookbackIso = new Date(
        new Date(ctx.today + 'T00:00:00Z').getTime() - CLOSED_CASE_LOOKBACK_MS,
      ).toISOString()
      const [openRes, closedRes] = await Promise.all([
        sb.from('awol_cases').select(SELECT).is('closed_at', null).not('confirmed_at', 'is', null),
        sb.from('awol_cases').select(SELECT).eq('outcome', 'permanent').gte('closed_at', lookbackIso),
      ])
      if (openRes.error) throw openRes.error
      if (closedRes.error) throw closedRes.error
      const scoped: { case: any; isOpen: boolean }[] = [
        ...((openRes.data as any[]) ?? []).map((c) => ({ case: c, isOpen: true })),
        ...((closedRes.data as any[]) ?? []).map((c) => ({ case: c, isOpen: false })),
      ]
      const items: AnomalyItem[] = []
      for (const { case: c, isOpen } of scoped) {
        const q = (c.awol_notices ?? []).map((x: any) => ({
          id: x.id, sequence: x.sequence, dateSent: x.date_sent, deliveryStatus: x.delivery_status,
          returnedResolution: x.returned_resolution ?? null, returnedAt: x.returned_at ?? null,
        }))
        const hit = awaitingOutcome(q, ctx.today, settings.mailedStaleDays)
        if (!hit) continue
        const days = hit.dateSent ? (returnedAgingDays(hit.dateSent, ctx.today) ?? 0) : 0
        items.push({
          id: hit.id,
          name: c.employees?.full_name ?? '(unnamed guard)',
          subText: `${ORDINALS[hit.sequence - 1] ?? `#${hit.sequence}`} letter · mailed ${hit.dateSent ?? '—'} · no outcome recorded (${days}d)`,
          href: isOpen
            ? `/dashboard/admin/deployment/awol-notices/active?employeeId=${c.employee_id}`
            : `/dashboard/admin/deployment/awol-notices/resolved?employeeId=${c.employee_id}`,
          severity: 'warn',
        })
      }
      return {
        ...EMPTY_OK,
        count: items.length,
        severity: items.length === 0 ? 'ok' : 'warn',
        items,
      }
    } catch {
      return UNAVAILABLE
    }
  },
}
