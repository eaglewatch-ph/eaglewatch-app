import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAwolSettings } from '@/lib/awol/settings'
import { needsFollowUp, returnedAgingDays, agingTone } from '@/lib/awol/returned-queue'

const DRILL_HREF = '/dashboard/admin/deployment/awol-notices/active?filter=returned'
const ORDINALS = ['1st', '2nd', '3rd', '4th']

const EMPTY_OK: AnomalyResult = {
  key: 'awol-letters-returned',
  label: 'AWOL letters returned — follow up',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const awolLettersReturnedRule: AnomalyRule = {
  key: 'awol-letters-returned',
  label: 'AWOL letters returned — follow up',
  classification: 'deployment',
  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    try {
      const settings = await getAwolSettings()
      const sb: any = createAdminClient()
      const { data: cases, error } = await sb
        .from('awol_cases')
        .select('id, employee_id, employees(full_name, guard_code), awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_reason, returned_resolution)')
        .is('closed_at', null)
        .not('confirmed_at', 'is', null)
      if (error) throw error
      const items: AnomalyItem[] = []
      let anyRed = false
      for (const c of (cases as any[]) ?? []) {
        const q = (c.awol_notices ?? []).map((x: any) => ({
          id: x.id, sequence: x.sequence, dateSent: x.date_sent, deliveryStatus: x.delivery_status,
          returnedResolution: x.returned_resolution ?? null, returnedAt: x.returned_at ?? null,
        }))
        const fu = needsFollowUp(q, null)
        if (!fu) continue
        const days = returnedAgingDays(fu.returnedAt, ctx.today) ?? 0
        const tone = agingTone(days, { amberDays: settings.returnedAmberDays, redDays: settings.returnedRedDays })
        if (tone === 'red') anyRed = true
        const raw = (c.awol_notices ?? []).find((x: any) => x.id === fu.id)
        items.push({
          id: fu.id,
          name: c.employees?.full_name ?? '(unnamed guard)',
          subText: `${ORDINALS[fu.sequence - 1] ?? `#${fu.sequence}`} letter · returned ${fu.returnedAt ?? '—'} · ${raw?.returned_reason ?? ''} · ${days}d`,
          href: `/dashboard/admin/deployment/awol-notices/active?employeeId=${c.employee_id}`,
          severity: tone === 'red' ? 'danger' : 'warn',
        })
      }
      return {
        ...EMPTY_OK,
        count: items.length,
        severity: items.length === 0 ? 'ok' : anyRed ? 'danger' : 'warn',
        items,
      }
    } catch {
      return UNAVAILABLE
    }
  },
}
