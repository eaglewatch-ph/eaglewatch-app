// lib/augmentation/closeout-ack.ts
//
// Pure enable/visibility rule for the zero-match acknowledgement block in
// app/dashboard/admin/clients/idof/(hub)/augmentation/CloseoutPanel.tsx. MUST mirror the
// server floor in augmentation-actions.ts:closeoutAugmentation exactly:
// `realChange` is `finalEndDate !== the report's actual stored endDate` —
// never a "has the date input been touched" flag. A date input that was
// touched and then reverted back to the original value is NOT a real
// change, and the UI must not show Complete as enabled for a choice the
// server will reject with "No planned day has matching DTR evidence."
//
// Before this: CloseoutPanel tracked a `dateTouched` boolean that, once set
// true, stayed true for the rest of the session (even after the input was
// reverted back to its original value). With zero matched days that (a)
// permanently hid the acknowledgement checkbox and (b) permanently enabled
// Complete — so touching the date once, then changing it back, let an admin
// click Complete for a choice the server rejects outright.

/** True only when `finalEndDate` is a valid, present date that genuinely
 *  differs from the report's stored `endDate` — mirrors the server's
 *  `changesEndDate` in augmentation-actions.ts:closeoutAugmentation exactly. */
export function hasRealEndDateChange(
  finalEndDate: string | null | undefined,
  reportEndDate: string,
): boolean {
  return !!finalEndDate && /^\d{4}-\d{2}-\d{2}$/.test(finalEndDate) && finalEndDate !== reportEndDate
}

export type CloseoutZeroMatchState = {
  /** True only when finalEndDate genuinely differs from the report's stored end date. */
  realChange: boolean
  /** Show the "I understand no planned days matched…" acknowledgement checkbox. */
  showAckBlock: boolean
  /** Enable the Complete button. */
  canComplete: boolean
}

export function closeoutZeroMatchState(params: {
  matchedCount: number
  finalEndDate: string | null | undefined
  reportEndDate: string
  zeroMatchAck: boolean
}): CloseoutZeroMatchState {
  const realChange = hasRealEndDateChange(params.finalEndDate, params.reportEndDate)
  const zeroMatch = params.matchedCount === 0
  return {
    realChange,
    showAckBlock: zeroMatch && !realChange,
    canComplete: !zeroMatch || realChange || params.zeroMatchAck,
  }
}
