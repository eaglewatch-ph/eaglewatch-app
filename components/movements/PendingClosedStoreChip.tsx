// components/movements/PendingClosedStoreChip.tsx
//
// Closed-store checks (#1778, 3b-1 X3): the "Closed" chip beside the store of a movement that can still be acknowledged and whose target
// store has since closed (the movement detail page's store line and the Assignment Order form's store field). "Can still be
// acknowledged" is read from the state machine itself (MOVEMENT_ALLOWED_TRANSITIONS, lib/movements/transitions-data.ts), never a
// hand-kept list: today pending, needs_review (a parked duplicate) and flagged (the lateral flagged -> acknowledged edge). An
// acknowledged / deployed / borrowed / approved_back_to_duty / back_to_duty / cancelled / withdrawn movement is applied or history, and
// the guard-movement guards refuse the apply itself. No hooks and no clock read, so a Server Component (the detail page) and a client form
// can both render it.

import ClosedStoreChip from '@/components/movements/ClosedStoreChip'
import { MOVEMENT_ALLOWED_TRANSITIONS, type MovementStatus } from '@/lib/movements/transitions-data'

export type StoreState = { status?: string | null; end_date?: string | null }

/** review_status values a movement can be acknowledged from (derived from the state machine, so a new edge shows up here too). */
export const ACKNOWLEDGEABLE_REVIEW_STATUSES: readonly string[] = (Object.keys(MOVEMENT_ALLOWED_TRANSITIONS) as MovementStatus[]).filter(
  (s) => MOVEMENT_ALLOWED_TRANSITIONS[s].includes('acknowledged'),
)

/** True when a movement that can still be acknowledged targets a terminated store. */
export function isPendingOnClosedStore(reviewStatus: string | null | undefined, store: StoreState | null | undefined): boolean {
  return reviewStatus != null && ACKNOWLEDGEABLE_REVIEW_STATUSES.includes(reviewStatus) && store?.status === 'terminated'
}

export default function PendingClosedStoreChip({
  reviewStatus,
  store,
}: {
  reviewStatus: string | null | undefined
  store: StoreState | null | undefined
}) {
  if (!isPendingOnClosedStore(reviewStatus, store)) return null
  return (
    <ClosedStoreChip
      endDate={store?.end_date ?? null}
      definition="This store has closed. Pick an open store before this order is acknowledged."
    />
  )
}
