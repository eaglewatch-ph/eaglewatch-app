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
  flagged: 'Send back for changes',
  cancelled: 'Cancel',
  pending: 'Return to Pending',
}

/** Single source of truth for a transition button/menu-item label (words table 2026-12-11: "Send back for changes", "Return to Pending").
 *  Consumed by the Guard Requests list, the row-action menu below and
 *  GuardRequestExpandedPanel's RequestStatusActions so a label rename can't
 *  drift between the surfaces. `fromStatus` is kept for callers that pass the
 *  row's current status; the words no longer depend on it. */
export function requestTransitionLabel(to: RequestTransitionTarget, _fromStatus?: string): string {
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
