// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { PDFDocument } from 'pdf-lib'
import path from 'path'
import Detachment201Pdf, {
  chaseListRowToPdfRow, chaseGridLayout, ChaseListTable, ChasePageFooter,
  PDF_USABLE_W, PDF_NUM_COL_W, PDF_TICK_COL_W, PDF_OK_COL_W, PDF_NAME_PAD_LEFT, PDF_NAME_PAD_RIGHT, PDF_NUM_PAD_RIGHT, PDF_NAME_COL_MIN_W, PDF_DOC_COL_MAX_W, PDF_DOC_CELL_PAD_X,
  type Detachment201PdfData, type Detachment201PdfChaseRow,
} from './Detachment201Pdf'
import { pdfCellFor, dayMonthLabel, arimoTextWidth, CELL_TEXT_BUDGET_PT, type PdfCellTone } from './chase-pdf-rows'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { makeDocSelection } from '@/lib/doc201/doc-selection'
import { readChaseMatrix } from '@/lib/doc201/__tests__/chase-pdf-matrix'
import { layoutPages, signOffCount } from '@/lib/doc201/__tests__/pdf-layout'
import { buildChaseListRows, chaseListTotals } from '@/lib/doc201/chase-list'
import { buildGuardDocRows, type Doc201Guard, type Doc201Record } from '@/lib/doc201/portal-rows'

const TODAY = '2026-08-27'

function guard(id: string, fullName: string): Doc201Guard {
  return { id, fullName, guardCode: id, position: null, employeeType: 'guard', detachmentId: 'd1', detachmentName: 'Site' }
}

const rows: Detachment201PdfChaseRow[] = [
  {
    name: 'Dela Cruz, Juan Miguel S.',
    guardCode: 'G-1234',
    needs: [
      { key: 'nbi_clearance', label: 'NBI', text: 'Not filed', tone: 'red' },
      { key: 'neuro_psych', label: 'Neuro-Psych', text: '1240d over', tone: 'red' },
      { key: 'barangay_clearance', label: 'Barangay', text: '84d over', tone: 'amber' },
      { key: 'medical_cert', label: 'APE', text: 'due in 12d', tone: 'amber' },
    ],
    pending: [{ key: 'drug_test', label: 'Drug Test' }],
    okCount: 3,
  },
  // A guard with everything wrong: every document column carries text, the widest case for the cell width.
  {
    name: 'Santos, Maria',
    guardCode: null,
    needs: DOC201_GRID_KEYS.map((k) => ({ key: k, label: DOC201_GRID_SHORT_LABELS[k], text: '1946d over', tone: 'red' as const })),
    pending: [],
    okCount: 1,
  },
]

const counts = (guards: number) => ({ expiredDocs: 9, expiringDocs: 1, missingDocs: 8, guards, expiredGuards: 9, missingGuards: 8, expiringGuards: 1 })

const sample: Detachment201PdfData = {
  detachmentName: 'McDonald\'s Ayala North Exchange',
  generatedOn: 'Aug 27, 2026',
  dataAsOfLabel: 'Data as of Aug 20, 2026',
  scopeLabel: null,
  paper: 'LETTER',
  docKeys: DOC201_GRID_KEYS,
  counts: counts(2),
  rows,
}

describe('Detachment201Pdf', () => {
  it('renders a non-empty PDF buffer for a populated chase list', async () => {
    const buf = await renderToBuffer(Detachment201Pdf({ data: sample }))
    expect(buf.length).toBeGreaterThan(1000)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders a valid PDF for a site with nothing to chase, and still closes it with the sign-off', async () => {
    // A clean site still earns a real sheet — "as of today, nothing to chase" is an answer a supervisor may need on paper — and the
    // supervisor still attests they checked: the empty sheet carries the sign-off block too.
    const empty: Detachment201PdfData = { ...sample, detachmentName: 'Clean Site', dataAsOfLabel: null, counts: counts(0), rows: [] }
    const pages = await layoutPages(Detachment201Pdf({ data: empty }))
    expect(pages).toHaveLength(1)
    expect(pages[0].text.some((t) => t.startsWith('Nothing to chase'))).toBe(true)
    expect(signOffCount(pages[0])).toBe(1)
    expect(pages[0].text).toEqual(expect.arrayContaining(['Checked by', 'Date', 'Signature']))
  }, 20000)

  // Owner 2026-11-12 reversed the 2026-11-11 decision: the compliance sheet has no paper-originals tile, legend text or empty-sheet note.
  it('the stat boxes and the empty sheet carry no paper-originals wording', async () => {
    const [page] = await layoutPages(Detachment201Pdf({ data: sample }))
    expect(page.text.join(' ')).not.toMatch(/original|bring orig|unavailable/i)
    const empty: Detachment201PdfData = { ...sample, counts: counts(0), rows: [] }
    const [emptyPage] = await layoutPages(Detachment201Pdf({ data: empty }))
    expect(emptyPage.text.some((t) => t.startsWith('Nothing to chase'))).toBe(true)
    expect(emptyPage.text.join(' ')).not.toMatch(/original/i)
  }, 20000)

  it('renders with a scopeLabel (the medical-only printout), printed under the site name', async () => {
    const medical: Detachment201PdfData = {
      ...sample,
      scopeLabel: 'Medical documents (APE, Chest PA)',
      docKeys: ['medical_cert', 'chest_xray'],
      counts: counts(1),
      rows: [{
        name: 'Dela Cruz, Juan Miguel S.',
        guardCode: 'G-1234',
        needs: [
          { key: 'medical_cert', label: 'APE', text: '84d over', tone: 'amber' },
          { key: 'chest_xray', label: 'Chest PA', text: 'Not filed', tone: 'red' },
        ],
        pending: [],
        okCount: 0,
      }],
    }
    const [page] = await layoutPages(Detachment201Pdf({ data: medical }))
    expect(page.text).toContain('Medical documents (APE, Chest PA)')
    expect(page.rows).toHaveLength(1)
  }, 20000)

  it('renders the page at LETTER height (792pt) by default', async () => {
    const buf = await renderToBuffer(Detachment201Pdf({ data: sample }))
    const doc = await PDFDocument.load(buf)
    expect(doc.getPage(0).getHeight()).toBe(792)
  }, 20000)

  it('renders the page at LEGAL height (1008pt) when data.paper says so', async () => {
    const legal: Detachment201PdfData = { ...sample, paper: 'LEGAL' }
    const buf = await renderToBuffer(Detachment201Pdf({ data: legal }))
    const doc = await PDFDocument.load(buf)
    expect(doc.getPage(0).getHeight()).toBe(1008)
  }, 20000)
})

describe('page header and footer (rendered)', () => {
  it('prints title, then the detachment name, then four stat boxes, then the Generated / Data as of line and the legend', async () => {
    const data: Detachment201PdfData = { ...sample, counts: { expiredDocs: 12, expiringDocs: 3, missingDocs: 4, guards: 7, expiredGuards: 6, missingGuards: 3, expiringGuards: 2 } }
    const [page] = await layoutPages(Detachment201Pdf({ data }))
    const t = page.text
    const at = (s: string) => t.findIndex((x) => x === s || x.startsWith(s))
    expect(at('201 FILE COMPLIANCE')).toBeGreaterThanOrEqual(0)
    expect(at('201 FILE COMPLIANCE')).toBeLessThan(at("McDonald's Ayala North Exchange"))
    const labels = ['Guards to see', 'Guards w/ expired', 'Not filed', 'Expiring ≤30d']
    const idx = labels.map(at)
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
    expect(idx[0]).toBeGreaterThan(at("McDonald's Ayala North Exchange"))
    // number then label for each box
    expect(t.slice(idx[0] - 1, idx[0] + 1)).toEqual(['7', 'Guards to see'])
    // Tiles count GUARDS with the document total in small print: 6 guards hold the 12 expired documents (a guard with two expired
    // documents must not read as two guards).
    expect(t.slice(idx[1] - 1, idx[1] + 2)).toEqual(['6', 'Guards w/ expired', '(12 docs)'])
    expect(t.slice(idx[3] - 1, idx[3] + 2)).toEqual(['2', 'Expiring ≤30d', '(3 docs)'])
    expect(t.join(' ')).not.toMatch(/original/i)
    expect(at('Generated Aug 27, 2026 · Data as of Aug 20, 2026')).toBeGreaterThan(idx[3])
    expect(at('Red = not filed')).toBeGreaterThan(at('Generated'))
    expect(t.join(' ')).not.toMatch(/never filed/i)
  }, 20000)

  it('puts the site name left and "Page n of N" right on EVERY page, one line each', async () => {
    const many = Array.from({ length: 60 }, (_, i): Detachment201PdfChaseRow => ({ name: `Guard ${i}`, guardCode: `C${i}`, okCount: 6, pending: [], needs: [{ key: 'lesc', label: 'LESC', text: 'Not filed', tone: 'red' }] }))
    const long = 'A Very Long Detachment Name That Goes On And On Across The Whole Page Width And Then Some More Words To Be Sure It Cannot Fit'
    const pages = await layoutPages(Detachment201Pdf({ data: { ...sample, detachmentName: long, counts: counts(60), rows: many } }))
    expect(pages.length).toBe(3)
    pages.forEach((p, i) => {
      // the footer is the page's last element: the site name (clamped to ONE line, so a long name is cut, never wrapped) then the page number
      expect(p.text.at(-1)).toBe(`Page ${i + 1} of 3`)
      expect(p.text.at(-2)?.startsWith('A Very Long Detachment Name')).toBe(true)
      expect(p.text.at(-2)).not.toBe(long)
    })
  }, 30000)
})

describe('column arithmetic', () => {
  // The widths are IMPORTED, not re-declared. A test carrying its own copy of these numbers stays green while the stylesheet walks off the
  // page — which is exactly what happened to the previous version of this suite.
  it('fills the 612pt page width exactly for 1 to 9 selected documents', () => {
    // 612 less 30pt padding each side. Both LETTER and LEGAL are 612 wide, so this one figure serves both — see lib/doc201/pdf/paper.ts.
    expect(PDF_USABLE_W).toBe(552)
    for (let n = 1; n <= DOC201_GRID_KEYS.length; n++) {
      const { docW, nameW } = chaseGridLayout(n)
      expect(PDF_NUM_COL_W + nameW + docW * n + PDF_OK_COL_W + PDF_TICK_COL_W).toBe(PDF_USABLE_W)
      expect(nameW).toBeGreaterThanOrEqual(PDF_NAME_COL_MIN_W)
    }
  })

  it('keeps the nine document columns at 41pt with a 115pt name column (the minimum 108 is not needed)', () => {
    // The ninth grid document (license training certificate, 2026-12) took the columns from 47 to 41pt (floor(376 / 9)); the name column is the
    // remainder: 552 - 68 fixed - 9 * 41 = 115, above its 108 minimum, so it did not have to narrow. Portrait and one set of widths are kept.
    const { docW, nameW } = chaseGridLayout(DOC201_GRID_KEYS.length)
    expect(DOC201_GRID_KEYS).toHaveLength(9)
    expect(docW).toBe(41)
    expect(nameW).toBe(115)
    expect(nameW).toBeGreaterThanOrEqual(PDF_NAME_COL_MIN_W)
  })

  it('leaves the guard name at least 100pt of text at 9 documents (the column less its rule and both paddings)', () => {
    const { nameW } = chaseGridLayout(DOC201_GRID_KEYS.length)
    expect(nameW - 0.5 - PDF_NAME_PAD_LEFT - PDF_NAME_PAD_RIGHT).toBeGreaterThanOrEqual(100)
  })

  it('widens the document columns as documents are deselected (capped), the name column taking the rest', () => {
    const widths = DOC201_GRID_KEYS.map((_, i) => chaseGridLayout(i + 1).docW)
    expect(widths).toEqual([...widths].sort((a, b) => b - a))          // never narrower with fewer documents
    expect(chaseGridLayout(2).docW).toBeGreaterThan(chaseGridLayout(9).docW)
    expect(chaseGridLayout(1).docW).toBe(PDF_DOC_COL_MAX_W)
    expect(chaseGridLayout(1).nameW).toBeGreaterThan(chaseGridLayout(9).nameW)
  })

  it('lists the number column first and Done last, with the three fixed widths', () => {
    expect(PDF_NUM_COL_W).toBe(16)
    expect(PDF_TICK_COL_W).toBe(20)
    expect(PDF_OK_COL_W).toBe(32)
  })

  it('lays the grid out at exactly the nominal widths (the rows carry no horizontal padding to shrink them)', async () => {
    // A row wider than its container is squeezed by flex-shrink: the cells measured 46.5pt instead of 47 when rows had 3pt side padding.
    const [page] = await layoutPages(Detachment201Pdf({ data: sample }))
    const { docW, nameW } = chaseGridLayout(DOC201_GRID_KEYS.length)
    expect(page.rows.length).toBeGreaterThan(0)
    for (const r of page.rows) {
      expect(r.cellWidths).toEqual(DOC201_GRID_KEYS.map(() => docW))
      expect(r.nameWidth).toBe(nameW)
      expect(r.columnWidths).toEqual([PDF_NUM_COL_W, nameW, ...DOC201_GRID_KEYS.map(() => docW), PDF_OK_COL_W, PDF_TICK_COL_W])
      expect(r.columnWidths.reduce((a, b) => a + b, 0)).toBe(PDF_USABLE_W)
    }
  }, 20000)

  it('lays the grid out at the nominal widths for 3 selected documents too (the number column at 16pt, Done at 20pt)', async () => {
    const docKeys = ['nbi_clearance', 'medical_cert', 'lesc'] as const
    const [page] = await layoutPages(Detachment201Pdf({ data: { ...sample, docKeys: [...docKeys] } }))
    const { docW, nameW } = chaseGridLayout(3)
    for (const r of page.rows) expect(r.columnWidths).toEqual([PDF_NUM_COL_W, nameW, docW, docW, docW, PDF_OK_COL_W, PDF_TICK_COL_W])
  }, 20000)
})

describe('cell vocabulary fits the cell (real Arimo advance widths)', () => {
  // THE check with teeth: every token pdfCellFor can print, measured with the font's own glyph advances at 7pt (bold where the cell goes
  // red), must fit docW - 2 * padding - the 0.5pt rule, less a further 0.5pt in hand. Widening a fixed column or adding a longer token fails here.
  const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
  async function measurer() {
    // @ts-expect-error -- fontkit is a transitive dependency of @react-pdf and ships no type declarations
    const fontkit: any = await import('fontkit')
    const open = fontkit.openSync ?? fontkit.default.openSync
    const fonts = { normal: open(path.join(FONT_DIR, 'Arimo-Regular.ttf')), bold: open(path.join(FONT_DIR, 'Arimo-Bold.ttf')) }
    return (text: string, tone: PdfCellTone, size = 7) => {
      const f = tone === 'red' ? fonts.bold : fonts.normal
      return (f.layout(text).glyphs as Array<{ advanceWidth: number }>).reduce((a, g) => a + g.advanceWidth, 0) * size / f.unitsPerEm
    }
  }
  const { docW } = chaseGridLayout(DOC201_GRID_KEYS.length)
  const budget = docW - 2 * PDF_DOC_CELL_PAD_X - 0.5 - 0.5
  it('the model\'s cell budget is the layout\'s (docW less padding, the column rule and 0.5pt in hand)', () => {
    expect(CELL_TEXT_BUDGET_PT).toBe(budget)
  })

  const needs = [
    { text: 'Not filed', tone: 'red' as const }, { text: '1946d over', tone: 'red' as const }, { text: '999d over', tone: 'red' as const },
    { text: '364d over', tone: 'amber' as const }, { text: 'due in 30d', tone: 'amber' as const }, { text: 'due today', tone: 'amber' as const },
  ]
  it('every line pdfCellFor can print, in every need / pending combination, fits the 9-document cell', async () => {
    const m = await measurer()
    const lines: Array<{ text: string; width: number }> = []
    for (const need of [undefined, ...needs]) for (const pending of [false, true]) {
      const cell = pdfCellFor(need, pending)
      for (const l of [cell.line1, cell.line2]) if (l) lines.push({ text: l.text, width: m(l.text, l.tone) })
    }
    expect(lines.length).toBeGreaterThan(5)
    const worst = lines.reduce((a, b) => (b.width > a.width ? b : a))
    expect(worst.width, `widest token "${worst.text}"`).toBeLessThanOrEqual(budget)
  })

  it('the stated worst cases all fit inside the cell: 999d over, 1946d over, due in 30d, Not filed, pending', async () => {
    const m = await measurer()
    const worstCases: Array<[string, PdfCellTone]> = [
      ['999d over', 'red'], ['1946d over', 'red'], ['due in 30d', 'amber'], ['Not filed', 'red'], ['pending', 'muted'],
    ]
    for (const [text, tone] of worstCases) expect(m(text, tone), `${text} (${tone})`).toBeLessThanOrEqual(budget)
  })

  it('the model\'s built-in Arimo width table matches the font (so the cut-to-fit in the pure model is honest)', async () => {
    const m = await measurer()
    for (const text of ['with Jhoemar…', 'Bring orig.', '1946d over', 'Wilfredo', 'by 30 Sep', 'Not filed', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 ,.;:()-+/…']) {
      for (const tone of ['amber', 'red'] as const) {
        expect(arimoTextWidth(text, tone === 'red'), text).toBeCloseTo(m(text, tone), 0)
      }
    }
  })

  it('the "In date" tally fits its column', async () => {
    const m = await measurer()
    expect(m('8 of 8', 'muted', 7.5) + 3).toBeLessThanOrEqual(PDF_OK_COL_W)
  })

  // Header text is bold 7pt Title case, so the "red" (bold) measurement is the right one; 0.5pt is the column rule.
  it('the "Done" header fits the Done column, and a 3-digit row number fits the number column (real Arimo advances)', async () => {
    const m = await measurer()
    // Done is 20pt: the 17.5pt label plus the two column rules (the header cell has no side padding) leaves 1pt in hand; the 9pt tick box is centred in what is left.
    expect(m('Done', 'red') + 2 * 0.5 + 1, 'Done, both rules, 1pt in hand').toBeLessThanOrEqual(PDF_TICK_COL_W)
    expect(9 + 2 * 0.5, 'the tick box and both rules').toBeLessThanOrEqual(PDF_TICK_COL_W)
    // # is 16pt: 12.5pt of digits plus 2pt right padding and the left rule leaves 0.99pt in hand.
    expect(m('198', 'muted', 7.5) + PDF_NUM_PAD_RIGHT + 0.5 + 0.9, '"198" at 7.5pt, right padding, left rule, ~1pt in hand').toBeLessThanOrEqual(PDF_NUM_COL_W)
    expect(m('888', 'muted', 7.5) + PDF_NUM_PAD_RIGHT + 0.5 + 0.9, 'widest 3-digit number').toBeLessThanOrEqual(PDF_NUM_COL_W)
  })

  it('"In date" stays on one line in its header cell (bold 7pt, 3pt right padding, left rule and some left padding)', async () => {
    const m = await measurer()
    expect(m('In date', 'red') + 3 + 0.5 + 2).toBeLessThanOrEqual(PDF_OK_COL_W)
  })

  it('"Guard" (the name header) fits the narrowest name column with its left padding', async () => {
    const m = await measurer()
    expect(m('Guard', 'red') + PDF_NAME_PAD_LEFT + 0.5).toBeLessThanOrEqual(PDF_NAME_COL_MIN_W)
  })

  it('a guard with a need in all 9 columns lays out one line per cell (rendered), with no "bring orig." anywhere on the page', async () => {
    const data: Detachment201PdfData = {
      ...sample,
      rows: [{
        name: 'Santos, Maria', guardCode: 'G-9', okCount: 0, pending: [],
        needs: DOC201_GRID_KEYS.map((k) => ({ key: k, label: DOC201_GRID_SHORT_LABELS[k], text: '1946d over', tone: 'red' as const })),
      }],
    }
    const [page] = await layoutPages(Detachment201Pdf({ data }))
    const [row] = page.rows
    expect(row.cellLineCounts).toHaveLength(9)
    for (const c of row.cellLineCounts) expect(c).toEqual([1])
    expect(row.cellTexts[0]).toEqual(['1946d over'])
    expect(page.text.join(' ').toLowerCase()).not.toContain('bring orig')
  }, 20000)
})

describe('pdfCellFor (every state)', () => {
  const need = (text: string, tone: 'red' | 'amber') => ({ text, tone })
  it('blank when nothing is needed', () => {
    expect(pdfCellFor(undefined, false)).toEqual({})
  })
  it('a date need alone', () => {
    expect(pdfCellFor(need('Not filed', 'red'), false)).toEqual({ line1: { text: 'Not filed', tone: 'red' } })
    expect(pdfCellFor(need('142d over', 'amber'), false)).toEqual({ line1: { text: '142d over', tone: 'amber' } })
    expect(pdfCellFor(need('due in 12d', 'amber'), false)).toEqual({ line1: { text: 'due in 12d', tone: 'amber' } })
  })
  it('pending alone is muted', () => {
    expect(pdfCellFor(undefined, true)).toEqual({ line1: { text: 'pending', tone: 'muted' } })
  })
  it('a need wins over pending for line 1 (a document with a date need is not pending)', () => {
    expect(pdfCellFor(need('Not filed', 'red'), true).line1?.text).toBe('Not filed')
  })
  it('dayMonthLabel reads the key, not a Date', () => {
    expect(dayMonthLabel('2026-11-12')).toBe('12 Nov')
    expect(dayMonthLabel('2026-01-05')).toBe('5 Jan')
    expect(dayMonthLabel('garbage')).toBe('garbage')
  })
})

describe('the chase grid (one column per selected document)', () => {
  const table = (docKeys: Detachment201PdfData['docKeys'], r: Detachment201PdfChaseRow[] = rows) =>
    readChaseMatrix(ChaseListTable({ rows: r, docKeys }))

  it('prints a column for every selected document in grid order, headed by the short label, then "In date"', () => {
    const m = table(DOC201_GRID_KEYS)
    expect(m.headerKeys).toEqual([...DOC201_GRID_KEYS])
    expect(m.headerLabels).toEqual(DOC201_GRID_KEYS.map((k) => DOC201_GRID_SHORT_LABELS[k]))
    expect(m.headerLabels).toEqual(['Neuro-Psych', 'Drug Test', 'NBI', 'Barangay', 'Police', 'APE', 'Chest PA', 'Training', 'LESC'])
  })

  it('has no DATE column and heads the tally "In date" on one line', async () => {
    const [page] = await layoutPages(Detachment201Pdf({ data: sample }))
    const head = JSON.stringify(ChaseListTable({ rows, docKeys: DOC201_GRID_KEYS }), (_k, v) => (typeof v === 'function' ? undefined : v))
    expect(head).not.toContain('"Date"')
    expect(head).toContain('"In date"')
    expect(head).not.toContain('In\\ndate')
    expect(page.rows).toHaveLength(2)
  }, 20000)

  it('orders the columns #, Guard, documents, In date, Done — one Title case header style throughout', () => {
    const m = table(DOC201_GRID_KEYS)
    expect(m.headerTexts).toEqual(['#', 'Guard', ...DOC201_GRID_KEYS.map((k) => DOC201_GRID_SHORT_LABELS[k]), 'In date', 'Done'])
    // Title case, not the old UPPERCASE "DONE" / "GUARD" mixed with Title case document labels
    expect(m.headerTexts.filter((t) => ['DONE', 'GUARD', 'IN DATE'].includes(t))).toEqual([])
    // the tally is the second-to-last cell and Done (the tick box, no text) the last
    expect(m.rows[0].ok).toBe('3 of 9')
  })

  it('numbers the guards 1..N in order, from 1 on every table (the number is the guard\'s)', () => {
    const many = Array.from({ length: 5 }, (_, i): Detachment201PdfChaseRow => ({ ...rows[0], name: `Guard ${i}` }))
    expect(table(DOC201_GRID_KEYS, many).rows.map((r) => r.num)).toEqual(['1', '2', '3', '4', '5'])
    expect(table(DOC201_GRID_KEYS, many.slice(0, 2)).rows.map((r) => r.num)).toEqual(['1', '2'])
  })

  it('an excluded document has no column; the rest keep grid order', () => {
    const sel = makeDocSelection(['lesc', 'nbi_clearance', 'chest_xray'], false)   // given out of order, canonicalised
    const m = table(sel.keys)
    expect(m.headerKeys).toEqual(['nbi_clearance', 'chest_xray', 'lesc'])
    expect(m.headerLabels).not.toContain('Drug Test')
    expect(Object.keys(m.rows[0].cells)).toEqual(['nbi_clearance', 'chest_xray', 'lesc'])
    expect(m.rows[0].ok).toBe('3 of 3')
  })

  it('lands each need in its own document column; the tally reads "3 of 9"', () => {
    const m = table(DOC201_GRID_KEYS)
    const juan = m.rows[0]
    expect(juan.name).toBe('Dela Cruz, Juan Miguel S.')
    expect(juan.code).toBe('G-1234')
    expect(juan.cells.nbi_clearance).toBe('Not filed')
    expect(juan.cells.neuro_psych).toBe('1240d over')
    expect(juan.cells.barangay_clearance).toBe('84d over')
    expect(juan.cells.medical_cert).toBe('due in 12d')
    // Nothing to chase: blank. A pending renewal shows muted in ITS column, not as a chase instruction.
    expect(juan.cells.police_clearance).toBe('')
    expect(juan.cells.chest_xray).toBe('')
    expect(juan.cells.lesc).toBe('')
    expect(juan.cells.drug_test).toBe('pending')
    expect(juan.ok).toBe('3 of 9')
  })

  it('a guard\'s "Police 1946d over" lands in the Police column and nowhere else', () => {
    const police: Detachment201PdfChaseRow = {
      name: 'Reyes, Pedro', guardCode: '777', okCount: 7, pending: [],
      needs: [{ key: 'police_clearance', label: 'Police', text: '1946d over', tone: 'red' }],
    }
    const m = table(DOC201_GRID_KEYS, [police])
    expect(m.rows[0].cells.police_clearance).toBe('1946d over')
    expect(Object.entries(m.rows[0].cells).filter(([, v]) => v !== '').map(([k]) => k)).toEqual(['police_clearance'])
  })

  it('a zero-record guard (real builder) shows "Not filed" in every one of the nine columns — never NEVER FILED on paper', () => {
    const { rows: docRows } = buildGuardDocRows([guard('g9', 'Zero Record')], [], TODAY)
    const pdfRows = buildChaseListRows(docRows).map(chaseListRowToPdfRow)
    const m = table(DOC201_GRID_KEYS, pdfRows)
    expect(Object.values(m.rows[0].cells)).toEqual(DOC201_GRID_KEYS.map(() => 'Not filed'))
  })

  it('prints "Supervisor" / "SA" / "Office" on the code line of a non-guard (never after the name, where it broke mid-word) and nothing for a guard', () => {
    const people: Doc201Guard[] = [
      { ...guard('p1', 'Guard Gil'), employeeType: 'guard' },
      { ...guard('p2', 'Super Sam'), employeeType: 'supervisor' },
      { ...guard('p3', 'Assistant Ada'), employeeType: 'sa' },
      { ...guard('p4', 'Office Olga'), employeeType: 'office' },
      { ...guard('p5', 'Unknown Uma'), employeeType: null },
    ]
    const { rows: docRows } = buildGuardDocRows(people, [], TODAY)
    const m = table(DOC201_GRID_KEYS, buildChaseListRows(docRows).map(chaseListRowToPdfRow))
    const byName = Object.fromEntries(m.rows.map((r) => [r.name, r.code]))
    expect(byName).toEqual({
      'Guard Gil': 'p1', 'Super Sam': 'p2  ·  Supervisor', 'Assistant Ada': 'p3  ·  SA', 'Office Olga': 'p4  ·  Office', 'Unknown Uma': 'p5',
    })
  })

  it('the sign-off block sits in the LAST guard\'s wrap={false} wrapper, and only there', () => {
    const m = table(DOC201_GRID_KEYS, [...rows, ...rows])
    expect(m.rows.map((r) => r.hasSignOff)).toEqual([false, false, false, true])
    expect(readChaseMatrix(ChaseListTable({ rows, docKeys: DOC201_GRID_KEYS, signOff: false })).rows.some((r) => r.hasSignOff)).toBe(false)
  })

  it('wires data.docKeys to the table the document renders', () => {
    const el = Detachment201Pdf({ data: { ...sample, docKeys: ['nbi_clearance', 'lesc'] } })
    expect(JSON.stringify(el, (_k, v) => (typeof v === 'function' ? undefined : v))).toContain('"docKeys":["nbi_clearance","lesc"]')
  })
})

describe('rows per page (measured on a rendered sheet: plain rows AND rows with a need in every column)', () => {
  // Two-line guard rows (~24.6pt) under the letterhead + title + stat boxes + legend + header. The numbers below were read off rendered
  // PDFs (the layout engine's own page contents), never computed by hand. A guard row with a need in all 8 columns is no
  // taller than a plain one.
  const plain = (i: number): Detachment201PdfChaseRow => ({
    name: `Guard ${i}`, guardCode: `C${i}`, okCount: 6, pending: [],
    needs: [{ key: 'police_clearance', label: 'Police', text: '1946d over', tone: 'red' }, { key: 'lesc', label: 'LESC', text: 'Not filed', tone: 'red' }],
  })
  const full = (i: number): Detachment201PdfChaseRow => ({
    name: `Guard ${i}`, guardCode: `C${i}`, okCount: 0, pending: [],
    needs: DOC201_GRID_KEYS.map((k) => ({ key: k, label: k, text: '1946d over', tone: 'red' as const })),
  })
  const runs = async (make: (i: number) => Detachment201PdfChaseRow, n: number, paper: 'LETTER' | 'LEGAL') =>
    layoutPages(Detachment201Pdf({ data: { ...sample, paper, counts: counts(n), rows: Array.from({ length: n }, (_, i) => make(i)) } }))
  const perPage = (pages: Awaited<ReturnType<typeof runs>>) => pages.map((p) => p.rows.length)

  it('LETTER: 20 rows on page one, 28 on each later page', async () => {
    for (const make of [plain, full]) expect(perPage(await runs(make, 80, 'LETTER'))).toEqual([20, 28, 28, 4])
  }, 60000)

  it('LEGAL: 28 rows on page one (the tile docs line costs one row), 37 on each later page — more than LETTER', async () => {
    for (const make of [plain, full]) expect(perPage(await runs(make, 80, 'LEGAL'))).toEqual([28, 37, 15])
  }, 60000)
})

describe('realistic guard names at 8 documents (rendered)', () => {
  // Names measured at 8pt bold with the real Arimo advances: 'Dela Cruz, Juan Miguel S.' is 97.4pt, so it needs the 100pt+ of name text; the column
  // used to be 93.5pt wide there and wrapped it to a third line. The code line is Courier 7pt (4.2pt a character) plus the Arimo role tag.
  const longNames = ['Dela Cruz, Juan Miguel S.', 'Bonifacio, Wilhelmina R.', 'De Los Santos, Maria Luz', 'Villanueva, Ma. Cristina', 'Dela Cruz, Maximiliano Jr']
  const realistic = (i: number): Detachment201PdfChaseRow => ({
    name: longNames[i % longNames.length], guardCode: `EW-2026-${String(1000 + i).slice(-4)}`, okCount: 6, pending: [],
    needs: [{ key: 'police_clearance', label: 'Police', text: '1946d over', tone: 'red' }, { key: 'lesc', label: 'LESC', text: 'Not filed', tone: 'red' }],
  })
  const sheetOf = (n: number, paper: 'LETTER' | 'LEGAL') =>
    layoutPages(Detachment201Pdf({ data: { ...sample, paper, counts: counts(n), rows: Array.from({ length: n }, (_, i) => realistic(i)) } }))

  it('each realistic name stays on ONE line, over a one-line code line', async () => {
    const [page] = await sheetOf(10, 'LETTER')
    expect(page.rows.map((r) => r.name)).toEqual(longNames.concat(longNames))
    for (const r of page.rows) expect(r.nameLineCounts, r.name).toEqual([1, 1])
  }, 30000)

  it('a 12-character code with the longest role tag ("  ·  Supervisor") stays on one line beside the name', async () => {
    const data: Detachment201PdfData = { ...sample, counts: counts(1), rows: [{ ...realistic(0), guardCode: 'EW-2026-0001', roleTag: 'Supervisor' }] }
    const [page] = await layoutPages(Detachment201Pdf({ data }))
    expect(page.rows[0].nameLineCounts).toEqual([1, 1])
  }, 30000)

  it('LETTER: 20 rows on page one, 28 on each later page, the same as with short names', async () => {
    expect((await sheetOf(80, 'LETTER')).map((p) => p.rows.length)).toEqual([20, 28, 28, 4])
  }, 60000)

  it('LEGAL: 28 rows on page one, 37 on each later page, the same as with short names', async () => {
    expect((await sheetOf(80, 'LEGAL')).map((p) => p.rows.length)).toEqual([28, 37, 15])
  }, 60000)
})

describe('the sign-off is never orphaned', () => {
  // Rows that exactly fill a page: the sign-off must not be left alone on the next page — the last guard moves with it (wrap={false}).
  const rowsOf = (n: number): Detachment201PdfChaseRow[] =>
    Array.from({ length: n }, (_, i) => ({
      name: `Guard ${i}`, guardCode: `C${i}`, okCount: 6, pending: [],
      needs: [{ key: 'police_clearance' as const, label: 'Police', text: '1946d over', tone: 'red' as const }],
    }))
  const sheet = (n: number, paper: 'LETTER' | 'LEGAL') =>
    layoutPages(Detachment201Pdf({ data: { ...sample, paper, counts: counts(n), rows: rowsOf(n) } }))

  const cases: Array<['LETTER' | 'LEGAL', number, number]> = [['LETTER', 20, 28], ['LEGAL', 29, 37]]
  for (const [paper, first, later] of cases) {
    it(`${paper}: one sign-off, on the last page, beside at least one guard, for row counts around the end of page 1 and page 2`, async () => {
      for (const n of [first - 1, first, first + 1, first + later - 1, first + later, first + later + 1]) {
        const pages = await sheet(n, paper)
        const total = pages.reduce((a, p) => a + signOffCount(p), 0)
        expect(total, `${paper} ${n} rows: sign-off count`).toBe(1)
        const last = pages[pages.length - 1]
        expect(signOffCount(last), `${paper} ${n} rows: sign-off on the last page`).toBe(1)
        expect(last.rows.length, `${paper} ${n} rows: last page has a guard`).toBeGreaterThanOrEqual(1)
        expect(last.rows.at(-1)!.hasSignOff).toBe(true)
        expect(pages.every((p) => p.rows.length > 0)).toBe(true)
        expect(pages.reduce((a, p) => a + p.rows.length, 0)).toBe(n)
      }
    }, 90000)
  }

  it('LETTER: exactly 20 rows leave the 20th guard for page two, carried together with the sign-off', async () => {
    const pages = await sheet(20, 'LETTER')
    expect(pages.map((p) => p.rows.length)).toEqual([19, 1])
    expect(pages[1].rows[0].name).toBe('Guard 19')
    expect(pages[1].rows[0].hasSignOff).toBe(true)
  }, 30000)

  it('exports the one footer component the pack reuses', () => {
    expect(typeof ChasePageFooter).toBe('function')
  })
})

describe('chaseListRowToPdfRow', () => {
  it('carries a zero-record guard through as an all-missing row, worded "Not filed" for paper', () => {
    const { rows: docRows } = buildGuardDocRows([guard('g1', 'Zero Record')], [], TODAY)
    const pdfRows = buildChaseListRows(docRows).map(chaseListRowToPdfRow)
    expect(pdfRows).toHaveLength(1)
    // Every one of the eight documents, including LESC — which lives on employees.license_expiry_date rather than employee_document_records,
    // so a records-only view of the world would omit it here and print a sheet that silently under-reports what the guard is missing.
    expect(pdfRows[0].needs).toHaveLength(DOC201_GRID_KEYS.length)
    expect(pdfRows[0].needs.map((n) => n.key).sort()).toEqual([...DOC201_GRID_KEYS].sort())
    expect(pdfRows[0].needs.every((n) => n.text === 'Not filed' && n.tone === 'red')).toBe(true)
    expect(pdfRows[0].okCount).toBe(0)
  })

  it('leaves the screen\'s wording alone: the domain row still says NEVER FILED', () => {
    const { rows: docRows } = buildGuardDocRows([guard('g1', 'Zero Record')], [], TODAY)
    expect(buildChaseListRows(docRows)[0].needs[0].text).toBe('NEVER FILED')
  })

  it('lists a guard ONCE however many chase routes their documents span', () => {
    // The whole point of the rewrite. Walk-in + clinic + licence problems on one person used to print three separate rows on three tables.
    const records: Doc201Record[] = [
      { employeeId: 'g2', docKey: 'nbi_clearance', expiryDate: '2024-01-01' },   // walk-in, severe
      { employeeId: 'g2', docKey: 'drug_test', expiryDate: '2026-08-01' },       // clinic, mild
      { employeeId: 'g2', docKey: DOC201_LESC_KEY, expiryDate: '2026-09-10' },   // licence, expiring
    ]
    const { rows: docRows } = buildGuardDocRows([guard('g2', 'Cruz, Ana')], records, TODAY)
    const list = buildChaseListRows(docRows)
    expect(list).toHaveLength(1)
    expect(chaseListTotals(list).guards).toBe(1)

    const pdfRow = chaseListRowToPdfRow(list[0])
    expect(pdfRow.name).toBe('Cruz, Ana')
    // Worst-first: the six never-filed documents lead (canonical grid order among themselves), then expired most-overdue first, then
    // due-soon. Tone tracks SEVERITY rather than state.
    expect(pdfRow.needs.map((n) => `${n.label}:${n.tone}`)).toEqual([
      'Neuro-Psych:red', 'Barangay:red', 'Police:red', 'APE:red', 'Chest PA:red', 'Training:red',
      'NBI:red', 'Drug Test:amber', 'LESC:amber',
    ])
    expect(pdfRow.needs[0].text).toBe('Not filed')
    expect(pdfRow.needs.at(-1)?.text).toMatch(/^due in \d+d$/)
  })

  it('prints a document awaiting review as pending, never as a chase instruction', () => {
    const records: Doc201Record[] = [
      { employeeId: 'g3', docKey: 'nbi_clearance', expiryDate: '2024-01-01' },
      { employeeId: 'g3', docKey: 'drug_test', expiryDate: '2024-01-01', pendingRenewalId: 'sub-1' },
    ]
    const { rows: docRows } = buildGuardDocRows([guard('g3', 'Reyes, Pedro')], records, TODAY)
    const pdfRow = chaseListRowToPdfRow(buildChaseListRows(docRows)[0])
    expect(pdfRow.pending).toEqual([{ key: 'drug_test', label: 'Drug Test' }])
    expect(pdfRow.needs.map((n) => n.label)).not.toContain('Drug Test')
  })
})

describe('chaseListRowToPdfRow — no original-copy fields', () => {
  it('a printed row carries no bringByKey / otherOriginals (owner 2026-11-12: the compliance pack has no originals)', () => {
    const { rows: docRows } = buildGuardDocRows([guard('g4', 'Lim, Ana')], [{ employeeId: 'g4', docKey: 'nbi_clearance', expiryDate: '2024-01-01' }], TODAY)
    const row = chaseListRowToPdfRow(buildChaseListRows(docRows)[0])
    expect(row).not.toHaveProperty('bringByKey')
    expect(row).not.toHaveProperty('otherOriginals')
  })
})
