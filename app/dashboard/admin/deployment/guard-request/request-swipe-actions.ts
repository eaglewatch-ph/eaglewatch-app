import type { SwipeAction } from '@/components/admin/queue-page/types'

/**
 * Trailing swipe actions for a Guard Request row. Grounded on what the page's
 * onTransition actually implements (GuardRequestClient.tsx): approved /
 * flagged / cancelled / approved→pending / flagged→pending (unflagRequest).
 *   - pending  → Approve (primary) + Flag (warning, reason required)
 *   - flagged  → Un-flag (primary, back to pending) + Cancel (warning,
 *                optional reason)
 *   - approved → [] (no forward positive; the destructive undo/cancel stays
 *                behind the explicit Actions menu to avoid accidental swipe).
 */
export function requestSwipeActions(row: { status: string }): SwipeAction[] {
  switch (row.status) {
    case 'pending':
      return [
        { id: 'approved', label: 'Approve', tone: 'primary', to: 'approved' },
        { id: 'flagged', label: 'Flag', tone: 'warning', to: 'flagged', needsReason: true },
      ]
    case 'flagged':
      return [
        { id: 'pending', label: 'Un-flag', tone: 'primary', to: 'pending' },
        { id: 'cancelled', label: 'Cancel', tone: 'warning', to: 'cancelled' },
      ]
    default:
      return []
  }
}
