// app/dashboard/admin/deployment/guard-movement/queue-card.ts
//
// Pure text for the Queue's phone / card face (#2609 PR 3b-2a, design §10.2): the ONE status chip beside the movement
// chip, and the ONE fact line. No React, no clock reads: `today` is the server-computed PHT date (the same
// day-count source as the "Oldest waiting" tile: whole PHT days between the PHT dates).

import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { fmtDateRangeParts } from '@/lib/movements/format'
import { systemFiledBadgeCopy } from '@/lib/movements/system-filed-copy'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import type { GuardMovementRow } from './guard-movement-config'

export type QueueCardChip =
  | { key: 'discipline_case' }
  | { key: 'do_not_return'; label: string }
  | { key: 'already_on_duty'; label: string }
  | { key: 'possible_duplicate'; label: string }
  | { key: 'flagged'; label: string }
  | { key: 'system_filed'; label: string }
  | { key: 'training_gap'; label: string }

const isRbtd = (r: GuardMovementRow) => r.movement_type === 'request_back_to_duty'

/** The one chip that changes what to do, by precedence: Discipline case, Do not return, Already on duty, Possible duplicate, Flagged, System filed,
 *  Training gap (the rest live in Details). */
export function queueCardChip(r: GuardMovementRow): QueueCardChip | null {
  if (isRbtd(r) && r.rbtd_is_discipline_case) return { key: 'discipline_case' }
  if (isRbtd(r) && r.rbtd_recommendation === 'do_not_return') return { key: 'do_not_return', label: 'Do not return' }
  if (r.guard_already_on_duty) return { key: 'already_on_duty', label: 'Already on duty' }
  if (r.duplicate_of || (isRbtd(r) && r.review_status === 'needs_review')) return { key: 'possible_duplicate', label: 'Possible duplicate' }
  if (r.review_status === 'flagged') return { key: 'flagged', label: 'Flagged' }
  const sys = systemFiledBadgeCopy(r)
  if (sys) return { key: 'system_filed', label: sys.label }
  if (r.training_warning) return { key: 'training_gap', label: 'Training gap' }
  return null
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`

/** Proof text for a waiting request: the exact count, "none" for a real zero, "—" when the count is unknown (never "0"). */
export function proofText(count: number | null): string {
  return count === null ? '—' : count === 0 ? 'none' : plural(count, 'file')
}

function filedBy(r: GuardMovementRow): string {
  if (r.submitted_by === SYSTEM_ACTOR_ID) return 'System'
  return r.submitted_by_admin ? 'Deployment' : 'Supervisor'
}

function leaveWas(r: GuardMovementRow): string {
  const key = r.prior_status ?? r.rbtd_leave_type
  if (!key) return 'not recorded'
  return (MOVEMENT_LABEL as Record<string, string>)[key] ?? key.replace(/^on_/, '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** The card's one fact line. A return request: what the guard was on, who filed it, how long it has waited (or when it was
 *  approved); any other report: its dates and who filed it. */
export function queueCardFact(r: GuardMovementRow, today: string): string {
  const by = `filed by ${filedBy(r)}`
  if (isRbtd(r) && ['pending', 'needs_review', 'flagged'].includes(r.review_status)) {
    const n = Math.max(0, diffDaysPHT(phtDateOf(r.created_at), today))
    const proof = r.rbtd_proof ? ` · Proof: ${proofText(r.rbtd_proof.count)}` : ''
    return `Was ${leaveWas(r)} · ${by} · ${plural(n, 'day')} waiting${proof}`
  }
  if (isRbtd(r) && r.review_status === 'approved_back_to_duty') {
    const at = r.reviewed_at ?? r.updated_at
    const n = at ? Math.max(0, diffDaysPHT(phtDateOf(at), today)) : null
    return `Was ${leaveWas(r)} · ${by}${n === null ? '' : n === 0 ? ' · approved today' : ` · approved ${plural(n, 'day')} ago`}`
  }
  const { dateRange, dayLabel } = fmtDateRangeParts(r.effective_date, r.expected_return)
  return `${dateRange}${dayLabel ? ` (${dayLabel})` : ''} · ${by}`
}
