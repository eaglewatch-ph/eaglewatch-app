import { describe, it, expect } from 'vitest'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { renderDmcBuffer } from '../../render'
import { s } from '../styles'
import { formatDmcGroupNo, GROUP_NAME_MAX } from '@/lib/store-groups/label'

// DmcPageBody lays the meta items out in a flexWrap row (styles.ts `meta`), so a long item wraps onto its own
// line instead of overlapping a neighbour. What can still go wrong is ONE item wider than the printable width.
// react-pdf's built-in Helvetica / Helvetica-Bold are the standard-14 fonts pdf-lib measures, so this uses the
// real glyph metrics (not a character count) at the real font size and page.
const LEGAL_LANDSCAPE_WIDTH = 14 * 72   // <Page size="LEGAL" orientation="landscape"> in DmcPdf.tsx

describe('DMC with the longest group label', () => {
  it('the widest 40-character name still fits the printable width on its own meta line', async () => {
    const doc = await PDFDocument.create()
    const bold = await doc.embedFont(StandardFonts.HelveticaBold)
    const regular = await doc.embedFont(StandardFonts.Helvetica)
    const size = Number(s.meta.fontSize)
    const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))
    const widest = ascii.reduce((a, b) => (regular.widthOfTextAtSize(b, size) > regular.widthOfTextAtSize(a, size) ? b : a))
    const label = formatDmcGroupNo(222, widest.repeat(GROUP_NAME_MAX))
    const width = bold.widthOfTextAtSize('Group No. ', size) + regular.widthOfTextAtSize(label, size)
    const printable = LEGAL_LANDSCAPE_WIDTH - 2 * Number(s.page.paddingHorizontal)
    expect(width).toBeLessThan(printable)
  })
  it('a sheet carrying that label still renders as one page', async () => {
    const buf = await renderDmcBuffer({
      title: 'Planet Sports Detachment Manhour Chart (PAYROLL)', rev: 'REV 00-03-20',
      branchName: 'PS Robinsons Place Iloilo Supercenter', storeGroup: formatDmcGroupNo(222, 'W'.repeat(GROUP_NAME_MAX)), cluster: 'Iloilo',
      periodCode: '2026-09B', periodStartLabel: 'Sep 16, 2026', periodEndLabel: 'Sep 30, 2026',
      dates: [], guards: [], dailyTotals: [], preparedBy: 'A', reviewedBy: 'B', approvedBy: '',
    } as never)
    expect((await PDFDocument.load(buf)).getPageCount()).toBe(1)
  })
})
