// 7th-day cases an approver has not decided after more than a few days. Deciding is on 7th-Day Approvals; only the people who may decide see
// this card.
import type { AnomalyRule, AnomalyResult } from '../types'
import { ADMIN_CLASSIFICATIONS } from '@/lib/admin-rbac/sections'
import { canOpenSevenDayApprovals } from '@/lib/seven-day/can-open-approvals'
import { countCasesWaitingTooLong } from '@/lib/seven-day/waiting-count'
import { THRESHOLDS } from '../thresholds'

const KEY = 'seven-day-decisions-waiting'
// The dashboard row shows the label, subtitle and count only, and cuts a long label: name the threshold, briefly.
const LABEL = `7th-day cases waiting over ${THRESHOLDS.sevenDayDecisionWaitDays} days`
const CLASSIFICATION = 'operations' as const
const DRILL = '/dashboard/reports/securityassistant/seven-day-approvals'

const EMPTY_OK: AnomalyResult = { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL }

export const sevenDayDecisionsWaitingRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  // Deciding is not tied to a department: every classification, so no decider is left out. visibleWhen is the real gate.
  alsoVisibleTo: ADMIN_CLASSIFICATIONS.filter((c) => c !== CLASSIFICATION),
  visibleWhen: (access) => !!access && canOpenSevenDayApprovals(access.roles, access),

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let found: { count: number; oldestDays: number }
    try {
      found = await countCasesWaitingTooLong(supabase, today, THRESHOLDS.sevenDayDecisionWaitDays)
    } catch {
      // Any rejection means "could not check", never "clear".
      return { ...EMPTY_OK, unavailable: true }
    }
    const { count, oldestDays } = found
    if (count === 0) return EMPTY_OK
    return {
      ...EMPTY_OK,
      count,
      severity: 'warn',
      subtitle: `Oldest: ${oldestDays} days`,
      items: [{
        id: KEY,
        name: `${count} 7th-day case${count === 1 ? '' : 's'} waiting more than ${THRESHOLDS.sevenDayDecisionWaitDays} days for a decision`,
        subText: `Oldest: ${oldestDays} days. Open 7th-Day Approvals and approve, return or reject.`,
        href: DRILL,
        severity: 'warn',
      }],
    }
  },
}
