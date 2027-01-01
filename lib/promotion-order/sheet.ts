// What the sheet prints, on screen and in the PDF, from a draft or a saved order. Client-safe; never reads live data.
import { printedLinesOf } from './lines'
import type { OrderDraft, OrderHeader, PrintedLine, SavedOrder } from './types'

/** The layout new orders are made with. A change to the layout, banner or fonts adds a version and never edits an old one. */
export const CURRENT_LAYOUT = 1

export interface SheetData {
  /** null until the order is saved. */
  number: string | null
  header: OrderHeader
  lines: PrintedLine[]
  signatures: { roleLabel: string; name: string; title: string | null }[]
  cancelled: boolean
}

export function sheetData(order: OrderDraft | SavedOrder): SheetData {
  const saved = 'id' in order ? order : null
  if (!order.header) throw new Error('This order has no sheet: it was typed in from a paper.')
  return {
    number: saved?.number ?? null,
    header: order.header,
    lines: printedLinesOf(order.sites),
    signatures: order.signatures.map(({ roleLabel, name, title }) => ({ roleLabel, name, title })),
    cancelled: saved?.state === 'cancelled',
  }
}

export const SHEET_TITLE = 'PROMOTION / REITERATION OF POSITION-RANK'
export const SHEET_BODY = 'This is to officially announce the transient promotion and/or reiteration of the following personnel to the '
  + 'indicated position opposite their names. Please accord the following respect to the designated officer/s. This order is effective '
  + 'as dated above and supersedes all other instructions and/or orders.'
export const SHEET_EMAIL = 'Email: eaglewatch9002@eaglewatch.ph'

/** "Approved By" lines sit in their own row, on the right. */
export function signatureRows(signatures: SheetData['signatures']) {
  const approval = signatures.filter((s) => /^approved\b/i.test(s.roleLabel))
  return { review: signatures.filter((s) => !approval.includes(s)), approval }
}
