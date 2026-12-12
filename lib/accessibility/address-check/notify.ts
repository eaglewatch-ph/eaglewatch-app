// lib/accessibility/address-check/notify.ts  (SERVER-ONLY: fans out through notifyAdmins)
//
// The guard's notices (flagged / withdrawn / ruled) and the flagger's "ruled" notice are written by SQL inside the decision transaction.
// This is the one send that is NOT: telling HR a flag was opened. It runs AFTER the flag committed and is best effort: a failure is
// logged (constant message, ids only: never an address or a note) and never thrown, so it cannot turn a saved flag into an error.
import 'server-only'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

export const HR_FLAG_OPENED_KIND = 'accessibility_address_flag_opened'

/** Tells HR a supervisor flagged a guard's address. Never throws; false = the notification did not go out. The link (the Address flags
 *  queue, `/dashboard/admin/address-flags`) is a kind case in adminNotificationHref, added with the page (Task 6). */
export async function notifyHrFlagOpened(i: { caseId: string; checkId: string }): Promise<boolean> {
  try {
    const result = await notifyAdmins({
      type: HR_FLAG_OPENED_KIND,
      priority: 'medium',
      resourceType: 'accessibility_address_cases',
      resourceId: i.caseId,
      title: "A supervisor flagged a guard's address",
      body: 'A supervisor flagged an address update. Open Address flags to review and rule.',
      payload: { case_id: i.caseId, check_id: i.checkId },
      allFailed: 'queue', // one-shot, never re-sent by its caller: failed emails go to the retry queue (#3107)
    })
    // notifyAdmins resolves (it does not throw) when it was switched off or when both its in-app insert and its email failed: only a row or an email counts
    if (result.inAppRowId || result.emailSent) return true
    console.error('[accessibility/address-check] HR flag notification not delivered', {
      caseId: i.caseId, checkId: i.checkId, skipped: result.skipped ?? null,
    })
    return false
  } catch (error) {
    console.error('[accessibility/address-check] HR flag notification failed', {
      caseId: i.caseId, checkId: i.checkId, error: error instanceof Error ? error.name : 'unknown',
    })
    return false
  }
}
