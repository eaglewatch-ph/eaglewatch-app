// The sentences the supervisor's address actions answer with. Plain data (a "use server" file may not export it), so the tests read the exact words.
// A database code is never shown: every refusal goes through sentenceFor.
import { BUSY, SAVE_FAILED, isBusy } from '@/app/dashboard/admin/address-flags/messages'

import { addressText, hasAddressText, sameAddress, type AddressLines, type RestoreOutcome } from '@/lib/accessibility/address-check/types'

export { BUSY, SAVE_FAILED, isBusy }

export const NOT_ALLOWED = 'Supervisor access is required.'
export const MISSING = 'Something is missing. Refresh the page and try again.'

export const MESSAGES: Record<string, string> = {
  preview_only: 'Preview only',
  not_in_scope: 'This guard is no longer in your detachments.',
  not_newest: 'The guard sent a newer update. Refresh.',
  case_open: "HR is already reviewing this guard's address.",
  stale_case: 'This flag was already changed. Refresh.',
  stale_decision: 'This was already changed. Refresh.',
  not_live: 'Address checks are not switched on yet.',
  own_update: "You can't check your own address update.",
  not_allowed: "You can't check addresses.",
  wrong_status: 'This was already decided. Refresh.',
  not_decider: 'Only the supervisor who flagged this can withdraw the flag.',
  not_found: 'This update was not found. Refresh.',
  bad_input: 'Choose how you checked and a reason. A note can be up to 500 characters.',
}

export function sentenceFor(code: string | undefined): string {
  return (code && MESSAGES[code]) || SAVE_FAILED
}

/** What the flag card says flagging will do, from the address a flag would put back versus the one the guard sent (the same three outcomes the database decides). */
export function flagEffectText(row: { restore: AddressLines; sent: AddressLines; current: AddressLines }): string {
  if (!hasAddressText(row.restore)) {
    return 'There is no earlier address to put back, so flagging will not change the address on file. It is sent to HR and the guard is told.'
  }
  if (sameAddress(row.restore, row.sent)) {
    return 'The guard sent the same address as before, so flagging will not change it. It is sent to HR and the guard is told.'
  }
  if (!sameAddress(row.current, row.sent)) {
    return 'The address on file has changed since, so flagging will not change it. It is sent to HR and the guard is told.'
  }
  return `Flagging puts the earlier address back at once (${addressText(row.restore)}) and sends this to HR. The guard is told.`
}

/** The success toast for a flag, from the outcome the flag function returned. */
export function flagSavedText(outcome: RestoreOutcome | undefined): string {
  if (outcome === 'restored') return 'Saved. The earlier address is back on file and HR will review it.'
  if (outcome === 'changed_since') return 'Saved. The address had changed since, so it was left as it is. HR will review it.'
  if (outcome === 'disputed') return 'Saved. There was no different earlier address to put back, so the address on file was left as it is. HR will review it.'
  return 'Saved.'
}
