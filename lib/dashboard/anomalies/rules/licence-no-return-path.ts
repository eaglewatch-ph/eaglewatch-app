import type { AnomalyCtx, AnomalyResult, AnomalyRule } from '../types'
import { formatStatus } from '@/app/dashboard/supervisors-portal/roster/constants'

// Expired-licence duty block (plan 2026-11-17-licence-duty-block, Task 7, rev 5 F7): a person on a loan, a leave or a day-off whose security
// licence is expired or has no date cannot be returned to duty by the automatic paths (the return would be a posting). The standing count lives
// here. Admin tier only: licence_posting_gap returns rows to an active admin tier and to nobody else; an RPC that does not exist yet (the app
// deploys before the migration) or fails reads as "nothing to report" so a missing function never breaks the dashboard.
const KEY = 'licence-no-return-path'
const LABEL = 'Licence blocks a return'
const DRILL = '/dashboard/supervisors-portal/roster'
const CLASSIFICATION = 'operations' as const

type GapRow = { employee_id?: unknown; full_name?: unknown; guard_code?: unknown; status?: unknown; stuck_day_off?: unknown }

const BY_HAND = 'A Deployment editor can complete the return by hand with a reason; no need to file it again.'

export const licenceNoReturnPathRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const base = { key: KEY, label: LABEL, classification: CLASSIFICATION, drillHref: DRILL }
    const { data, error } = await (ctx.supabase as any).rpc('licence_posting_gap', { p_today: ctx.today })
    if (error) {
      const code = (error as { code?: string }).code
      if (code !== 'PGRST202' && code !== '42883') console.warn('[licence-no-return-path] read failed', { code })
      return { ...base, count: 0, severity: 'ok', items: [] }
    }
    const rows = (Array.isArray(data) ? data : []) as GapRow[]
    const items = rows
      .filter((r) => typeof r.employee_id === 'string')
      .map((r) => {
        const stuck = r.stuck_day_off === true
        const status = typeof r.status === 'string' ? formatStatus(r.status) : 'Out'
        const code = typeof r.guard_code === 'string' && r.guard_code ? ` (${r.guard_code})` : ''
        return {
          id: r.employee_id as string,
          name: `${typeof r.full_name === 'string' && r.full_name ? r.full_name : 'Unnamed'}${code}`,
          subText: stuck
            ? `${status}: the automatic return after the day off is stuck on the licence. ${BY_HAND}`
            : `${status}: no way back to duty while the licence is expired or missing. ${BY_HAND}`,
          href: DRILL,
          severity: 'warn' as const,
        }
      })
    const n = items.length
    return {
      ...base,
      count: n,
      severity: n > 0 ? ('warn' as const) : ('ok' as const),
      items,
      subtitle: n > 0
        ? `${n} ${n === 1 ? 'person' : 'people'} with an expired or missing licence on a loan, leave or day-off cannot be returned automatically`
        : undefined,
    }
  },
} satisfies AnomalyRule
