// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { ExperiencePdf, type ExperiencePdfData } from './ExperiencePdf'
import type { StockMonthRow } from '@/lib/experience/stock-series'

const MONTHS = [
  '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02',
  '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08',
]

/** A plausible 12-month series: the at-risk column is blank until the status
 *  ledger starts (Apr '26), which is the live shape until ~Apr 2027. */
const stockSeries: StockMonthRow[] = MONTHS.map((month, i) => ({
  month,
  asOf: month === '2026-08' ? '2026-08-24' : `${month}-28`,
  counted: 1700 + i * 7,
  unknown: 7,
  totalYears: 4799 + i * 40,
  avgYears: 2.8 + i * 0.01,
  medianYears: 1.5,
  // Year-to-date share: restarts at the January boundary.
  newHirePct: i < 4 ? 34 : (i - 4) * 6,
  atRiskYears: i < 7 ? null : 100 + i,
  // The month-over-month split is a CSV-only column set — the PDF's monthly
  // block ships without it, so these rows carry none.
  delta: null,
  deltaDisplay: null,
}))

const data: ExperiencePdfData = {
  windowLabel: 'Last 30 days',
  scopeLabel: 'Within Eagle Watch',
  detachmentLabel: 'All detachments',
  generatedAt: '2026-08-24 09:30 PHT',
  stock: { totalYears: 5258, avgYears: 2.9, medianYears: 1.5, counted: 1784, unknown: 7 },
  flow: { gainedYears: 12.5, lostYears: 30.25, netYears: -17.75, gainedCount: 40, lostCount: 22, rehireSharePct: 12 },
  atRiskYears: 114,
  early: { pct: 33.2, early: 314, midEarly: 122, dated: 946, undated: 52, backouts: 175, total: 1173 },
  boomerang: { pct: 0.5, returned: 2, matured: 428, recent: 577, recentReturned: 9, backouts: 175, total: 1180 },
  bands: [
    { band: '<1y', count: 500 }, { band: '1-3y', count: 700 },
    { band: '3-5y', count: 300 }, { band: '5-10y', count: 200 },
    { band: '10y+', count: 80 }, { band: 'unknown', count: 7 },
  ],
  gained: [],
  lost: [],
  milestones: [],
  milestoneMonthLabel: "Aug '26",
  stockSeries,
  stockSeriesEwOnly: false,
}

describe('ExperiencePdf — monthly stock block', () => {
  it('renders the sparkline strip and the 12-month table', async () => {
    const buf = await renderToBuffer(ExperiencePdf({ data }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(buf.length).toBeGreaterThan(1000)
  }, 20000)

  it('renders when the series is entirely blank (no month is answerable)', async () => {
    // sparklineSegments yields no segments AND no dots here — the strip must
    // fall back to empty space rather than emitting a degenerate <Svg>.
    const blank = stockSeries.map(r => ({
      ...r, totalYears: null, avgYears: null, medianYears: null, newHirePct: null, atRiskYears: null,
    }))
    const buf = await renderToBuffer(ExperiencePdf({ data: { ...data, stockSeries: blank } }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders the degraded note when the series could not be built', async () => {
    const buf = await renderToBuffer(ExperiencePdf({ data: { ...data, stockSeries: null } }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders the Eagle-Watch-only caveat under the "include outside" scope', async () => {
    const buf = await renderToBuffer(ExperiencePdf({
      data: { ...data, scopeLabel: 'Including outside', stockSeriesEwOnly: true },
    }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders a single-point series (a unit filtered down to one answerable month)', async () => {
    // One non-null value => one DOT, no polyline: the clamp path.
    const onePoint = stockSeries.map((r, i) => (
      i === 11 ? r : { ...r, totalYears: null, avgYears: null, medianYears: null, newHirePct: null, atRiskYears: null }
    ))
    const buf = await renderToBuffer(ExperiencePdf({ data: { ...data, stockSeries: onePoint } }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)
})
