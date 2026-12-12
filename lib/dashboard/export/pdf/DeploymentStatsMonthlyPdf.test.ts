// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  comparisonNotes, dailyReportBlocks, dailyReportFootnotes, headlineCell, kpiColumnLabels, provisionalBox, renderMonthlyReportPdf, reportFooter, reportSubject,
  NO_DEPARTMENT_KPI_ROWS,
} from './DeploymentStatsMonthlyPdf'
import {
  RETURN_NOW_FOOTNOTE, RETURN_NOW_LAST_UNFILED_MONTH, buildMonthlyReport, returnNowFootnote, resolveReportMonth, type MonthlyReportModel, type ReportMonth,
} from '@/lib/deployment-stats/monthly-report'
import { buildKpiTable } from '@/lib/deployment-stats/kpi-table'
import { KPI_SHEET_ROWS } from '@/lib/deployment-stats/kpi-sheet-data'
import { eachDayPHT } from '@/lib/datetime/pht'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'

// Synthetic data only.
const asMonth = (r: ReturnType<typeof resolveReportMonth>): ReportMonth => {
  if ('error' in r) throw new Error('expected a month')
  return r
}
const state = (day: string, awaiting: boolean): ImportStateRow => ({
  day, awaiting, run_day: awaiting ? null : '2026-11-06', window_start: null, window_end: '2026-11-05', batch_events: null, batch_returns: null,
} as ImportStateRow)

function fixture(month: string, today: string, opts: { awaitingFrom?: string; unfiled?: boolean; estimated?: boolean; storedZeroOnAwaiting?: boolean; extraRows?: StatRow[] } = {}): MonthlyReportModel {
  const m = asMonth(resolveReportMonth(month, today))
  const days = eachDayPHT(m.prevFrom, m.to)
  const row = (day: string, metric_key: string, dim: string, value: number): StatRow => ({ day, metric_key, dim, value, source: 'app' })
  // The import has not run for an awaiting day, so a stored import-fed value there is a placeholder 0, not a count.
  const zero = (d: string) => opts.storedZeroOnAwaiting === true && opts.awaitingFrom !== undefined && d >= opts.awaitingFrom
  const rows = days.flatMap((d, i) => [
    row(d, 'resigned', 'total', zero(d) ? 0 : 1 + (i % 3)), row(d, 'lacking_relievers_4_1', 'total', 9), row(d, 'dismissed', 'total', zero(d) ? 0 : i % 2), row(d, 'awol_notice', '4th', 1),
    { ...row(d, 'movement_in', 'total', 2 + (i % 4)), ...(opts.estimated && d >= '2026-10-25' ? { value: 2.5, estimated: 1.5 } : {}) }, row(d, 'movement_out', 'total', 3),
    row(d, 'guard_balance', 'active_workforce', 1800 + i), row(d, 'guard_balance', 'idof_deployed', 1700 + i), row(d, 'guard_balance', 'idof_authorized', 1750),
    ...(opts.unfiled ? [row(d, 'status_change_unfiled', 'total', 1), row(d, 'status_change_unfiled', 'on_duty', 1)] : []),
  ])
  rows.push(...(opts.extraRows ?? []))
  const importState = days.map((d) => state(d, opts.awaitingFrom !== undefined && d >= opts.awaitingFrom))
  return buildMonthlyReport({ month: m, nowIso: '2026-11-11T02:30:00Z', rows, importState, kpiTable: buildKpiTable(KPI_SHEET_ROWS) })
}

describe('renderMonthlyReportPdf', () => {
  it('renders a 31-day month to a PDF (logs size and time)', async () => {
    const model = fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29', unfiled: true, estimated: true })
    expect(model.charts.days).toHaveLength(31)
    const t0 = performance.now()
    const buf = await renderMonthlyReportPdf(model)
    const ms = Math.round(performance.now() - t0)
    console.log(`[monthly-pdf] 31-day fixture: ${buf.length} bytes (${(buf.length / 1024).toFixed(1)} KB), render ${ms} ms`)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(buf.length).toBeGreaterThan(5000)
  }, 60000)

  it('renders a one-department report, and a department with no KPI rows', async () => {
    const hr = { ...fixture('2026-10', '2026-11-11'), department: 'HR' }
    hr.kpis = hr.kpis.filter((r, i, a) => i >= a.findIndex((x) => x.sectionTitle === 'HR') && r.sectionTitle !== 'Deployment')
    expect((await renderMonthlyReportPdf(hr)).subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect((await renderMonthlyReportPdf({ ...hr, kpis: [] })).subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 60000)

  it('renders a month with no data and nothing covered', async () => {
    const m = asMonth(resolveReportMonth('2026-11', '2026-11-11'))
    const model = buildMonthlyReport({
      month: m, nowIso: '2026-11-11T02:30:00Z', rows: [], kpiTable: buildKpiTable(KPI_SHEET_ROWS),
      importState: eachDayPHT(m.from, m.to).map((d) => state(d, true)),
    })
    const buf = await renderMonthlyReportPdf(model)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 60000)
})

describe('text helpers', () => {
  it('a provisional month says PROVISIONAL and how far it is covered', () => {
    const box = provisionalBox(fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29' }))
    expect(box?.title).toBe('PROVISIONAL')
    expect(box?.body).toContain('covered through 28 Oct')
    expect(box?.body).toContain('3 days awaiting')
  })

  it('a final month has no PROVISIONAL box', () => {
    expect(provisionalBox(fixture('2026-10', '2026-11-11'))).toBeNull()
  })

  it('31 day columns split into two Daily Report blocks, the Total only on the last', () => {
    const blocks = dailyReportBlocks(fixture('2026-10', '2026-11-11').summary, '2026-10')
    expect(blocks.map((b) => b.columns.length)).toEqual([16, 15])
    expect(blocks.map((b) => b.hasTotal)).toEqual([false, true])
    for (const b of blocks) for (const s of b.sections) for (const r of s.rows) expect(r.cells).toHaveLength(b.columns.length)
  })

  it('awaiting columns carry the marker flag', () => {
    const model = fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29' })
    const [, b2] = dailyReportBlocks(model.summary, model.month.month)
    expect(b2.columns.map((c) => c.awaiting).slice(-3)).toEqual([true, true, true])
    expect(b2.columns.filter((c) => c.awaiting)).toHaveLength(3)
  })

  it('an import-fed cell on an awaiting day prints — (a gap), never a stored 0; stock rows and covered days are untouched', () => {
    const model = fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29', storedZeroOnAwaiting: true })
    const [, b2] = dailyReportBlocks(model.summary, model.month.month)
    const rows = b2.sections.flatMap((s) => s.rows)
    const resigned = rows.find((r) => r.id === 'resigned')!
    expect(resigned.cells.slice(-3)).toEqual(['—', '—', '—'])
    expect(resigned.cells.slice(0, -3).every((c) => c !== '—')).toBe(true)
    // the Total sums the covered days only: it does not count what the paper blanks
    const covered = eachDayPHT('2026-10-01', '2026-10-28').reduce((a, _d, i) => a + 1 + (i % 3), 0)
    expect(resigned.total).toBe(String(covered))
    const stock = rows.find((r) => r.id === 'lr41')!
    expect(stock.cells.slice(-3)).toEqual(['9', '9', '9'])
    expect(dailyReportFootnotes(model).join(' ')).toContain('import-fed rows print —')
  })

  it('a hand-entered value on an awaiting day keeps printing and totalling: only import-fed (metric, dim) pairs are blanked', () => {
    const extraRows: StatRow[] = ['2026-10-27', '2026-10-30'].flatMap((day) => [
      { day, metric_key: 'awol_notice', dim: '2nd', value: 2, source: 'manual' as const },
      { day, metric_key: 'awol_notice', dim: '3rd', value: 1, source: 'manual' as const },
    ])
    const model = fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29', storedZeroOnAwaiting: true, extraRows })
    const [, b2] = dailyReportBlocks(model.summary, model.month.month)
    const rows = b2.sections.flatMap((s) => s.rows)
    const second = rows.find((r) => r.id === 'awol_2nd')!
    // 30 Oct is the middle of the last three columns (29, 30, 31 Oct): a typed-in count shows, it is not a gap
    expect(second.cells.slice(-3)[1]).toBe('2')
    expect(second.total).toBe('4')
    expect(rows.find((r) => r.id === 'awol_3rd')!.total).toBe('2')
    // the same metric's app-filled 4th notice is still blanked on the awaiting days
    expect(rows.find((r) => r.id === 'awol_4th')!.cells.slice(-3)).toEqual(['—', '—', '—'])
  })

  it('under investigation (partial until the import spreads its share) blanks on awaiting days; unfiled status changes (real counts) keep printing', () => {
    const awaiting = ['2026-10-29', '2026-10-30', '2026-10-31']
    const extraRows: StatRow[] = eachDayPHT('2026-10-01', '2026-10-31').flatMap((day) => [
      { day, metric_key: 'under_investigation', dim: 'total', value: 0, source: 'app' as const },
      { day, metric_key: 'status_change_unfiled', dim: 'total', value: 3, source: 'app' as const },
    ])
    const model = fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29', extraRows })
    const [, b2] = dailyReportBlocks(model.summary, model.month.month)
    const rows = b2.sections.flatMap((s) => s.rows)
    expect(awaiting).toHaveLength(3)
    expect(rows.find((r) => r.id === 'under_investigation')!.cells.slice(-3)).toEqual(['—', '—', '—'])
    expect(rows.find((r) => r.id === 'status_unfiled')!.cells.slice(-3)).toEqual(['3', '3', '3'])
    // the footnote says which extra row is blanked, and never claims the unfiled rows are
    const notes = dailyReportFootnotes(model).join(' ')
    expect(notes).toContain('Under investigation prints — on those days too')
    expect(notes).not.toMatch(/unfiled|without a movement[^.]*print —/i)
  })

  it('unfiled-status rows get a † and the Return now footnote', () => {
    const model = fixture('2026-10', '2026-11-11', { unfiled: true })
    const blocks = dailyReportBlocks(model.summary, model.month.month)
    const daggers = blocks[0].sections.flatMap((s) => s.rows).filter((r) => r.dagger).map((r) => r.id)
    expect(daggers).toContain('status_unfiled')
    expect(dailyReportFootnotes(model)).toContain(RETURN_NOW_FOOTNOTE)
  })

  it('no unfiled row on the page, no † footnote', () => {
    expect(dailyReportFootnotes(fixture('2026-10', '2026-11-11'))).not.toContain(RETURN_NOW_FOOTNOTE)
  })

  // PR 4b (B2): presses made before the fixed button reached production stay unfiled, so the † and its note stay for
  // every month up to and including RETURN_NOW_LAST_UNFILED_MONTH and go only from the month after.
  describe('the † follows the cutoff month', () => {
    const daggerIds = (model: MonthlyReportModel, last?: string) =>
      dailyReportBlocks(model.summary, model.month.month, last).flatMap((b) => b.sections.flatMap((s) => s.rows)).filter((r) => r.dagger).map((r) => r.id)
    const dec = () => fixture('2026-12', '2027-01-11', { unfiled: true })

    it('the cutoff is November 2026 and the note names that month, no day', () => {
      expect(RETURN_NOW_LAST_UNFILED_MONTH).toBe('2026-11')
      expect(RETURN_NOW_FOOTNOTE).toContain('before it was fixed in November 2026, which were not filed as movements.')
    })

    it('October 2026: dagger and note', () => {
      const model = fixture('2026-10', '2026-11-11', { unfiled: true })
      expect(daggerIds(model)).toContain('status_unfiled')
      expect(dailyReportFootnotes(model)).toContain(RETURN_NOW_FOOTNOTE)
    })

    it('the cutoff month itself: dagger and note (month to date as well)', () => {
      const model = fixture('2026-11', '2026-11-11', { unfiled: true })
      expect(daggerIds(model)).toEqual(expect.arrayContaining(['status_unfiled', 'status_unfiled_duty']))
      expect(dailyReportFootnotes(model)).toContain(RETURN_NOW_FOOTNOTE)
    })

    it('the month after: neither, though the unfiled rows are on the page', () => {
      const model = dec()
      expect(model.summary.sections.flatMap((s) => s.rows).some((r) => r.id === 'status_unfiled')).toBe(true)
      expect(daggerIds(model)).toEqual([])
      expect(dailyReportFootnotes(model)).toEqual([])
    })

    it('a cutoff of 2026-12 (the deploy slipped over the month boundary) keeps November AND December', () => {
      for (const month of ['2026-11', '2026-12']) {
        const model = fixture(month, '2027-01-11', { unfiled: true })
        expect(daggerIds(model, '2026-12'), month).toContain('status_unfiled')
        expect(dailyReportFootnotes(model, '2026-12'), month).toContain(returnNowFootnote('2026-12'))
      }
      expect(returnNowFootnote('2026-12')).toContain('fixed in December 2026')
      expect(daggerIds(fixture('2027-01', '2027-02-11', { unfiled: true }), '2026-12')).toEqual([])
    })
  })

  it('the loan figures get their own Daily Report section and two headline cells', () => {
    const loanRows: StatRow[] = eachDayPHT('2026-10-01', '2026-10-31').flatMap((day) => [
      { day, metric_key: 'loans_started', dim: 'total', value: 1, source: 'app' as const },
      { day, metric_key: 'loans_returned', dim: 'total', value: 2, source: 'app' as const },
    ])
    const model = fixture('2026-10', '2026-11-11', { extraRows: loanRows })
    const rows = dailyReportBlocks(model.summary, model.month.month)[0].sections.filter((s) => s.id === 'loans').flatMap((s) => s.rows)
    expect(rows.map((r) => r.label)).toEqual(['Loans started', 'Loans returned'])
    expect(rows.every((r) => !r.dagger)).toBe(true)
    const cells = model.headlines.items.map(headlineCell)
    expect(cells.slice(-2).map((c) => [c.label, c.value, c.asOf, c.note])).toEqual([['Loans started', '31', null, null], ['Loans returned', '62', null, null]])
  })

  it('det: rows beside the loan totals leave the loans section and the two headline cells unchanged (#1906)', () => {
    const days = eachDayPHT('2026-10-01', '2026-10-31')
    const totals: StatRow[] = days.flatMap((day) => [
      { day, metric_key: 'loans_started', dim: 'total', value: 1, source: 'app' as const },
      { day, metric_key: 'loans_returned', dim: 'total', value: 2, source: 'app' as const },
    ])
    const split: StatRow[] = days.flatMap((day) => [
      { day, metric_key: 'loans_started', dim: 'det:44444444-4444-4444-8444-444444444444', value: 1, source: 'app' as const },
      { day, metric_key: 'loans_returned', dim: 'det:none', value: 2, source: 'app' as const },
    ])
    const view = (extraRows: StatRow[]) => {
      const model = fixture('2026-10', '2026-11-11', { extraRows })
      return {
        sections: dailyReportBlocks(model.summary, model.month.month)[0].sections.filter((s) => s.id === 'loans'),
        cells: model.headlines.items.map(headlineCell).slice(-2),
      }
    }
    expect(view([...totals, ...split])).toEqual(view(totals))
    expect(view([...totals, ...split]).cells.map((c) => c.value)).toEqual(['31', '62'])
  })

  it('headline cells carry label, value, prev, trend and the as-of day of a stock line', () => {
    const model = fixture('2026-10', '2026-11-11')
    const cells = model.headlines.items.map(headlineCell)
    expect(cells).toHaveLength(10)
    const wf = cells.find((c) => c.label === model.headlines.items[0].label)!
    expect(wf.prev.startsWith('prev: ')).toBe(true)
    expect(wf.asOf).toMatch(/^as of \d{1,2} [A-Z][a-z]{2}$/)
  })

  it('names the KPI columns and the page footer', () => {
    const model = fixture('2026-10', '2026-11-11')
    expect(kpiColumnLabels(model)).toEqual({ month: 'October 2026', prev: 'September 2026', ytd: '2026 to date' })
    expect(reportFooter(model, 2, 5)).toBe('Eaglewatch · Deployment statistics 2026-10 · page 2 of 5')
  })

  it('a one-department report names the department in the title and the footer', () => {
    const whole = fixture('2026-10', '2026-11-11')
    const hr = { ...whole, department: 'HR' }
    expect(reportSubject(whole)).toBe('October 2026')
    expect(reportSubject(hr)).toBe('October 2026 · HR KPIs')
    expect(reportFooter(hr, 2, 5)).toBe('Eaglewatch · Deployment statistics 2026-10 · HR KPIs · page 2 of 5')
    expect(NO_DEPARTMENT_KPI_ROWS).toBe('No KPI rows for this department.')
  })

  it('a month-to-date report labels the year column by what it covers: the months before the report month', () => {
    expect(kpiColumnLabels(fixture('2026-11', '2026-11-11')).ytd).toBe('2026 through October')
    expect(kpiColumnLabels(fixture('2026-01', '2026-01-11')).ytd).toBe('2026 (no month ended yet)')
  })

  it('discloses a truncated previous-month comparison and the matched-days suffix', () => {
    const mtd = fixture('2026-11', '2026-11-11')
    expect(comparisonNotes(mtd.headlines)).toEqual([
      'Movement, loan and exit totals (and their trends) compare the first 10 of the previous period’s 31 days, so both sides cover the same days; level figures (active workforce, IDOF, temporary out, lacking relievers) show the previous month’s last value.',
    ])
    const gap = fixture('2026-10', '2026-11-11', { awaitingFrom: '2026-10-29' })
    expect(comparisonNotes(gap.headlines)).toEqual([
      'Movement in, movement out, net movement and exit trends compare matched days of the previous month (28 matched covered days of 31); loan trends use every day, as loans need no import.',
    ])
    expect(comparisonNotes(fixture('2026-08', '2026-11-11').headlines)).toEqual([]) // 31 days against 31
  })
})
