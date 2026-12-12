// Pure builder for the Guard-Request card `⋯` menu. Transition items derive
// from REQUEST_ALLOWED_TRANSITIONS so the menu always matches the state machine;
// View + Copy are always present. No React, no side effects → unit-testable.
import { REQUEST_ALLOWED_TRANSITIONS } from '@/app/dashboard/admin/deployment/guard-request/guard-request-config'
import type { RequestTransitionTarget } from './use-request-status-dispatch'

export type RequestActionGroup = 'transition' | 'meta'

export type RequestRowActionItem = {
  /** transition target status, or 'view' / 'copy' */
  key: string
  label: string
  group: RequestActionGroup
  kind?: 'danger'
}

// Friendly labels per transition target.
const TRANSITION_LABEL: Record<RequestTransitionTarget, string> = {
  approved: 'Approve',
  flagged: 'Flag',
  cancelled: 'Cancel',
  pending: 'Move to Pending',
}

/** Single source of truth for a transition button/menu-item label. The
 *  `pending` target branches on the row's *current* status — flagged rows
 *  "un-flag", every other source status (e.g. approved) gets the generic
 *  pending label. Consumed by both the row-action menu below and
 *  GuardRequestExpandedPanel's RequestStatusActions so a label rename can't
 *  drift between the two surfaces. */
export function requestTransitionLabel(to: RequestTransitionTarget, fromStatus: string): string {
  if (to === 'pending') return fromStatus === 'flagged' ? 'Un-flag (return to Pending)' : TRANSITION_LABEL.pending
  return TRANSITION_LABEL[to] ?? to
}

export function getRequestRowActionItems(ctx: { status: string }): RequestRowActionItem[] {
  const targets = (REQUEST_ALLOWED_TRANSITIONS as Record<string, readonly string[]>)[ctx.status] ?? []
  const transitions: RequestRowActionItem[] = targets.map((t) => ({
    key: t,
    label: requestTransitionLabel(t as RequestTransitionTarget, ctx.status),
    group: 'transition',
    ...(t === 'cancelled' ? { kind: 'danger' as const } : {}),
  }))
  return [
    ...transitions,
    { key: 'view', label: 'View →', group: 'meta' },
    { key: 'copy', label: 'Copy details', group: 'meta' },
  ]
}
