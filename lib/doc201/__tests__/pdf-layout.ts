// Test helper: renders a chase-PDF <Document> and returns what react-pdf's own layout engine decided — per page, the guard rows (name, how many
// lines each document cell took), where the sign-off block landed, and the page's text. Uses the Document `onRender` hook (the same layout tree
// the PDF is painted from), so a wrapped cell, a split guard or an orphaned sign-off shows up here exactly as it would on paper, with no PDF
// text extraction. Node environment only (it really renders).
import React, { type ReactElement } from 'react'
import { renderToBuffer } from '@react-pdf/renderer'

interface LayoutNode {
  type: string
  box?: { top: number; left: number; width: number; height: number }
  lines?: Array<{ string?: string }>
  children?: LayoutNode[]
}

export interface LaidOutRow {
  /** The row number printed in the first column. */
  num: string
  name: string
  /** Lines each Text in the name column took: [name, code line] (the code line is absent when the guard has no code or role tag). */
  nameLineCounts: number[]
  /** Lines each document cell's Text took, one array per cell in column order ([] = blank cell). */
  cellLineCounts: number[][]
  /** The text of each document cell's lines, in column order. */
  cellTexts: string[][]
  hasSignOff: boolean
  /** Laid-out width of the name column and of each document column. */
  nameWidth: number
  cellWidths: number[]
  /** Laid-out width of EVERY column, left to right (#, name, documents…, In date, Done). */
  columnWidths: number[]
}
export interface LaidOutPage {
  height: number
  /** The header cells' text (#, Guard, documents…, In date, Done); [] on a page without a table. */
  header: string[]
  rows: LaidOutRow[]
  /** Every line of text on the page, in tree order. */
  text: string[]
}

const textLines = (n: LayoutNode): string[] =>
  n.type === 'TEXT' && n.lines ? [n.lines.map((l) => l.string ?? '').join(' ').trim()] : (n.children ?? []).flatMap(textLines)

const find = (n: LayoutNode, pred: (x: LayoutNode) => boolean): LayoutNode | null => {
  if (pred(n)) return n
  for (const c of n.children ?? []) { const f = find(c, pred); if (f) return f }
  return null
}

// The header row opens "#", "Guard" ("Guard - Detachment" on the compiled lists) (the cover index of the pack opens "#", "DETACHMENT", so it is not mistaken for a table).
const isTableHeadRow = (n: LayoutNode) =>
  n.type === 'VIEW' && (n.children?.length ?? 0) > 2 && textLines(n.children![0])[0] === '#' && /^Guard( - Detachment)?$/.test(textLines(n.children![1])[0] ?? '')

function readRow(wrap: LayoutNode): LaidOutRow {
  const rowView = wrap.children![0]
  const cols = rowView.children ?? []
  const nameLines = textLines(cols[1])
  const cells = cols.slice(2, -2)
  return {
    num: textLines(cols[0])[0] ?? '',
    name: nameLines[0] ?? '',
    nameLineCounts: (cols[1].children ?? []).filter((t) => t.type === 'TEXT').map((t) => t.lines?.length ?? 0),
    cellLineCounts: cells.map((c) => (c.children ?? []).filter((t) => t.type === 'TEXT').map((t) => t.lines?.length ?? 0)),
    cellTexts: cells.map((c) => textLines(c)),
    hasSignOff: textLines(wrap).includes('Checked by'),
    nameWidth: cols[1].box?.width ?? 0,
    cellWidths: cells.map((c) => c.box?.width ?? 0),
    columnWidths: cols.map((c) => c.box?.width ?? 0),
  }
}

/** Render `document` (e.g. `Detachment201Pdf({ data })`) and read its pages. */
export async function layoutPages(document: ReactElement): Promise<LaidOutPage[]> {
  let layout: LayoutNode | undefined
  const hooked = React.cloneElement(document as ReactElement<Record<string, unknown>>, {
    onRender: (p: { _INTERNAL__LAYOUT__DATA_: LayoutNode }) => { layout = p._INTERNAL__LAYOUT__DATA_ },
  })
  await renderToBuffer(hooked)
  if (!layout) throw new Error('react-pdf did not hand back its layout')
  return (layout.children ?? []).filter((p) => p.type === 'PAGE').map((page) => {
    // The table is the VIEW holding the fixed header row; its other children are the guard wrappers (continuation pages repeat the header).
    const table = find(page, (n) => n.type === 'VIEW' && (n.children ?? []).some(isTableHeadRow))
    const wrappers = table ? (table.children ?? []).filter((c) => !isTableHeadRow(c)) : []
    const head = table ? (table.children ?? []).find(isTableHeadRow) : undefined
    return { height: page.box?.height ?? 0, header: head ? (head.children ?? []).map((c) => textLines(c).join(' ')) : [], rows: wrappers.map(readRow), text: textLines(page) }
  })
}

/** How many sign-off blocks ("Checked by") a page carries, wherever they sit. */
export const signOffCount = (p: LaidOutPage) => p.text.filter((t) => t === 'Checked by').length
