// app/dashboard/admin/deployment/guard-movement/[id]/status-select-options.ts
//
// PURE helpers behind the detail page's Review <select> (Batch C). The
// option list derives from the canonical type-aware movementManualTargets
// (lib/movements/transitions-data.ts) — same source the queue pill, ⋯ menu,
// widget, and keyboard layer use — so the select can never drift from the
// state machine. No React, no server deps.

import { autoFiledResignationTargets } from '@/lib/movements/system-filed'
import {
  movementManualTargets,
  type MovementStatus,
} from '@/lib/movements/transitions-data'
import { STATUS_LABELS, type StatusTone } from '@/components/admin/queue-page/tokens'
import {
  movementTransitionWarning,
  RBTD_DISCIPLINE_NOTE_WARNING,
} from '@/lib/movements/transition-warnings'

export type StatusSelectOption = { value: string; label: string }

// Short parenthetical hints on TARGET options — what picking it does.
// (The current status renders as a bare noun.)
const TARGET_HINT: Partial<Record<MovementStatus, string>> = {
  acknowledged:          'updates guard status',
  flagged:               'returns for revision — no guard status change',
  approved_back_to_duty: 'guard returns when the AO is filed',
  borrowed:              'confirms the loan',
  pending:               'back to the review queue',
  cancelled:             'rolls back — terminal',
  withdrawn:             'filer retraction — terminal',
}

function nounLabel(status: string): string {
  return STATUS_LABELS[status as StatusTone] ?? status.replace(/_/g, ' ')
}

/** Options for the detail page's Review select: the row's current status
 *  first (so the select always renders its value, even on terminal /
 *  legacy rows), then every manual target the canonical map allows for
 *  this movement type. */
export function adminStatusSelectOptions(
  movementType: string | null | undefined,
  current: string,
  /** An auto-filed Resignation (#2607): only the moves its row guard allows (Acknowledge, Cancel, Reset to pending). */
  autoFiledResignation = false,
): StatusSelectOption[] {
  const all = movementManualTargets(movementType ?? null, current as MovementStatus)
  const targets = autoFiledResignation ? all.filter((t) => autoFiledResignationTargets(current, true).includes(t)) : all
  const opts: StatusSelectOption[] = [{ value: current, label: nounLabel(current) }]
  for (const t of targets) {
    if (t === current) continue
    const hint = TARGET_HINT[t]
    opts.push({ value: t, label: hint ? `${nounLabel(t)} (${hint})` : nounLabel(t) })
  }
  return opts
}

export type ReasonPolicy = {
  mode: 'required' | 'optional' | 'none'
  /** Warning body for FlagWithReasonDialog, when the transition has one. */
  warning: string | undefined
}

/** Reason/confirmation policy for a picked target — mirrors the queue
 *  pill's behavior (GuardMovementClient.renderStatus) so the detail page
 *  and the queue can't drift: flag + withdraw always need a reason, a
 *  discipline-case RBTD approve needs a written note, cancel takes an
 *  optional reason, and the two undo paths back to pending (acknowledged
 *  and approved_back_to_duty) confirm with an optional audit note. */
export function statusChangeReasonPolicy(
  movementType: string | null | undefined,
  isDisciplineCase: boolean,
  from: string,
  to: string,
): ReasonPolicy {
  const warning = movementTransitionWarning(from, to)
  if (to === 'flagged' || to === 'withdrawn') {
    return { mode: 'required', warning }
  }
  if (
    to === 'approved_back_to_duty' &&
    movementType === 'request_back_to_duty' &&
    isDisciplineCase
  ) {
    return { mode: 'required', warning: RBTD_DISCIPLINE_NOTE_WARNING }
  }
  if (to === 'cancelled') {
    return { mode: 'optional', warning }
  }
  if (to === 'pending' && (from === 'acknowledged' || from === 'approved_back_to_duty')) {
    return { mode: 'optional', warning }
  }
  return { mode: 'none', warning }
}
