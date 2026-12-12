// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { PostInspectionsReportPdf, creditedChecksText, areaRollupChecksText } from './PostInspectionsReportPdf'
import { pdfText } from '../../../../e2e/fixtures/pdf-text'
import type { ReportModel } from '@/lib/post-inspections/report'

describe('creditedChecksText (the PDF wording matches the on-screen scorecards and Checks filed tile)', () => {
  it('credited/required, no extra note when nothing was over-filed', () => {
    expect(creditedChecksText(5, 7, 5)).toEqual({ main: '5/7', extra: null })
  })
  it('over-filing never reads like 823/224: credited/required plus +N extra', () => {
    expect(creditedChecksText(224, 224, 823)).toEqual({ main: '224/224', extra: '+599 extra' })
  })
})

describe('areaRollupChecksText (per-area Checks column)', () => {
  const base = { areaCode: 'T1', areaName: 'Gate', shift: 'DS', days: 2, zeroDays: 1, pct: 50 } as const
  it('shows credited/required with +N extra when over-filed', () => {
    expect(areaRollupChecksText({ ...base, filed: 5, credited: 4, required: 8 })).toEqual({ main: '4/8', extra: '+1 extra' })
  })
  it('has no extra note when filed <= credited', () => {
    expect(areaRollupChecksText({ ...base, filed: 4, credited: 4, required: 8 })).toEqual({ main: '4/8', extra: null })
  })
})

const model: ReportModel = {
  variant: 'internal',
  detachmentName: 'Synthetic Post',
  periodLabel: 'Jul 1 – Jul 1, 2026',
  targetPct: 85,
  tiles: { overallPct: 71, totalFiled: 7, totalRequired: 7, totalCredited: 5, zeroAreaDays: 0, serious: 0, warning: 0, openFindings: 0, shiftLabel: null },
  matrix: { sections: [], days: [] },
  scorecards: [{ employeeId: 'e1', name: 'Santos, M.', filed: 6, required: 4, credited: 4, pct: 100, areaDays: 1, zeroDays: 0 }],
  areaRollups: [],
  findingsSummary: { serious: 0, warning: 0, open: 0, top: [], rest: 0 },
  findings: [],
  findingsTruncated: false,
  filters: null,
} as unknown as ReportModel

// Area, Shift, Days, then the Checks cell: credited/required with the muted extra note (the raw filed/required would read 8/8).
const AREA_ROW_CHECKS = /SUP.{0,6}Test Supervision Post DS \d+ 6\/8 \+2 extra/

describe('PostInspectionsReportPdf', () => {
  it.each(['internal', 'client'] as const)('renders the %s variant with credited totals', async (variant) => {
    const buf = await renderToBuffer(PostInspectionsReportPdf({ model: { ...model, variant, areaRollups: variant === 'internal' ? [{ areaCode: 'T1', areaName: 'Gate', shift: 'DS', days: 2, filed: 5, credited: 4, required: 8, zeroDays: 1, pct: 50 }] : null }, generatedAt: '2026-07-09T00:00:00Z' }))
    expect(buf.length).toBeGreaterThan(1000)
  })

  // The e2e smoke asserts this same regex (keep them in step) on the real compliance PDF (e2e/smoke/batch3-screens.spec.ts). The em dash between code and
  // name does not survive the standard-font extraction, so the regex tolerates whatever sits there.
  it('the per-area Checks cell reads credited/required + "+N extra", not raw filed/required', async () => {
    const area = { areaCode: 'SUP', areaName: 'Test Supervision Post', shift: 'DS', days: 2, filed: 8, credited: 6, required: 8, zeroDays: 0, pct: 75 }
    const row = { areaCode: 'SUP', areaName: 'Test Supervision Post', reqPerDay: 4, cells: [{ label: '6/4', band: 'green', star: false, future: false, inProgress: false, dimmed: false }] }
    const withTable = { ...model, matrix: { days: ['2026-07-01'], sections: [{ shift: 'DS', rows: [row] }] }, areaRollups: [area] } as unknown as ReportModel
    const buf = await renderToBuffer(PostInspectionsReportPdf({ model: withTable, generatedAt: '2026-07-09T00:00:00Z' }))
    const text = pdfText(buf).replace(/\s+/g, ' ')
    expect(text).toMatch(AREA_ROW_CHECKS)
  })
})
