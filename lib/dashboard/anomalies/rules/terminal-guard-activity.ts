import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getTerminalGuardActivity } from '@/lib/dashboard/terminal-guard-activity'
import { STATUS_LABELS } from '@/lib/employees'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import type { RequestType } from '@/lib/guard-requests/types'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'terminal-guard-activity'
const LABEL = 'Movements against guards who have left'
const DRILL = '/dashboard/admin/anomalies/terminal-guard-activity'
const CLASSIFICATION = 'deployment' as const

// An operational movement (or an approved request) filed against a permanently-
// out record. This is the adjacent-code shape: an `on_sick_leave` filed against
// a guard who had resigned years earlier, because the guard code was one off from the
// guard the row was really about — the AWOL sweep then cascaded off it and
// opened a spurious employment episode. It was found by luck during a roster
// reseed; this rule is what turns that into a standing check.
//
// Write-time guards now block both shapes, so a non-zero count means something
// slipped past them — a path that doesn't go through submitMovement /
// materialize_one_request, or a status that flipped after the fact. Severity is
// 'danger', not 'warn': each row is live corruption of a separated guard's
// record, and it feeds the AWOL sweep and the reseed's exit-date suppressor.
//
// Exit corrections are NOT flagged — see lib/dashboard/terminal-guard-activity.
export const terminalGuardActivityRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getTerminalGuardActivity(supabase)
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
      const typeLabel = r.kind === 'movement'
        ? (MOVEMENT_LABEL[r.activity_type] ?? r.activity_type)
        : `${REQUEST_TYPE_LABEL[r.activity_type as RequestType] ?? r.activity_type} request`
      const statusLabel = STATUS_LABELS[r.terminal_status as EmployeeStatus] ?? r.terminal_status
      const parts = [
        `${typeLabel} · guard was ${statusLabel}`,
        r.on_date,
        r.detachment_name,
        r.guard_code,
      ].filter(Boolean)
      return {
        // Composite: one guard can carry more than one bad row.
        id: `${r.kind}:${r.id}`,
        name: r.full_name || '(no name)',
        // Land the admin where the row can actually be cancelled. A request has
        // its own detail page; the movement queue has no per-row route, but it
        // does take `?q=` (guard name/code search), which filters straight down
        // to that guard's movements. No code → fall back to the profile.
        href: r.kind === 'request'
          ? `/dashboard/admin/deployment/guard-request/${r.id}`
          : r.guard_code
            ? `/dashboard/admin/deployment/guard-movement?q=${encodeURIComponent(r.guard_code)}`
            : `/dashboard/admin/human-resources/employees/${r.guard_id}`,
        subText: parts.join(' · '),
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
      subtitle: count > 0 ? 'Cancel the row — a returning guard needs a new guard code' : undefined,
    }
  },
}
