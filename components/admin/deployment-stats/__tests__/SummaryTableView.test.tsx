// Daily Report with weekly-import estimates (design 2026-10-30, T4): an exact table renders as it
// always did; an ≈ cell explains itself in a popover that opens on tap, hover and the keyboard; days
// the import has not covered yet are marked in the header and muted, never hidden; the CSV carries
// the estimated part only where there is one, and still neutralises formula injection.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const routerReplace = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: routerReplace }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/deployment/statistics/summary',
}))

const download = vi.hoisted(() => vi.fn())
vi.mock('@/lib/share-or-download', () => ({ download }))

import { SummaryTableView, type ManualFreshnessMap, type SummaryViewOpts } from '../SummaryTableView'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { buildSummaryTable } from '@/lib/deployment-stats/summary-table'
import { SUMMARY_SECTIONS } from '@/lib/deployment-stats/summary-rows'
import { coverageFor } from '@/lib/deployment-stats/coverage'
import { resolveStatsRange } from '@/lib/deployment-stats/range'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'

const TODAY = '2026-10-31'
const VIEW: SummaryViewOpts = { newestFirst: false, weekdaysOnly: false, hideEmptyRows: true, showSources: false, category: null }

function r(day: string, metric_key: string, dim: string, value: number, estimated?: number): StatRow {
  const row: StatRow = { day, metric_key, dim, value, source: 'app' }
  if (estimated !== undefined) row.estimated = estimated
  return row
}
const covered = (day: string, run_day = '2026-10-28', window_start = '2026-10-15'): ImportStateRow =>
  ({ day, awaiting: false, run_day, window_start, batch_events: 72, batch_returns: 0 })
const awaiting = (day: string): ImportStateRow =>
  ({ day, awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null })

function setup(opts: {
  rows: StatRow[]
  importState?: ImportStateRow[]
  from?: string
  to?: string
  g?: string
  sections?: typeof SUMMARY_SECTIONS
  view?: Partial<SummaryViewOpts>
  staleManual?: { metricKey: string; label: string }[]
  manualFreshness?: ManualFreshnessMap
}) {
  const range = resolveStatsRange({ range: 'custom', from: opts.from ?? '2026-10-27', to: opts.to ?? '2026-10-30', g: opts.g }, TODAY)
  const importState = opts.importState ?? []
  const table = buildSummaryTable(
    opts.rows,
    { from: range.from, to: range.to, granularity: range.granularity, hideEmptyRows: true, importState },
    opts.sections,
  )
  render(
    <SummaryTableView
      table={table}
      range={range}
      importState={importState}
      view={{ ...VIEW, ...opts.view }}
      today={TODAY}
      staleManual={opts.staleManual ?? []}
      manualFreshness={opts.manualFreshness ?? {}}
    />,
  )
  return { table, range }
}

/** The <td> cells of the row whose label contains `label`, in column order (Total first). */
function rowCells(label: string): HTMLElement[] {
  const th = screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith(label))
  if (!th) throw new Error(`no row "${label}"`)
  return within(th.closest('tr') as HTMLElement).getAllByRole('cell')
}

beforeEach(() => {
  download.mockClear()
  routerReplace.mockClear()
  __resetUrlParamsOptimistic()
})

describe('exact data renders exactly as before', () => {
  const rows = [r('2026-10-27', 'movement_out', 'total', 3), r('2026-10-28', 'movement_out', 'total', 0), r('2026-10-29', 'movement_out', 'total', 2.25)]

  it('plain numbers, 2 dp for decimals, no ≈, no awaiting marker, no popover button', () => {
    setup({ rows })
    const cells = rowCells('Movement out')
    expect(cells.map((c) => c.textContent)).toEqual(['5.25', '3', '0', '2.25', '—'])
    expect(screen.queryByText(/≈/)).toBeNull()
    expect(screen.queryByText(/awaiting import/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /estimated/i })).toBeNull()
  })

  it('keeps the source title on exact cells and the h-12 header', () => {
    setup({ rows })
    expect(rowCells('Movement out')[1]).toHaveAttribute('title', 'Computed by the app')
    expect(document.querySelector('thead th')!.className).toContain('h-12')
  })
})

describe('estimated cells', () => {
  const rows = [r('2026-10-27', 'movement_out', 'total', 3), r('2026-10-28', 'movement_out', 'total', 6.8, 4.8), r('2026-10-29', 'movement_out', 'total', 1)]
  const importState = [covered('2026-10-27'), covered('2026-10-28'), awaiting('2026-10-29'), awaiting('2026-10-30')]

  it('show ≈ with one decimal and a dotted underline; exact neighbours stay plain', () => {
    setup({ rows, importState })
    const cells = rowCells('Movement out')
    // Total / avg first, then Oct 27, 28, 29, 30
    expect(cells[1].textContent).toBe('3')
    const est = within(cells[2]).getByRole('button')
    expect(est.textContent).toBe('≈6.8')
    expect(est.className).toContain('decoration-dotted')
    expect(est.className).toContain('underline')
    expect(cells[3].textContent).toBe('1')
  })

  it('the Total cell is ≈ too (sum of 3 + 6.8 + 1 = 10.8)', () => {
    setup({ rows, importState })
    expect(within(rowCells('Movement out')[0]).getByRole('button').textContent).toBe('≈10.8')
  })

  it('a tap opens the popover with the filed / spread split and the import it came from', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    const est = within(rowCells('Movement out')[2]).getByRole('button')
    expect(screen.queryByText(/spread from the 28 Oct import/)).toBeNull()
    await user.click(est)
    expect(await screen.findByText('≈6.8 = 2 filed + ≈4.8 spread from the 28 Oct import (72 status changes over 15–28 Oct)')).toBeInTheDocument()
    expect(est).toHaveAttribute('aria-expanded', 'true')
  })

  it('links to the movement queue filtered to the import day', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    await user.click(within(rowCells('Movement out')[2]).getByRole('button'))
    const link = await screen.findByRole('link', { name: "View that import's changes →" })
    expect(link).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement?from=2026-10-28&to=2026-10-28')
  })

  it('is reachable by keyboard: Tab to it, Enter opens, Escape closes', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    const est = within(rowCells('Movement out')[2]).getByRole('button')
    est.focus()
    expect(est).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText(/spread from the 28 Oct import/)).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByText(/spread from the 28 Oct import/)).toBeNull()
  })

  it('also opens on mouse hover, and a click while hover-open pins it instead of closing it', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    const est = within(rowCells('Movement out')[2]).getByRole('button')
    await user.hover(est)
    expect(await screen.findByText(/spread from the 28 Oct import/)).toBeInTheDocument()
    await user.click(est)
    expect(screen.getByText(/spread from the 28 Oct import/)).toBeInTheDocument()
    // pinned: moving the pointer away does not close it
    await user.unhover(est)
    await new Promise((res) => setTimeout(res, 250))
    expect(screen.getByText(/spread from the 28 Oct import/)).toBeInTheDocument()
  })

  it('hover alone closes again after the pointer leaves', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    const est = within(rowCells('Movement out')[2]).getByRole('button')
    await user.hover(est)
    expect(await screen.findByText(/spread from the 28 Oct import/)).toBeInTheDocument()
    await user.unhover(est)
    await vi.waitFor(() => expect(screen.queryByText(/spread from the 28 Oct import/)).toBeNull())
  })

  it('a touch pointer entering does not open it by itself (the tap click does)', () => {
    setup({ rows, importState })
    const est = within(rowCells('Movement out')[2]).getByRole('button')
    fireEvent.pointerEnter(est, { pointerType: 'touch' })
    expect(screen.queryByText(/spread from the 28 Oct import/)).toBeNull()
  })

  it('the Total popover names the imports behind every visible day', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    await user.click(within(rowCells('Movement out')[0]).getByRole('button'))
    expect(await screen.findByText(/^≈10\.8 in total = 6 filed \+ ≈4\.8 spread from the 28 Oct import/)).toBeInTheDocument()
  })

  it('a week column names every import behind it', async () => {
    const user = userEvent.setup()
    const state = [
      covered('2026-10-26', '2026-10-28', '2026-10-22'), covered('2026-10-27', '2026-10-28', '2026-10-22'),
      covered('2026-10-28', '2026-10-28', '2026-10-22'),
    ]
    setup({
      rows: [r('2026-10-26', 'movement_out', 'total', 1, 0.5), r('2026-10-27', 'movement_out', 'total', 2, 1.5), r('2026-10-28', 'movement_out', 'total', 3, 2)],
      importState: state, from: '2026-10-26', to: '2026-11-01', g: 'week',
    })
    const est = within(rowCells('Movement out')[1]).getByRole('button')
    expect(est.textContent).toBe('≈6')
    await user.click(est)
    expect(await screen.findByText(/^≈6 = 2 filed \+ ≈4 spread from the 28 Oct import/)).toBeInTheDocument()
  })
})

describe('import windows in the Total cell (merge by window end, not run day)', () => {
  const win = (day: string, run_day: string, window_end: string, first_run_day: string): ImportStateRow =>
    ({ ...covered(day, run_day, '2026-10-15'), window_end, first_run_day })
  const rows = [r('2026-10-27', 'movement_out', 'total', 3, 1), r('2026-10-28', 'movement_out', 'total', 2, 1)]

  it('two runs on one run day with different ends are both retained', async () => {
    const user = userEvent.setup()
    setup({ rows, importState: [win('2026-10-27', '2026-11-04', '2026-10-27', '2026-11-04'), win('2026-10-28', '2026-11-04', '2026-10-28', '2026-11-04')] })
    await user.click(within(rowCells('Movement out')[0]).getByRole('button'))
    expect(await screen.findByText(/spread from the imports of 4 Nov \(covering through 27 and 28 Oct;/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: "View the 4 Nov import's changes (covers through 27 Oct) →" })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: "View the 4 Nov import's changes (covers through 28 Oct) →" })).toBeInTheDocument()
  })

  it('several run days under one end are one entry whose link spans first … last', async () => {
    const user = userEvent.setup()
    setup({ rows, importState: [win('2026-10-27', '2026-10-30', '2026-10-28', '2026-10-29'), win('2026-10-28', '2026-10-30', '2026-10-28', '2026-10-29')] })
    await user.click(within(rowCells('Movement out')[0]).getByRole('button'))
    expect(await screen.findByText(/spread from the import \(imported 29–30 Oct, covers through 28 Oct;/)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: "View that import's changes →" })
    expect(link).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement?from=2026-10-29&to=2026-10-30')
  })

  it('rows without the window fields read as today: one import per run day', async () => {
    const user = userEvent.setup()
    setup({ rows, importState: [covered('2026-10-27', '2026-10-28'), covered('2026-10-28', '2026-10-28')] })
    await user.click(within(rowCells('Movement out')[0]).getByRole('button'))
    expect(await screen.findByText(/spread from the 28 Oct import \(72 status changes over 15–28 Oct\)/)).toBeInTheDocument()
  })
})

describe('awaiting import', () => {
  const rows = [r('2026-10-27', 'movement_out', 'total', 3), r('2026-10-29', 'movement_out', 'total', 0), r('2026-10-30', 'movement_out', 'total', 1)]
  const importState = [covered('2026-10-27'), awaiting('2026-10-29'), awaiting('2026-10-30')]

  it('marks the awaiting day headers, keeps every day, and mutes only their cells', () => {
    setup({ rows, importState })
    const headers = Array.from(document.querySelectorAll<HTMLElement>('thead th'))
    // Metric, Total, Oct 27, 28, 29, 30
    expect(headers).toHaveLength(6)
    expect(within(headers[2]).queryByText('awaiting import')).toBeNull()
    expect(within(headers[4]).getByText('awaiting import')).toBeInTheDocument()
    expect(within(headers[5]).getByText('awaiting import')).toBeInTheDocument()
    expect(headers[4].className).toContain('h-16')
    const cells = rowCells('Movement out')
    expect(cells[1]).not.toHaveAttribute('data-awaiting')
    expect(cells[3]).toHaveAttribute('data-awaiting', 'true') // Oct 29
    expect(cells[3].className).toContain('text-muted-foreground')
    expect(cells[3].className).toContain('bg-warning-surface/70')
    expect(cells[4]).toHaveAttribute('data-awaiting', 'true') // Oct 30
    expect(cells[3].textContent).toBe('0')
  })

  it('section headers pin below the taller header while a marker shows', () => {
    setup({ rows, importState })
    const sectionHead = screen.getAllByRole('rowheader', { hidden: true }).length // rows exist
    expect(sectionHead).toBeGreaterThan(0)
    const group = document.querySelector('th[scope="colgroup"]') as HTMLElement
    expect(group.className).toContain('top-16')
    expect(group.className).not.toContain('top-12')
  })

  it('a partial week says how many of its days are awaiting', () => {
    setup({
      rows: [r('2026-10-26', 'movement_out', 'total', 1), r('2026-10-29', 'movement_out', 'total', 0)],
      importState: [covered('2026-10-26'), awaiting('2026-10-29'), awaiting('2026-10-30')],
      from: '2026-10-26', to: '2026-11-01', g: 'week',
    })
    expect(screen.getByText('2 of 7 days awaiting')).toBeInTheDocument()
    expect(rowCells('Movement out')[1]).toHaveAttribute('data-awaiting', 'true')
  })

  it('explains the marker in the legend', () => {
    setup({ rows, importState })
    expect(screen.getByText(/waiting for the next roster import — may still change/)).toBeInTheDocument()
  })
})

describe('unfiled status changes overlap the spread returns', () => {
  it('says so on the row and its Back-on-duty child instead of implying they add up', () => {
    setup({
      rows: [r('2026-10-27', 'status_change_unfiled', 'total', 4), r('2026-10-27', 'status_change_unfiled', 'on_duty', 4)],
      importState: [covered('2026-10-27')],
    })
    const unfiled = screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith('Status changes without a movement'))!
    expect(unfiled.textContent).toMatch(/overlap Movement in/i)
    expect(unfiled.textContent).toMatch(/do not add the two/i)
    const duty = screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith('Back on duty (unfiled)'))!
    expect(duty.textContent).toMatch(/not additive/i)
  })
})

describe('CSV export', () => {
  async function exportCsv(): Promise<string> {
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /export csv/i }))
    expect(download).toHaveBeenCalledTimes(1)
    const [blob] = download.mock.calls[0] as [Blob, string]
    return await blob.text()
  }

  it('adds the "estimated part" columns only when something is estimated', async () => {
    setup({
      rows: [r('2026-10-27', 'movement_out', 'total', 3), r('2026-10-28', 'movement_out', 'total', 6.8, 4.8)],
      importState: [covered('2026-10-27'), covered('2026-10-28'), awaiting('2026-10-29')],
      to: '2026-10-29',
    })
    const lines = (await exportCsv()).split('\n')
    expect(lines[0]).toBe('Section,Metric,Source,Total / Avg,Total / Avg (estimated part),2026-10-27,2026-10-28,2026-10-28 (estimated part),2026-10-29 (awaiting import)')
    const out = lines.find((l) => l.includes(',Movement out,'))!
    expect(out).toBe('Depo Part 3 — Movement,Movement out,App-computed,9.8,4.8,3,6.8,4.8,')
  })

  it('exports an exact range with no extra columns', async () => {
    setup({ rows: [r('2026-10-27', 'movement_out', 'total', 3)], to: '2026-10-28' })
    const header = (await exportCsv()).split('\n')[0]
    expect(header).toBe('Section,Metric,Source,Total / Avg,2026-10-27,2026-10-28')
    expect(header).not.toContain('estimated part')
  })

  it('still neutralises formula injection in a typed barracks room name', async () => {
    setup({
      rows: [r('2026-10-27', 'barracks_occupancy', '=HYPERLINK("http://x")', 4), r('2026-10-27', 'barracks_occupancy', 'Room B', 2)],
      to: '2026-10-28',
    })
    const csv = await exportCsv()
    // The guard prefixes a text marker; the indented child row must not start with a bare "=" after the spaces either.
    expect(csv).toContain('"\'  =HYPERLINK(""http://x"")"')
    expect(csv).not.toMatch(/^ *=HYPERLINK/m)
  })
})

// A5: the import moves to twice a week — nothing on this page may say "weekly". U11: nothing under 12px.
describe('cadence-neutral wording (A5)', () => {
  const rows = [
    r('2026-10-27', 'movement_out', 'total', 3),
    r('2026-10-28', 'movement_out', 'total', 6.8, 4.8),
    r('2026-10-29', 'status_change_unfiled', 'total', 4),
    r('2026-10-29', 'status_change_unfiled', 'on_duty', 4),
  ]
  const importState = [covered('2026-10-27'), covered('2026-10-28'), awaiting('2026-10-29'), awaiting('2026-10-30')]

  it('the legend and the Data sources notes say "roster import"', () => {
    setup({ rows, importState, view: { showSources: true } })
    expect(screen.getByText(/an estimate, because the roster import gave no dates for some changes — tap or hover for how/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/weekly/i)
    const unfiled = screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith('Status changes without a movement'))!
    expect(unfiled.textContent).toMatch(/a return to duty the roster import filed as a movement/i)
  })
})

describe('text size floor (U11)', () => {
  it('no table, header, section, hint or source-note text is under 12px', () => {
    setup({
      rows: [r('2026-10-27', 'movement_out', 'total', 3), r('2026-10-29', 'status_change_unfiled', 'total', 4)],
      importState: [covered('2026-10-27'), awaiting('2026-10-29'), awaiting('2026-10-30')],
      view: { showSources: true },
    })
    const tooSmall = Array.from(document.querySelectorAll<HTMLElement>('[class]'))
      .filter((el) => Array.from(el.classList).some((c) => /^text-\[(9|10|11)px\]$/.test(c)))
    expect(tooSmall.map((el) => `${el.tagName} "${el.textContent}"`)).toEqual([])
  })
})

// A2: barracks (manual-metric) staleness is readable — by name, with one wording from freshnessText, on a tap.
describe('manual metric freshness (A2)', () => {
  const manualRow = (day: string, dim: string, value: number): StatRow => ({ day, metric_key: 'barracks_occupancy', dim, value, source: 'manual' })
  const barracks = [manualRow('2026-10-27', 'Room A', 4), manualRow('2026-10-28', 'Room A', 5)]
  const MANUAL_BASE = '/dashboard/admin/deployment/statistics/manual'
  const fresh = (over: Partial<ManualFreshnessMap[string]> = {}): ManualFreshnessMap[string] => ({
    latestManualDay: '2026-10-20', everFilled: true, latestDay: '2026-10-20', latestSource: 'manual', ...over,
  })
  const BARRACKS = { metricKey: 'barracks_occupancy', label: 'Barracks occupancy' }
  const HR = { metricKey: 'hr_applied', label: 'HR applied' }

  describe('the stale-manual banner', () => {
    const manualFreshness: ManualFreshnessMap = {
      barracks_occupancy: fresh(),
      hr_applied: fresh({ latestManualDay: null, latestDay: '2026-04-30', latestSource: 'sheet' }),
    }

    it('keeps its sentence, links to Manual Entry, and has no hover-only title', () => {
      setup({ rows: barracks, staleManual: [BARRACKS, HR], manualFreshness })
      expect(screen.getByText('2 manual metrics with no entry in the last 7 days')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Fill in Manual Entry' })).toHaveAttribute('href', MANUAL_BASE)
      expect(document.querySelector('[title*="Barracks occupancy"]')).toBeNull()
    })

    it('a tap lists every stale metric by name with its freshness wording', async () => {
      const user = userEvent.setup()
      setup({ rows: barracks, staleManual: [BARRACKS, HR], manualFreshness })
      await user.click(screen.getByRole('button', { name: /2 manual metrics with no entry in the last 7 days/ }))
      const panel = await screen.findByRole('dialog')
      const items = within(panel).getAllByRole('listitem').map((li) => Array.from(li.children).map((c) => c.textContent))
      expect(items).toEqual([
        ['Barracks occupancy', 'Last entry 20 Oct (11 days ago)'],
        ['HR applied', 'No Manual Entry yet — last sheet value 30 Apr'],
      ])
    })

    it('says "1 manual metric" for one, and still names a metric the freshness map lacks', async () => {
      const user = userEvent.setup()
      setup({ rows: barracks, staleManual: [BARRACKS], manualFreshness: {} })
      await user.click(screen.getByRole('button', { name: /1 manual metric with no entry/ }))
      const items = await within(await screen.findByRole('dialog')).findAllByRole('listitem')
      expect(items.map((li) => Array.from(li.children).map((c) => c.textContent))).toEqual([['Barracks occupancy']])
    })

    it('is absent when nothing is stale', () => {
      setup({ rows: barracks, manualFreshness: { barracks_occupancy: fresh() } })
      expect(screen.queryByText(/manual metrics? with no entry/)).toBeNull()
    })
  })

  describe("a manual row's pill explanation", () => {
    const pillOf = (label: string) =>
      within(screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith(label)) as HTMLElement).getByRole('button', { name: /Manual entry/ })

    it.each([
      ['a Manual Entry exists', fresh(), 'Last entry 20 Oct (11 days ago)'],
      ['only the sheet carried it', fresh({ latestManualDay: null, latestDay: '2026-04-30', latestSource: 'sheet' }), 'No Manual Entry yet — last sheet value 30 Apr'],
      ['nothing ever did', fresh({ latestManualDay: null, everFilled: false, latestDay: null, latestSource: null }), 'Never filled'],
    ])('%s: the pill popover ends with the shared freshness wording', async (_why, f, expected) => {
      const user = userEvent.setup()
      setup({ rows: barracks, manualFreshness: { barracks_occupancy: f } })
      await user.click(pillOf('Room A'))
      const panel = await screen.findByRole('dialog')
      expect(within(panel).getByText(/^Hand-entered on the Manual Entry tab/)).toBeInTheDocument()
      expect(within(panel).getByText(expected)).toBeInTheDocument()
      expect(panel.textContent).not.toMatch(/Last entry:/)
    })

    it('an app row has no freshness line', async () => {
      const user = userEvent.setup()
      setup({ rows: [r('2026-10-27', 'movement_out', 'total', 3)], manualFreshness: { barracks_occupancy: fresh() } })
      await user.click(within(screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith('Movement out')) as HTMLElement).getByRole('button', { name: /App-computed/ }))
      const panel = await screen.findByRole('dialog')
      expect(panel.textContent).toMatch(/nightly statistics rollup/)
      expect(panel.textContent).not.toMatch(/Last entry|Never filled|No Manual Entry/)
    })
  })

  describe('the barracks section header', () => {
    const head = () => document.querySelector('th[scope="colgroup"]') as HTMLElement

    it('shows the freshness line and an "Enter in Manual Entry →" link when stale', () => {
      setup({ rows: barracks, staleManual: [BARRACKS], manualFreshness: { barracks_occupancy: fresh() } })
      expect(head().textContent).toContain('Makati barracks occupancy')
      expect(head().textContent).toContain('Last entry 20 Oct (11 days ago)')
      expect(within(head()).getByRole('link', { name: 'Enter in Manual Entry →' })).toHaveAttribute('href', `${MANUAL_BASE}?metric=barracks_occupancy`)
    })

    it('shows the line but no link while the metric is fresh', () => {
      setup({ rows: barracks, manualFreshness: { barracks_occupancy: fresh({ latestManualDay: '2026-10-28', latestDay: '2026-10-28' }) } })
      expect(head().textContent).toContain('Last entry 28 Oct (3 days ago)')
      expect(within(head()).queryByRole('link')).toBeNull()
    })

    it('shows neither when the page has no freshness for it, and other sections never get one', () => {
      setup({ rows: [...barracks, r('2026-10-27', 'movement_out', 'total', 3)], manualFreshness: {} })
      const heads = Array.from(document.querySelectorAll<HTMLElement>('th[scope="colgroup"]'))
      expect(heads).toHaveLength(2)
      for (const h of heads) {
        expect(h.textContent).not.toMatch(/Last entry|Never filled|Manual Entry →/)
      }
    })
  })
})

// U18: nothing on the page is explained only by a hover-only `title` any more.
describe('tap-able explanations (U18)', () => {
  const rows = [r('2026-10-27', 'movement_out', 'total', 3), r('2026-10-29', 'movement_out', 'total', 0), r('2026-10-27', 'guard_balance', 'active_workforce', 1800)]
  const importState = [covered('2026-10-27'), awaiting('2026-10-29'), awaiting('2026-10-30')]
  const headers = () => Array.from(document.querySelectorAll<HTMLElement>('thead th'))
  const manualBarracks = (day: string, value: number): StatRow => ({ day, metric_key: 'barracks_occupancy', dim: 'Room A', value, source: 'manual' })

  /** The click a finger tap fires (and the pointer type a mouse click carries). */
  const click = (el: Element, pointerType: 'touch' | 'mouse') =>
    fireEvent(el, new PointerEvent('click', { bubbles: true, cancelable: true, pointerType }))
  const tap = (el: Element) => click(el, 'touch')

  it('the awaiting mark on a day header opens its explanation instead of showing a title', async () => {
    const user = userEvent.setup()
    setup({ rows, importState })
    const mark = within(headers()[4]).getByRole('button', { name: /awaiting import/ })
    expect(mark.textContent).toBe('awaiting import')
    expect(mark).not.toHaveAttribute('title')
    expect(headers()[4].querySelector('[title*="roster import"]')).toBeNull()
    await user.click(mark)
    expect(await screen.findByText(/^The roster import has not covered this day yet, so its numbers may still change after the next import\.$/)).toBeInTheDocument()
  })

  it('a partial-week mark still says how many days are awaiting, and explains on a tap', async () => {
    const user = userEvent.setup()
    setup({
      rows: [r('2026-10-26', 'movement_out', 'total', 1)],
      importState: [covered('2026-10-26'), awaiting('2026-10-29'), awaiting('2026-10-30')],
      from: '2026-10-26', to: '2026-11-01', g: 'week',
    })
    await user.click(screen.getByRole('button', { name: /2 of 7 days awaiting/ }))
    expect(await screen.findByText(/^The roster import has not covered this day yet/)).toBeInTheDocument()
  })

  describe('a tap on a number', () => {
    it('says where it came from, named for its row and day', async () => {
      setup({ rows, importState })
      const cell = rowCells('Movement out')[1]
      // The native tooltip stays as the mouse-hover extra: the same text is now reachable by tap.
      expect(cell).toHaveAttribute('title', 'Computed by the app')
      tap(cell)
      const panel = await screen.findByRole('dialog')
      expect(panel).toHaveAccessibleName('Movement out, Oct 27')
      expect(within(panel).getByText('Computed by the app')).toBeInTheDocument()
    })

    it('says "No data recorded for this day" for an empty cell', async () => {
      setup({ rows, importState })
      tap(rowCells('Movement out')[2])
      expect(within(await screen.findByRole('dialog')).getByText('No data recorded for this day')).toBeInTheDocument()
    })

    it('adds the awaiting-import line on a muted cell', async () => {
      setup({ rows, importState })
      tap(rowCells('Movement out')[3])
      const panel = await screen.findByRole('dialog')
      expect(within(panel).getByText('Computed by the app')).toBeInTheDocument()
      expect(within(panel).getByText(/^The roster import has not covered this day yet/)).toBeInTheDocument()
    })

    it('explains the Total column in its own words: a sum, or an average for a stock', async () => {
      setup({ rows, importState })
      tap(rowCells('Movement out')[0])
      expect(within(await screen.findByRole('dialog')).getByText('Sum of the days shown')).toBeInTheDocument()
    })

    it('uses the average wording for a stock row', async () => {
      setup({ rows, importState })
      tap(rowCells('Active workforce')[0])
      expect(within(await screen.findByRole('dialog')).getByText('Average of the days shown')).toBeInTheDocument()
    })

    it('a mouse click does nothing (the hover title serves the mouse; copying numbers stays undisturbed)', () => {
      setup({ rows, importState })
      click(rowCells('Movement out')[1], 'mouse')
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('an outside tap and Escape both close it', async () => {
      const user = userEvent.setup()
      setup({ rows, importState })
      tap(rowCells('Movement out')[1])
      await screen.findByRole('dialog')
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).toBeNull()
      tap(rowCells('Movement out')[1])
      await screen.findByRole('dialog')
      await user.click(document.body)
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('leaves the ≈ button to its own popover (the tap bubbles to the cell, which ignores it)', async () => {
      setup({ rows: [r('2026-10-27', 'movement_out', 'total', 6.8, 4.8)], importState: [covered('2026-10-27')], to: '2026-10-28' })
      tap(within(rowCells('Movement out')[1]).getByRole('button'))
      expect(await screen.findByRole('dialog')).toHaveAccessibleName('How this estimate is made up')
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
    })

    it('leaves the encode link to navigate (no cell panel)', () => {
      setup({ rows: [manualBarracks('2026-10-27', 4)], from: '2026-10-27', to: '2026-10-30' })
      const plus = screen.getByRole('link', { name: /Encode Room A for 2026-10-30/ })
      tap(plus)
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})

// U1: below md the table must fit a phone. The layout is CSS-driven (Tailwind md: classes) so the server-rendered
// first paint is already right; jsdom applies no CSS, so these pin the classes that do the work.
describe('phone layout (U1)', () => {
  const days12 = Array.from({ length: 12 }, (_, i) => `2026-10-${String(19 + i).padStart(2, '0')}`)
  const rows12 = days12.map((d, i) => r(d, 'movement_out', 'total', i + 1)) // 1..12 => Total 78
  const phoneOnlyHidden = (el: Element) => el.classList.contains('hidden') && el.classList.contains('md:table-cell')
  const dayHeaders = () => Array.from(document.querySelectorAll<HTMLElement>('thead th')).slice(2)
  const toggle = () => screen.queryByRole('button', { name: /^Show (all \d+ \w+|last 7 \w+)$/ })
  /** The text a phone shows: everything except subtrees hidden below md. */
  const rowHead = (label: string) => screen.getAllByRole('rowheader').find((h) => h.textContent?.startsWith(label)) as HTMLElement
  const range12 = { from: days12[0], to: days12[11], rows: rows12 }

  it('shows the last 7 day columns by default (oldest-first: the first 5 are phone-hidden)', () => {
    setup({ ...range12, view: { newestFirst: false } })
    expect(dayHeaders().map(phoneOnlyHidden)).toEqual([...Array(5).fill(true), ...Array(7).fill(false)])
    const cells = rowCells('Movement out').slice(1)
    expect(cells.map(phoneOnlyHidden)).toEqual([...Array(5).fill(true), ...Array(7).fill(false)])
  })

  it('newest-first keeps the SAME 7 most recent days: the last 5 columns on screen are phone-hidden', () => {
    setup({ ...range12, view: { newestFirst: true } })
    expect(dayHeaders().map(phoneOnlyHidden)).toEqual([...Array(7).fill(false), ...Array(5).fill(true)])
    expect(rowCells('Movement out').slice(1).map((c) => phoneOnlyHidden(c))).toEqual([...Array(7).fill(false), ...Array(5).fill(true)])
  })

  it('"Show all 12 days" reveals every column and flips to "Show last 7 days"; the toggle is phone-only', async () => {
    const user = userEvent.setup()
    setup({ ...range12 })
    expect(toggle()!.className).toContain('md:hidden')
    await user.click(screen.getByRole('button', { name: 'Show all 12 days' }))
    expect(dayHeaders().some(phoneOnlyHidden)).toBe(false)
    expect(rowCells('Movement out').slice(1).some(phoneOnlyHidden)).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Show last 7 days' }))
    expect(dayHeaders().filter(phoneOnlyHidden)).toHaveLength(5)
  })

  it('names the unit of the granularity: weeks, months', () => {
    setup({ from: '2026-08-03', to: '2026-10-25', g: 'week', rows: [r('2026-08-03', 'movement_out', 'total', 1)] })
    expect(screen.getByRole('button', { name: 'Show all 12 weeks' })).toBeInTheDocument()
  })

  it('a range of 7 days or fewer has no toggle and hides nothing', () => {
    setup({ from: days12[0], to: days12[6], rows: rows12.slice(0, 7) })
    expect(toggle()).toBeNull()
    expect(dayHeaders().some(phoneOnlyHidden)).toBe(false)
  })

  it('the Total still covers the WHOLE range, with the columns trimmed or shown', async () => {
    const user = userEvent.setup()
    setup({ ...range12 })
    expect(rowCells('Movement out')[0].textContent).toBe('78')
    await user.click(screen.getByRole('button', { name: 'Show all 12 days' }))
    expect(rowCells('Movement out')[0].textContent).toBe('78')
  })

  it('the CSV still exports every day, whichever columns the phone shows', async () => {
    const user = userEvent.setup()
    setup({ ...range12 })
    await user.click(screen.getByRole('button', { name: /export csv/i }))
    const [blob] = download.mock.calls[0] as [Blob, string]
    const header = (await blob.text()).split('\n')[0]
    expect(header).toBe(['Section', 'Metric', 'Source', 'Total / Avg', ...days12].join(','))
  })

  it('caps the sticky metric column near 45% of the viewport and truncates the label', () => {
    setup({ rows: [r('2026-10-27', 'resigned', 'total', 1)] })
    const head = rowHead('Total exits')
    expect(head.querySelector('[class*="max-w-[calc(45vw-2rem)]"]')!.className).toContain('md:max-w-none')
    expect(head.querySelector('.truncate')!.textContent).toBe('Total exits')
  })

  it('the full name and hint are one tap away on the truncated label', async () => {
    const user = userEvent.setup()
    setup({ rows: [r('2026-10-27', 'resigned', 'total', 1)] })
    await user.click(within(rowHead('Total exits')).getByRole('button', { name: /Total exits — full name and details/ }))
    const panel = await screen.findByRole('dialog')
    expect(within(panel).getByText('Total exits')).toBeInTheDocument()
    expect(within(panel).getByText('Resigned + dismissed + AWOL permanent')).toBeInTheDocument()
  })

  it('a row shows its caveat ONCE, as one CoverageChip, at every width; the status pill repeats nothing', async () => {
    const user = userEvent.setup()
    setup({ rows: [r('2026-10-27', 'movement_out', 'total', 3)] })
    const head = rowHead('Movement out')
    const chips = within(head).getAllByRole('button', { name: / data caveats?$/ })
    expect(chips).toHaveLength(1)
    expect(within(head).queryAllByRole('button', { name: /^Data caveat:/ })).toHaveLength(0)
    // No ancestor hides it at any breakpoint (the old wrapper was "hidden md:contents"): phone and desktop both show it.
    for (let el: HTMLElement | null = chips[0]; el && el !== head; el = el.parentElement) {
      expect(Array.from(el.classList).filter((c) => /(^|:)hidden$/.test(c))).toEqual([])
    }
    // Its panel carries the caveat; the status pill's panel no longer repeats it below md.
    await user.click(chips[0])
    expect((await screen.findByRole('dialog')).textContent).toContain(coverageFor('movement_out')!.source)
    await user.keyboard('{Escape}')
    await user.click(within(head).getByRole('button', { name: 'App-computed — how this row is filled' }))
    expect((await screen.findByRole('dialog')).textContent).not.toContain(coverageFor('movement_out')!.source)
  })

  it('section headers pin under the sticky header on desktop only', () => {
    setup({ rows: [r('2026-10-27', 'movement_out', 'total', 3)] })
    const group = document.querySelector('th[scope="colgroup"]') as HTMLElement
    expect(group.classList.contains('md:top-12')).toBe(true)
    expect(group.classList.contains('top-12')).toBe(false)
  })
})

// F3: below md the four view toggles (order, days, empty rows, data sources) sit behind ONE button, so a phone
// does not spend five rows on controls before the table. CSS-driven like the filter bar (jsdom applies no CSS, so
// these pin the classes that do the work); desktop keeps the controls in the toolbar row.
describe('view options on a phone (F3)', () => {
  const rows = [r('2026-10-27', 'movement_out', 'total', 3)]
  const newest = { newestFirst: true } // the app default (?ord absent); the shared VIEW fixture is oldest-first
  const viewButton = () => screen.getByRole('button', { name: /^View:/ })
  const panel = () => screen.getByRole('group', { name: 'View options' })

  it('collapses the four toggles behind one md:hidden button whose label summarises the choices', () => {
    setup({ rows, view: newest })
    expect(viewButton().textContent).toBe('View: newest first · all days')
    expect(viewButton().className).toContain('md:hidden')
    expect(viewButton().className).toContain('min-h-[44px]') // TAP_MD
    expect(viewButton()).toHaveAttribute('aria-expanded', 'false')
    expect(viewButton()).toHaveAttribute('aria-controls', panel().id)
    // closed on a phone, a plain contents wrapper from md up (the toggles stay direct toolbar items there)
    expect(panel().classList.contains('hidden')).toBe(true)
    expect(panel().classList.contains('md:contents')).toBe(true)
    for (const name of ['Column order', 'Which days to show', 'Empty rows', 'Data sources']) {
      expect(within(panel()).getByRole('group', { name })).toBeInTheDocument()
    }
  })

  it('opens and closes on a tap (aria-expanded flips, the panel shows) and stays open while a control is used', async () => {
    const user = userEvent.setup()
    setup({ rows, view: newest })
    await user.click(viewButton())
    expect(viewButton()).toHaveAttribute('aria-expanded', 'true')
    expect(panel().classList.contains('hidden')).toBe(false)
    expect(panel().classList.contains('flex')).toBe(true)
    await user.click(within(panel()).getByRole('button', { name: 'Oldest first' }))
    expect(viewButton()).toHaveAttribute('aria-expanded', 'true')
    await user.click(viewButton())
    expect(viewButton()).toHaveAttribute('aria-expanded', 'false')
    expect(panel().classList.contains('hidden')).toBe(true)
  })

  it('Export CSV stays outside the collapsible panel, and so does the "Show all N days" toggle', () => {
    const days12 = Array.from({ length: 12 }, (_, i) => `2026-10-${String(19 + i).padStart(2, '0')}`)
    setup({ from: days12[0], to: days12[11], rows: days12.map((d, i) => r(d, 'movement_out', 'total', i + 1)) })
    expect(panel().contains(screen.getByRole('button', { name: /export csv/i }))).toBe(false)
    expect(panel().contains(screen.getByRole('button', { name: 'Show all 12 days' }))).toBe(false)
  })

  it('the controls still change the view as before (each writes its URL param)', async () => {
    const user = userEvent.setup()
    setup({ rows, view: newest })
    const p = within(panel())
    await user.click(p.getByRole('button', { name: 'Oldest first' }))
    expect(routerReplace).toHaveBeenLastCalledWith(expect.stringContaining('ord=0'), expect.anything())
    await user.click(p.getByRole('button', { name: 'Weekdays only' }))
    expect(routerReplace).toHaveBeenLastCalledWith(expect.stringContaining('wd=1'), expect.anything())
    await user.click(p.getByRole('button', { name: 'Show all rows' }))
    expect(routerReplace).toHaveBeenLastCalledWith(expect.stringContaining('empty=0'), expect.anything())
    await user.click(p.getByRole('button', { name: 'Show data sources' }))
    expect(routerReplace).toHaveBeenLastCalledWith(expect.stringContaining('src=1'), expect.anything())
    expect(routerReplace).toHaveBeenCalledTimes(4)
  })

  it('the label follows the current view: oldest first, weekdays, all rows, sources shown', () => {
    setup({ rows, view: { newestFirst: false, weekdaysOnly: true, hideEmptyRows: false, showSources: true } })
    expect(viewButton().textContent).toBe('View: oldest first · weekdays only · all rows · sources shown')
  })

  it('a week or month range leaves the days choice out of the label (and out of the panel)', () => {
    setup({ from: '2026-08-03', to: '2026-10-25', g: 'week', rows: [r('2026-08-03', 'movement_out', 'total', 1)], view: newest })
    expect(viewButton().textContent).toBe('View: newest first')
    expect(within(panel()).queryByRole('group', { name: 'Which days to show' })).toBeNull()
  })
})
