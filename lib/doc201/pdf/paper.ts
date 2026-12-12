// lib/doc201/pdf/paper.ts
//
// Which paper a chase sheet is printed on. Split out rather than inlined in the
// routes because all three chase-PDF routes need the identical parse, and
// because the shared-width fact below deserves somewhere to be asserted.

/** LETTER 612x792, LEGAL 612x1008 — the two sizes PH offices actually load. */
export type PaperSize = 'LETTER' | 'LEGAL'

export const DEFAULT_PAPER: PaperSize = 'LETTER'

/** Both supported sizes are 612pt wide. This is why `Detachment201Pdf`'s column
 *  arithmetic is size-independent and why there is exactly one set of PDF_*
 *  widths. Adding a narrower size (A4 is 595pt) would break that assumption and
 *  every column would need re-deriving per size — don't widen this union
 *  without doing that work. */
export const PAPER_WIDTH_PT = 612

export const PAPER_LABELS: Record<PaperSize, string> = {
  LETTER: 'Letter (8.5 × 11")',
  LEGAL: 'Long bond (8.5 × 14")',
}

/** `?paper=` → a size. Anything unrecognised degrades to LETTER rather than
 *  erroring: a chase sheet that prints on the wrong paper is recoverable, a
 *  4xx in a new tab is not. Mirrors `parseDocTypesParam`. */
export function parsePaperParam(raw: string | null | undefined): PaperSize {
  return raw?.trim().toLowerCase() === 'legal' ? 'LEGAL' : DEFAULT_PAPER
}
