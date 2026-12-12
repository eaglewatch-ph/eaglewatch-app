import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import {
  getSevereDoc201Guards,
  DOC201_SEVERE_DOCS_THRESHOLD,
} from '@/lib/dashboard/doc201-severe-guards'
import { formatTenure } from '@/lib/tenure'
import { addDaysPHT } from '@/lib/datetime/pht'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'doc201-severe-guards'
const LABEL = 'Guards with multiple year-dead 201 documents'
const DRILL = '/dashboard/admin/anomalies/doc201-severe-guards'
const CLASSIFICATION = 'operations' as const

// Guards carrying DOC201_SEVERE_DOCS_THRESHOLD or more 201 documents that
// lapsed a YEAR or more ago. This is deliberately a per-guard escalation
// rather than a second detachment-level rule: the existing doc201-expired-load
// rule already covers site-level volume, and year-plus lapses on their own
// span 200+ detachments (the majority state), so a detachment-grain severe
// rule would just duplicate it. Each item deep-links to the guard's profile,
// whose 201 panel has the per-doc detail.
export const doc201SevereGuardsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getSevereDoc201Guards(supabase, today)
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const statusLabel = STATUS_LABELS[r.employeeStatus as EmployeeStatus] ?? r.employeeStatus
      // severeDocs is the same for most of the cohort (see the reader's
      // threshold note), so the discriminating fact is HOW long the worst doc
      // has been dead. Render it the way the roster does — "3y 2m" rather than
      // "1,158d" — via the shared tenure formatter, anchored on the lapse date
      // implied by the day count so the two surfaces read identically.
      const worst = formatWorstOverdue(r.worstDaysOverdue, today)
      const code = r.guardCode ? ` · ${r.guardCode}` : ''
      return {
        id: r.employeeId,
        name: r.fullName || '(no name)',
        href: `/dashboard/admin/human-resources/employees/${r.employeeId}`,
        subText: `${r.detachmentName}${code} · ${statusLabel} · ${r.severeDocs} docs lapsed 1y+ · worst ${worst}`,
        severity: 'danger',
      }
    })

    const count = items.length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: count > 0 ? 'danger' : 'ok',
      items,
      drillHref: DRILL,
      subtitle:
        count > 0
          ? `${DOC201_SEVERE_DOCS_THRESHOLD}+ documents dead over a year`
          : undefined,
    }
  },
}

/**
 * "1,158d overdue" is unreadable at this scale (the cohort runs from ~3 to ~13
 * years), so express the worst lapse in the same compact y/m form the roster's
 * 201 column uses. `today` is a PHT "YYYY-MM-DD"; subtracting the day count
 * recovers the expiry date to feed formatTenure.
 */
function formatWorstOverdue(daysOverdue: number, today: string): string {
  const expiryISO = addDaysPHT(today, -daysOverdue)
  return formatTenure(expiryISO, today) || `${daysOverdue}d`
}
