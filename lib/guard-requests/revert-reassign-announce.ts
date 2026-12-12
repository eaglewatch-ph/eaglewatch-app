'use client'

// Client half of "Reassign to an open store" (3b-1 X2): runs revertRequestAndReassign and words ITS answer, one toast. The server's
// sentence is fixed copy (never exception text), so it is shown as it is. A link (the list of guards with no store, the movement, the
// guard) rides along as the toast's action when the server names one.

import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import type { StoreClosedPromptApi } from '@/components/movements/StoreClosedRevertDialog'
import { revertRequestAndReassign } from './revert-reassign-actions'
import type { RevertReassignInput, RevertReassignResult } from './revert-reassign-types'

/** Fixed wording for a lost step (a) reply: the revert may have landed and left the guard without a store; the reassignment was NOT made. */
export const REVERT_REASSIGN_UNKNOWN_MESSAGE =
  'We could not confirm the revert. The guard may have been returned or reverted without a store, and the reassignment was not made. Refresh, then check the guard before trying again.'

/** Fixed wording for a REJECTED reassign call (network drop / deploy / crash, no reply at all): the revert step may have landed and left
 *  the guard without a store, and the reassignment may not have been made. Never the exception text. */
export const REVERT_REASSIGN_REJECTED_MESSAGE =
  'We could not confirm the reassignment. The guard may have been returned or reverted without a store, and the reassignment may not have been made. Refresh, then check the guard before trying again.'

/** The toast for a rejected reassign call (persistent like the lost-reply one: a repaint can unmount the row that started it). The caller
 *  leaves the ONE breadcrumb and does the ONE refresh. A signed-out rejection (`err`) wrote nothing: it shows the signed-out note instead. */
export function announceRevertReassignRejected(err: unknown): void {
  toast.error(actionFailureText(err, REVERT_REASSIGN_REJECTED_MESSAGE), { duration: 10000 })
}

/** Toasts the result; true when the page should refresh (the revert committed, or its reply was lost and it MAY have), false when
 *  nothing changed. A lost reply (outcomeUnknown) leaves ONE breadcrumb, like the Cancel / Return buttons (#2017); the caller's single
 *  refresh is the one repaint. */
export function announceRevertReassign(r: RevertReassignResult): boolean {
  if (!r.ok) {
    if (r.outcomeUnknown) {
      addBreadcrumbLazy('action.rejected', 'revert-reassign:outcome-unknown')
      toast.error(REVERT_REASSIGN_UNKNOWN_MESSAGE, { duration: 10000 })
      return true
    }
    toast.error(r.error, { duration: 8000 })
    return false
  }
  if (r.outcome === 'reassigned') {
    toast.success(r.message)
  } else {
    toast.warning(r.message, {
      duration: 10000,
      ...(r.link ? { action: { label: r.link.label, onClick: () => { window.location.assign(r.link!.href) } } } : {}),
    })
  }
  // Step (a)'s other warnings (a kept movement, an RBTD not reversed, ...) ride along with EVERY step (b) outcome, in their own toast.
  if (r.revertWarning) toast.warning(r.revertWarning, { duration: 10000 })
  return true
}

/** Settles a reassign reply. A licence refusal (#2435) goes to the prompt's own licence step when the caller passes its `intercept`: an
 *  editor is asked for the reason (`retry` re-runs the reassign with it), anyone else reads the fixed sentence. Every other reply is
 *  toasted by announceRevertReassign, then `onDone` (the caller's refresh) when the revert committed. */
export function settleRevertReassign(
  r: RevertReassignResult,
  onDone: () => void,
  intercept: StoreClosedPromptApi['intercept'] | undefined,
  retry: (licenceReason: string) => Promise<void>,
): void {
  if (!r.ok && r.licenceBlocked && intercept?.({ error: r.error, licenceBlocked: r.licenceBlocked }, () => undefined, undefined, retry, true)) return
  if (announceRevertReassign(r)) onDone()
}

/** The whole choice: call the action, toast, then `onDone` (the caller's refresh) when the revert committed. A rejected action is the
 *  caller's runner's to catch (StoreClosedRevertDialog's runChoice: fixed retry text, one breadcrumb, one repaint). Pass the prompt's
 *  `refresh` as `onDone`: a row may be unmounted by then. Pass the prompt's `intercept` so a licence refusal asks for the reason. */
export async function runRevertReassign(input: RevertReassignInput, onDone: () => void, intercept?: StoreClosedPromptApi['intercept']): Promise<void> {
  const r = await revertRequestAndReassign(input)
  settleRevertReassign(r, onDone, intercept, (licenceOverrideReason) => runRevertReassign({ ...input, licenceOverrideReason }, onDone, intercept))
}
