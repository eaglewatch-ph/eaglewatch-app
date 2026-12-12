// lib/sa-payroll/nudge-card-body.ts
//
// Pure, import-free: the COMPACT in-app card body for the unsubmitted-DMC nudge.
// Shared by the sender (stores it in payload.body) and renderPersonalNotif (the
// fallback for the 70 legacy rows that have no body), so a legacy row and a new
// row with the same inputs render identically. The card clamps the body to two
// lines with no line breaks, so this is deliberately one short line — the long
// multi-line digest stays an email-only copy (unsubmittedNudgeCopy).

export const NUDGE_CARD_CODE_CAP = 6

function capList(items: string[]): string {
  return items.length > NUDGE_CARD_CODE_CAP
    ? `${items.slice(0, NUDGE_CARD_CODE_CAP).join(', ')} +${items.length - NUDGE_CARD_CODE_CAP} more`
    : items.join(', ')
}

/** codes/ids are oldest-first and index-aligned; openDuties maps periodId → n. */
export function nudgeCardBody(input: {
  codes: string[]
  ids?: string[]
  openDuties?: Record<string, unknown> | null
}): string {
  const { codes, ids = [], openDuties } = input
  if (codes.length === 0) return ''
  let body = `Unsubmitted: ${capList(codes)}`
  if (openDuties) {
    const blocked = ids.flatMap((id, i) => {
      const n = Number(openDuties[id])
      return n > 0 && codes[i] ? [`${codes[i]} (${n})`] : []
    })
    if (blocked.length > 0) body += `. Fix incomplete duties first: ${capList(blocked)}`
  }
  return body
}
