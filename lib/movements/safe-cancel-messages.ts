// Fixed texts and the confirm-copy builder for the one-click "Cancel this loan" of the two-loans notice (PR 4b, Task 12). They live
// here, not in the 'use server' actions file (which may export only async functions), so the client view and the action share them.

import { formatDatePHT } from '@/lib/datetime/pht'

/** The database re-checked the safe-cancel rule under the guard's locks and it no longer holds (nothing was changed). */
export const SAFE_CANCEL_STALE_MESSAGE = "This guard's loans changed since the page loaded. Refresh and check them again."

/** Any other refusal of the cancel that proves nothing was changed (the database or the funnel answered with text we do not own). */
export const SAFE_CANCEL_FAILED_MESSAGE = "Couldn't cancel this loan — nothing was changed. Refresh the page and try again."

/** The cancel's reply was lost or the call threw: it may have landed. */
export const SAFE_CANCEL_UNKNOWN_MESSAGE =
  "Couldn't confirm the cancel. Refresh the page and check the guard's loans before trying again."

/**
 * The cancel would put the guard back at the older loan's store, which has since closed (nothing was changed). App-built from the store
 * fields, never the funnel's own text: that text offers "confirm to put the guard back without a store", which this flow must not offer
 * (it would leave the guard borrowed with no store, so the older loan could only be stamped, never sent home). Tells the admin the one
 * thing that works: reopen the store, then cancel again.
 */
export function safeCancelClosedStoreMessage(input: { detachmentName: string | null; endDate: string | null; guardName: string | null }): string {
  const store = input.detachmentName ?? 'that store'
  const closed = input.endDate ? `which closed on ${formatDatePHT(input.endDate)}` : 'which is closed'
  return `${input.guardName ?? 'The guard'} would go back to ${store}, ${closed}, so the loan was not cancelled. Reopen the store first, then cancel this loan again.`
}

/** The reason stored on the cancelled loan's transition-audit row. */
export const SAFE_CANCEL_REASON = 'Cancelled from the two-loans notice'

export const SAFE_CANCEL_TITLE = 'Cancel this loan?'

/** The confirm text: exactly what the safe-cancel rule guarantees at check time. Names fall back when a detachment could not be read. */
export function safeCancelConfirmCopy(input: { guardName: string; atName: string | null; homeName: string | null }): string {
  return `${input.guardName} goes back to their other active loan at ${input.atName ?? 'its site'}. You can then return that loan with Return now, which sends them back to ${input.homeName ?? 'their home detachment'}.`
}
