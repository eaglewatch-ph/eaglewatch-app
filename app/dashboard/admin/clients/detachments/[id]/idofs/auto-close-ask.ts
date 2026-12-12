// app/dashboard/admin/clients/detachments/[id]/idofs/auto-close-ask.ts
//
// "Close this store automatically when this line ends?" is asked when the line being saved is a TEMPORARY line with an end date, the store
// is active, and no OTHER line of the store (any request type) ends later or is open-ended, i.e. it is the store's last line. Client-safe and
// pure. The form's check is ADVISORY: the authority is the service-role RPC save_idof_entry, which decides on fresh committed state under the
// detachment-row lock with the same predicate (a shared case table in __tests__ keeps the two in step).

export type AskLedgerLine = { id: string; end_date: string | null }

export function shouldAskAutoClose(args: {
  ledger: readonly AskLedgerLine[]
  editingId: string | null
  postType: string | null | undefined
  endDate: string | null | undefined
  storeStatus: string | null | undefined
}): boolean {
  const { ledger, editingId, postType, endDate, storeStatus } = args
  if (storeStatus !== 'operational' && storeStatus !== 'single_post') return false
  if (postType !== 'temporary' || !endDate) return false
  return !ledger.some((l) => l.id !== editingId && (l.end_date == null || l.end_date > endDate))
}

export const AUTO_CLOSE_ANSWER_FIELD = 'auto_close_when_ended'
