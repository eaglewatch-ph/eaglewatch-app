// Test helper: reads the chase-list MATRIX out of the element tree ChaseListTable returns, without rendering a PDF (so it also works when a
// route test mocks @react-pdf/renderer with stubs). Coupled on purpose to ChaseListTable's structure: head View (`fixed`) of header cells (a keyed View wrapping
// one Text per document column); per guard a wrapper View [row View, optional Also-originals View, optional <ChaseSignOff/> on the LAST guard]; the row
// View is [number, name, keyed document cells…, In-date tally, Done tick]; a document cell holds up to two Text lines.
import type { ReactElement, ReactNode } from 'react'
import { DOC201_GRID_KEYS } from '@/lib/doc201/expiry'
import { ChaseSignOff } from '@/lib/doc201/pdf/Detachment201Pdf'

type El = ReactElement<{ children?: ReactNode; fixed?: boolean }>

const kids = (n: ReactNode): El[] =>
  n == null || typeof n === 'boolean' ? [] : Array.isArray(n) ? n.flatMap(kids) : typeof n === 'object' && 'props' in n ? [n as El] : []

export function textOf(n: ReactNode): string {
  if (n == null || typeof n === 'boolean') return ''
  if (typeof n === 'string' || typeof n === 'number') return String(n)
  if (Array.isArray(n)) return n.map(textOf).join('')
  return textOf((n as El).props?.children)
}

const isGridKey = (k: unknown): k is string => typeof k === 'string' && (DOC201_GRID_KEYS as readonly string[]).includes(k)

export interface ChaseMatrixRow {
  /** The row number in the first column ("1", "2", …). */
  num: string
  name: string
  code: string
  /** Text of every document cell, by grid key: its lines joined with "\n" ('' = blank cell). */
  cells: Record<string, string>
  /** Text of the compact "Also originals: …" line under the guard ('' = none). */
  also: string
  /** The "In date" tally ("5 of 8"), second to last column. */
  ok: string
  /** The sign-off block sits inside this guard's wrap={false} wrapper. */
  hasSignOff: boolean
}

export function readChaseMatrix(table: ReactElement) {
  const top = kids((table as El).props.children)
  const head = top.find((e) => e.props.fixed)
  if (!head) throw new Error('no fixed header row')
  const headCells = kids(head.props.children)
  const headerKeys = headCells.filter((e) => isGridKey(e.key)).map((e) => String(e.key))
  /** Every header cell's text in column order (#, Guard, documents…, In date, Done), line breaks removed. */
  const headerTexts = headCells.map((e) => textOf(e).replace(/\n/g, ''))
  const headerLabels = headCells.filter((e) => isGridKey(e.key)).map((e) => textOf(e).replace(/\n/g, ''))   // an intentional line break after a hyphen ("Neuro-\nPsych") is layout, not text
  const rows: ChaseMatrixRow[] = top.filter((e) => !e.props.fixed).map((wrap) => {
    const parts = kids(wrap.props.children)
    const rowView = parts[0]
    const alsoView = parts.slice(1).find((e) => e.type !== ChaseSignOff)
    const cells = kids(rowView.props.children)
    const nameParts = kids(cells[1].props.children)
    return {
      num: textOf(cells[0]),
      name: textOf(nameParts[0]),
      code: nameParts[1] ? textOf(nameParts[1]) : '',
      cells: Object.fromEntries(cells.filter((e) => isGridKey(e.key)).map((e) => [String(e.key), kids(e.props.children).map((l) => textOf(l)).join('\n')])),
      also: alsoView ? textOf(alsoView) : '',
      ok: textOf(cells[cells.length - 2]),
      hasSignOff: parts.some((e) => e.type === ChaseSignOff),
    }
  })
  return { headerKeys, headerLabels, headerTexts, rows }
}
