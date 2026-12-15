// lib/doc201/pdf/chase-pdf-rows.ts
//
// The 201 File Compliance PDF's row model, kept free of @react-pdf so the three PDF routes (admin sheet, print pack, supervisors' portal)
// share ONE builder and the tests read it without rendering. Everything the paper prints is decided here: the "Not filed" wording, the
// fixed one-line cell vocabulary, which guards get a row, the counts.
//
// The compliance pack lists EXPIRED / not-filed / due-soon DOCUMENTS only (owner decision 2026-11-12, reversing the 2026-11-11 "originals in
// the pack" one): paper originals owed to HR have their own exporter, the Hard copies pack (lib/doc201/pdf/HardCopies201Pdf.tsx).

import { type Doc201GridKey } from '@/lib/doc201/expiry'
import {
  buildChaseListRows, chaseListTotals, type Doc201ChaseListCounts, type Doc201ChaseListRow, type Doc201ChasePending,
} from '@/lib/doc201/chase-list'
import type { GuardDocRow } from '@/lib/doc201/portal-rows'
import { staffTagLabel } from '@/lib/doc201/staff-tag'

/** One printed need: "NBI — 142d over". `tone` is severity, not state — an expired document goes red only once it is a year or more overdue,
 *  amber below that, so the colour answers "how bad" while the text answers "what". Never filed is always red and prints "Not filed" (paper
 *  only: the screen and the Excel keep "NEVER FILED"). `key` places it in its document's column. */
export interface Detachment201PdfNeed {
  key: Doc201GridKey
  label: string
  text: string
  tone: 'red' | 'amber'
}

export interface Detachment201PdfChaseRow {
  name: string
  /** "Supervisor" / "SA" / "Office" for a non-guard (the chase list includes them on purpose); absent for guards. Printed in brackets after the name. */
  roleTag?: string
  guardCode: string | null
  /** Actionable DATE needs only, worst-first. Each need lands in the column of its `key`. */
  needs: Detachment201PdfNeed[]
  /** Documents awaiting renewal review. Printed muted in their column so the supervisor knows NOT to chase the renewal. */
  pending: Doc201ChasePending[]
  /** Selected documents on file and by their expiry (the "In date" column, `5 of 8`). Null when unknown (a guard missing from the roster read). */
  okCount: number | null
}

export type Detachment201PdfCounts = Doc201ChaseListCounts

/** Advance widths (1/1000 em) of Arimo Regular / Bold for printable ASCII U+0020..U+007E, then U+2026 (the ellipsis) last. Read off
 *  public/fonts/Arimo-*.ttf with fontkit; Detachment201Pdf.test.ts re-measures the font and fails if these drift. They let the tests
 *  check that a cell token fits its column. Any other character is costed at UNKNOWN_ADV (a wide capital). */
const ARIMO_REGULAR_ADV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,1000]
const ARIMO_BOLD_ADV = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,556,556,778,556,556,500,389,280,389,584,1000]
const UNKNOWN_ADV = 780

/** Width in points of `text` set in Arimo at `size`pt (kerning ignored; costs 0.5% at most on these short tokens). */
export function arimoTextWidth(text: string, bold: boolean, size = 7): number {
  const table = bold ? ARIMO_BOLD_ADV : ARIMO_REGULAR_ADV
  let units = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    units += code >= 32 && code <= 126 ? table[code - 32] : code === 0x2026 ? table[95] : UNKNOWN_ADV
  }
  return (units * size) / 1000
}

/** Text width available to one line in a document cell at 8 documents: docW 47 less 1pt of padding each side, the 0.5pt column rule and
 *  0.5pt in hand. Detachment201Pdf.test.ts ties this to chaseGridLayout / PDF_DOC_CELL_PAD_X so the two cannot drift apart. */
export const CELL_TEXT_BUDGET_PT = 44

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-11-12" -> "12 Nov". Read off the key's own digits (a date-only key, never parsed through a Date). */
export function dayMonthLabel(isoDay: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDay)
  if (!m) return isoDay
  const month = MONTHS[Number(m[2]) - 1]
  return month ? `${Number(m[3])} ${month}` : isoDay
}

export type PdfCellTone = 'red' | 'amber' | 'muted'
export interface PdfCellLine { text: string; tone: PdfCellTone }
/** What one document cell prints: at most two short lines, each with its own tone. */
export interface PdfCell { line1?: PdfCellLine; line2?: PdfCellLine }

/** THE cell vocabulary (fixed, no free text, so it always fits a 47pt column at 7pt): the need (`Not filed` / `142d over` / `due in 12d` /
 *  `due today`), else `pending`, else blank. One line. */
export function pdfCellFor(need: Pick<Detachment201PdfNeed, 'text' | 'tone'> | undefined, pending: boolean): PdfCell {
  if (need) return { line1: { text: need.text, tone: need.tone } }
  if (pending) return { line1: { text: 'pending', tone: 'muted' } }
  return {}
}

/** `Doc201ChaseListRow` -> printed row. A thin mapper rather than handing the domain row straight to the renderer, so the PDF's own row type
 *  stays independent of the chase-list internals and the test fixtures stay readable. */
export function chaseListRowToPdfRow(row: Doc201ChaseListRow): Detachment201PdfChaseRow {
  const roleTag = staffTagLabel(row.guard.employeeType)
  return {
    name: row.guard.fullName,
    ...(roleTag ? { roleTag } : {}),
    guardCode: row.guard.guardCode,
    // Paper says "Not filed" (sentence case fits a 47pt column on one line); the screen and the Excel keep "NEVER FILED".
    needs: row.needs.map((n) => ({ key: n.key, label: n.label, text: n.kind === 'missing' ? 'Not filed' : n.text, tone: n.tone })),
    pending: row.pending.map((p) => ({ key: p.key, label: p.label })),
    okCount: row.okCount,
  }
}

/**
 * Everything a chase PDF prints for ONE site, from the loader's rows and the `?types=` selection: the guards with an expired, not-filed or
 * due-soon document, worst-first, and the counts that go with them. A guard whose only errand is a paper original is NOT listed (owner
 * 2026-11-12): originals have their own exporter, the Hard copies pack.
 */
export function buildChasePdfRows(args: {
  docRows: readonly GuardDocRow[]
  typesFilter: readonly Doc201GridKey[] | null | undefined
}): { rows: Detachment201PdfChaseRow[]; counts: Detachment201PdfCounts } {
  const list = buildChaseListRows(args.docRows, args.typesFilter)
  return { rows: list.map(chaseListRowToPdfRow), counts: chaseListTotals(list) }
}

// ------------------------------------------------------------------------------------------------------------ compiled list (?layout=list)

/** The compiled lists' name-column header and the chase list's title (the Hard copies list keeps its own). */
export const COMPILED_NAME_HEADER = 'Guard - Detachment'
export const COMPILED_CHASE_TITLE = '201 File Compliance — Chase List'

/** The compiled list's name cell: "Guard Name - Detachment" (owner 2026-11-13). A guard's own name stays first so a sheet still reads by name. */
export function compiledNameCell(guardName: string, detachmentName: string): string {
  return `${guardName} - ${detachmentName}`
}

/**
 * Per-detachment chase rows -> ONE row list for the compiled sheet. Detachments keep the order they arrive in and each keeps its own
 * guard order, which is exactly the Excel pack's "All guards" sheet (chase-xlsx.ts walks `groups` then each group's list), so the paper and
 * the workbook of one selection read in the same order. A guard at two stores gets one row per store, like the per-store pages. The row
 * is otherwise untouched (needs, pending, tally), so the matrix cells are the same builder's output as on the per-detachment sheets.
 */
export function compileChasePdfRows(
  detachments: ReadonlyArray<{ detachmentName: string; rows: readonly Detachment201PdfChaseRow[] }>,
): Detachment201PdfChaseRow[] {
  return detachments.flatMap((d) => d.rows.map((r) => ({ ...r, name: compiledNameCell(r.name, d.detachmentName) })))
}

/** The sheet-wide tiles of the compiled list: every chosen detachment's counts summed (`guards` = rows listed). */
export function sumChaseCounts(detachments: ReadonlyArray<{ counts: Detachment201PdfCounts }>): Detachment201PdfCounts {
  return detachments.reduce<Detachment201PdfCounts>(
    (t, d) => ({
      expiredDocs: t.expiredDocs + d.counts.expiredDocs,
      expiringDocs: t.expiringDocs + d.counts.expiringDocs,
      missingDocs: t.missingDocs + d.counts.missingDocs,
      expiredGuards: t.expiredGuards + d.counts.expiredGuards,
      missingGuards: t.missingGuards + d.counts.missingGuards,
      expiringGuards: t.expiringGuards + d.counts.expiringGuards,
      guards: t.guards + d.counts.guards,
    }),
    { expiredDocs: 0, expiringDocs: 0, missingDocs: 0, expiredGuards: 0, missingGuards: 0, expiringGuards: 0, guards: 0 },
  )
}
