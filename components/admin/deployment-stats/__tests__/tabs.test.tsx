/** @vitest-environment jsdom */
//
// The statistics tabs wire their charts to the import-estimate capabilities (design 2026-10-30,
// T5b): daily FLOWS are stacked bars, STOCKS stay lines/areas, import-fed charts get their
// estimates / import days / awaiting days, splits that can fall short of their total show "Not
// split", late-filed operations charts get their provisional days from the server-passed date, and
// Overview tiles print ≈ only when an estimate is behind them.
//
// The two chart components are replaced by probes that serialise the props they were given — this
// file is about WHAT each tab hands its charts; how a chart draws them is the chart tests' job
// (StatStackedChart.test.tsx, StatEraLineChart.test.tsx).
import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'
import { coverageFor } from '@/lib/deployment-stats/coverage'
import { PAIR_PALETTE } from '../palette'
import { DemandTab } from '../tabs/DemandTab'
import { DisciplineTab } from '../tabs/DisciplineTab'
import { MovementsTab } from '../tabs/MovementsTab'
import { OperationsTab } from '../tabs/OperationsTab'
import { OverviewTab } from '../tabs/OverviewTab'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
// hrefWith: the page's query (here g=week&split=duration) with the caller's change applied, as the real hook builds it
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    writeParams: vi.fn(),
    hrefWith: (mutate: (sp: URLSearchParams) => void) => {
      const sp = new URLSearchParams('g=week&split=duration')
      mutate(sp)
      return `/dashboard/admin/deployment/statistics/operations?${sp.toString()}`
    },
  }),
}))
vi.mock('@/components/admin/deployment-stats/HandoverPanel', () => ({ HandoverPanel: () => null }))
vi.mock('@/components/admin/deployment-stats/DataCoveragePanel', () => ({ DataCoveragePanel: () => null }))
vi.mock('@/components/admin/deployment-stats/StatStackedChart', () => ({
  StatStackedChart: (props: Record<string, unknown> & { dims: Array<{ key: string; label: string }> }) => (
    <div
      data-testid="stacked"
      data-kind={String(props.kind)}
      data-props={JSON.stringify({
        kind: props.kind,
        dims: props.dims,
        rows: props.rows,
        bucketInfo: props.bucketInfo ?? null,
        importDays: props.importDays ?? null,
        provisionalFrom: props.provisionalFrom ?? null,
        granularity: props.granularity ?? null,
        thresholds: props.thresholds ?? null,
        negativeDims: props.negativeDims ?? null,
        lines: props.lines ?? null,
        rowNotes: props.rowNotes ?? null,
        reliableFrom: props.reliableFrom ?? null,
        dayHref: props.dayHref ?? null,
        rollingAverage: props.rollingAverage ?? null,
        hideSeriesLegend: props.hideSeriesLegend ?? null,
      })}
    />
  ),
}))
vi.mock('@/components/admin/deployment-stats/StatEraLineChart', () => ({
  StatEraLineChart: (props: {
    series: Array<{ key: string; points: Array<Record<string, unknown>> }>
    importDays?: string[]
    granularity?: string
    yDomain?: string
  }) => (
    <div
      data-testid="line"
      data-props={JSON.stringify({
        yDomain: props.yDomain ?? null,
        importDays: props.importDays ?? null,
        granularity: props.granularity ?? null,
        series: props.series.map((s) => ({
          key: s.key,
          points: s.points.map((p) => ({
            day: p.day,
            app: p.app,
            estimated: (p.estimated as Record<string, number> | undefined)?.app ?? null,
            hasEstimate: (p.hasEstimate as Record<string, boolean> | undefined)?.app ?? false,
            awaitingDays: p.awaitingDays ?? 0,
          })),
        })),
      })}
    />
  ),
}))

afterEach(cleanup)

// ── fixtures ────────────────────────────────────────────────────────────────

const RANGE: ResolvedRange = {
  preset: 'custom', from: '2026-10-26', to: '2026-10-29', granularity: 'day', defaultGranularity: 'day',
  prevFrom: '2026-10-22', prevTo: '2026-10-25', today: '2026-10-30', yesterday: '2026-10-29', todayClamped: false,
}

const app = (day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow =>
  ({ day, metric_key, dim, value, source: 'app', ...(estimated ? { estimated } : {}) })

const state = (day: string, awaiting: boolean): ImportStateRow => ({
  day, awaiting, run_day: awaiting ? null : '2026-10-28', window_start: awaiting ? null : '2026-10-22',
  batch_events: null, batch_returns: null,
})
/** 26–28 Oct covered by the 28 Oct import; 29 Oct not yet. */
const STATE: ImportStateRow[] = [
  state('2026-10-26', false), state('2026-10-27', false), state('2026-10-28', false), state('2026-10-29', true),
]

type Probe = { kind: string; dims: Array<{ key: string; label: string }>; rows: Array<Record<string, number | string | null>> } & Record<string, any>

function cardOf(title: string): HTMLElement {
  return screen.getByRole('heading', { name: title }).closest('div.rounded-lg') as HTMLElement
}
function stackedIn(card: HTMLElement): Probe[] {
  return Array.from(card.querySelectorAll('[data-testid="stacked"]')).map((el) => JSON.parse(el.getAttribute('data-props')!))
}
/** The one stacked chart of a card. */
function stacked(title: string): Probe {
  const all = stackedIn(cardOf(title))
  expect(all).toHaveLength(1)
  return all[0]
}
function line(title: string): Record<string, any> | null {
  const el = cardOf(title).querySelector('[data-testid="line"]')
  return el ? JSON.parse(el.getAttribute('data-props')!) : null
}
const rowOn = (p: Probe, day: string) => p.rows.find((r) => r.day === day)!

// ── Movements ───────────────────────────────────────────────────────────────

describe('MovementsTab', () => {
  // A quiet day (27 Oct), then the 28 Oct day the import's returns were spread onto, and 3 backouts
  // the sheet dated (no status-left-behind split).
  const rows: StatRow[] = [
    app('2026-10-27', 'movement_in', 'total', 0),
    app('2026-10-27', 'movement_out', 'total', 0),
    app('2026-10-28', 'movement_in', 'total', 6.8, 4.8),
    app('2026-10-28', 'movement_in', 'on_sick_leave', 2.5, 1.5),
    app('2026-10-28', 'movement_in', 'suspended', 4.3, 3.3),
    app('2026-10-28', 'movement_out', 'total', 2),
    app('2026-10-28', 'movement_out', 'resigned', 2),
    app('2026-10-28', 'backout', 'total', 3),
  ]
  const draw = (over: Partial<Parameters<typeof MovementsTab>[0]> = {}) =>
    render(<MovementsTab rows={rows} range={RANGE} importState={STATE} {...over} />)

  it('draws the daily flows as stacked bars and the net as a line', () => {
    draw()
    expect(stacked('Movements in — by origin').kind).toBe('bar')
    expect(stacked('Movements out — by destination').kind).toBe('bar')
    expect(stacked('Backouts').kind).toBe('bar')
    expect(line('Net movement')).not.toBeNull()
    expect(stackedIn(cardOf('Net movement'))).toHaveLength(0)
  })

  it('Movements in by origin is filled from the import returns, not "No data"', () => {
    draw()
    const card = cardOf('Movements in — by origin')
    expect(within(card).queryByText('No data in the selected range.')).toBeNull()
    const inChart = stacked('Movements in — by origin')
    expect(inChart.dims.map((d) => d.key)).toEqual(['leave_return', 'pipeline', 'discipline_return', 'duty', 'other'])
    // the import's returns are ≈ (hatched) — grouped by the status the guard came back from
    expect(rowOn(inChart, '2026-10-28')).toMatchObject({
      leave_return: 2.5, leave_return__est: 1.5, discipline_return: 4.3, discipline_return__est: 3.3, pipeline: 0,
    })
    // a quiet day is a row of zeros, a day with no figures at all stays a gap
    expect(rowOn(inChart, '2026-10-27')).toMatchObject({ leave_return: 0, pipeline: 0, discipline_return: 0, duty: 0, other: 0 })
    expect(rowOn(inChart, '2026-10-26')).toMatchObject({ leave_return: null, discipline_return: null })
  })

  it('shows the empty state when the range has no movement figures at all', () => {
    draw({ rows: [], importState: [] })
    expect(screen.getAllByText('No data in the selected range.')).toHaveLength(5)
  })

  it('Borrowed guard loans: started and returned are two lines of the loans themselves, never marked awaiting', () => {
    draw({
      rows: [
        app('2026-10-27', 'loans_started', 'total', 0), app('2026-10-27', 'loans_returned', 'total', 0),
        app('2026-10-28', 'loans_started', 'total', 2), app('2026-10-28', 'loans_returned', 'total', 1),
      ],
    })
    const loans = line('Borrowed guard loans: started and returned')!
    expect(loans.series.map((s: { key: string }) => s.key)).toEqual(['started', 'returned'])
    const on = (key: string, day: string) => loans.series.find((s: { key: string }) => s.key === key).points.find((p: { day: string }) => p.day === day)
    expect(on('started', '2026-10-28')).toMatchObject({ app: 2, hasEstimate: false })
    expect(on('returned', '2026-10-28')).toMatchObject({ app: 1 })
    expect(on('started', '2026-10-27')).toMatchObject({ app: 0 })
    // 29 Oct still awaits the ROSTER import, but a loan never waits for it: no awaiting mark, no import lines
    expect(on('started', '2026-10-29')).toMatchObject({ app: null, awaitingDays: 0 })
    expect(loans.importDays).toBeNull()
    expect(loans.granularity).toBe('day')
    const card = cardOf('Borrowed guard loans: started and returned')
    expect(within(card).queryByText('No data in the selected range.')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Show table' }))
    for (const name of ['Day', 'Started', 'Returned', 'Source']) expect(within(card).getByRole('columnheader', { name })).toBeTruthy()
  })

  it('det: rows beside the loan totals leave the two loan lines unchanged (#1906)', () => {
    const totals = [
      app('2026-10-28', 'loans_started', 'total', 2), app('2026-10-28', 'loans_returned', 'total', 1),
    ]
    const split = [
      app('2026-10-28', 'loans_started', 'det:55555555-5555-4555-8555-555555555555', 2), app('2026-10-28', 'loans_returned', 'det:none', 1),
    ]
    draw({ rows: totals })
    const base = line('Borrowed guard loans: started and returned')
    cleanup()
    draw({ rows: [...totals, ...split] })
    expect(line('Borrowed guard loans: started and returned')).toEqual(base)
  })

  it('Loans by borrowing detachment: names, counts, a Total row, links for a real detachment only (#1906)', () => {
    draw({
      loansByDetachment: {
        rows: [
          { key: 'det:a', name: 'Mactan Newtown', started: 3, returned: 1,
            startedHref: '/dashboard/admin/deployment/guard-movement/borrowed?det=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&filter=all',
            returnedHref: '/dashboard/admin/deployment/guard-movement/borrowed?det=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&filter=returned' },
          { key: 'det:none', name: 'No detachment on record', started: 1, returned: 0, startedHref: null, returnedHref: null },
        ],
        total: { started: 4, returned: 1 },
      },
    })
    const card = cardOf('Loans by borrowing detachment')
    const named = within(card).getByRole('row', { name: /Mactan Newtown/ })
    expect(within(named).getByRole('link', { name: 'All loans into Mactan Newtown on Borrowed Guards' }).getAttribute('href')).toContain('&filter=all')
    expect(within(named).getByRole('link', { name: 'Returned loans into Mactan Newtown on Borrowed Guards' }).getAttribute('href')).toContain('&filter=returned')
    const none = within(card).getByRole('row', { name: /No detachment on record/ })
    expect(within(none).queryByRole('link')).toBeNull()
    expect(within(none).getByText('1')).toBeTruthy()
    const total = within(card).getByRole('row', { name: /Total/ })
    expect(within(total).getByText('4')).toBeTruthy()
    expect(within(total).getByText('1')).toBeTruthy()
  })

  it('no Loans by borrowing detachment card when the page built none', () => {
    draw()
    expect(screen.queryByRole('heading', { name: 'Loans by borrowing detachment' })).toBeNull()
  })

  it('the loans card is empty when only movements are loaded', () => {
    draw()
    expect(within(cardOf('Borrowed guard loans: started and returned')).getByText('No data in the selected range.')).toBeTruthy()
  })

  it('hands the import days, the bucket coverage and the granularity to every import-fed chart', () => {
    draw()
    for (const title of ['Movements in — by origin', 'Movements out — by destination', 'Backouts']) {
      const chart = stacked(title)
      expect(chart.importDays).toEqual(['2026-10-28'])
      expect(chart.granularity).toBe('day')
      expect(chart.bucketInfo.map((b: { awaitingDays: number }) => b.awaitingDays)).toEqual([0, 0, 0, 1])
    }
    expect(line('Net movement')!.importDays).toEqual(['2026-10-28'])
  })

  it('Net movement keeps the estimate flag and the awaiting day on its points', () => {
    draw()
    const points = line('Net movement')!.series[0].points as Array<{ day: string; app: number | null; hasEstimate: boolean; estimated: number | null; awaitingDays: number }>
    const on = (day: string) => points.find((p) => p.day === day)!
    expect(on('2026-10-28')).toMatchObject({ app: 4.8, hasEstimate: true, estimated: 4.8 })
    expect(on('2026-10-27')).toMatchObject({ app: 0, hasEstimate: false })
    expect(on('2026-10-29')).toMatchObject({ app: null, awaitingDays: 1 })
  })

  it('Backouts shows the unsplit remainder as "Not split"', () => {
    draw()
    const backouts = stacked('Backouts')
    expect(backouts.dims.map((d) => d.key)).toEqual(['interview', 'ojt', 'other', 'not_split'])
    expect(backouts.dims[3].label).toBe('Not split')
    expect(rowOn(backouts, '2026-10-28')).toMatchObject({ interview: 0, ojt: 0, other: 0, not_split: 3 })
    expect(rowOn(backouts, '2026-10-26').not_split).toBeNull() // no total that day: unknown, not zero
    expect(within(cardOf('Backouts')).queryByText('No data in the selected range.')).toBeNull()

    // the table and CSV carry the column too
    const card = cardOf('Backouts')
    fireEvent.click(within(card).getByRole('button', { name: 'Show table' }))
    expect(within(card).getByRole('columnheader', { name: 'Not split' })).toBeTruthy()
  })

  it('Backouts that are fully split have nothing left over', () => {
    draw({
      rows: [app('2026-10-28', 'backout', 'total', 2), app('2026-10-28', 'backout', 'interview', 1), app('2026-10-28', 'backout', 'ojt', 1)],
    })
    expect(rowOn(stacked('Backouts'), '2026-10-28')).toMatchObject({ interview: 1, ojt: 1, other: 0, not_split: 0 })
  })
})

// ── Discipline ──────────────────────────────────────────────────────────────

describe('DisciplineTab', () => {
  const rows: StatRow[] = [
    app('2026-10-28', 'resigned', 'total', 1),
    app('2026-10-28', 'dismissed', 'total', 0),
    app('2026-10-28', 'awol_notice', '4th', 1),
    app('2026-10-28', 'awol_notice', '1st', 3, 2),
    app('2026-10-28', 'suspension', 'total', 2.5, 1.5),
    app('2026-10-28', 'under_investigation', 'total', 0),
    app('2026-10-28', 'warning', 'total', 1),
    app('2026-10-28', 'awol_cases_open_by_seq', '0', 4),
  ]
  const draw = () => render(<DisciplineTab rows={rows} range={RANGE} importState={STATE} />)

  it('draws the daily flows as stacked bars and the stocks as areas', () => {
    draw()
    expect(stacked('Daily exits').kind).toBe('bar')
    expect(stacked('Suspensions & investigations').kind).toBe('bar')
    expect(stackedIn(cardOf('Cumulative exits'))[0].kind).toBe('area')
    const awol = stackedIn(cardOf('AWOL notices'))
    expect(awol.map((c) => c.kind)).toEqual(['bar', 'area']) // notices sent (flow), open cases (stock)
  })

  it('no daily flow is a line any more; warnings still is', () => {
    draw()
    expect(line('Daily exits')).toBeNull()
    expect(line('Suspensions & investigations')).toBeNull()
    expect(line('Warnings')).not.toBeNull()
  })

  it('Daily exits stack the three routes under the watch-level line', () => {
    draw()
    const exits = stacked('Daily exits')
    expect(exits.dims.map((d) => d.key)).toEqual(['resigned', 'dismissed', 'awol_permanent'])
    expect(rowOn(exits, '2026-10-28')).toMatchObject({ resigned: 1, dismissed: 0, awol_permanent: 1 })
    expect(exits.thresholds).toEqual([{ value: 3, label: 'Watch level — 3 exits/day', labelPlacement: 'outside-right' }])
    // exits are exact dates, never spread from the weekly import: no import line, no awaiting band
    expect(exits.importDays).toBeNull()
    expect(exits.bucketInfo.every((b: { awaitingDays: number }) => b.awaitingDays === 0)).toBe(true)
  })

  it('Suspensions & investigations carry the estimate, the import days and the awaiting day', () => {
    draw()
    const susp = stacked('Suspensions & investigations')
    expect(susp.dims.map((d) => d.key)).toEqual(['suspensions', 'under_investigation'])
    expect(rowOn(susp, '2026-10-28')).toMatchObject({ suspensions: 2.5, suspensions__est: 1.5, under_investigation: 0 })
    expect(susp.importDays).toEqual(['2026-10-28'])
    expect(susp.granularity).toBe('day')
    expect(susp.bucketInfo.map((b: { awaitingDays: number }) => b.awaitingDays)).toEqual([0, 0, 0, 1])
  })

  it('AWOL notices sent carry the estimated 1st notice; the open-cases stock carries none', () => {
    draw()
    const [sent, open] = stackedIn(cardOf('AWOL notices'))
    expect(rowOn(sent, '2026-10-28')).toMatchObject({ '1st': 3, '1st__est': 2, '4th': 1 })
    expect(sent.importDays).toEqual(['2026-10-28'])
    expect(open.importDays).toBeNull()
    expect(open.bucketInfo).toBeNull()
  })

  it('Cumulative exits is the running total of the same stacked rows', () => {
    draw()
    const cumulative = stackedIn(cardOf('Cumulative exits'))[0]
    expect(rowOn(cumulative, '2026-10-27')).toMatchObject({ resigned: 0, awol_permanent: 0 })
    expect(rowOn(cumulative, '2026-10-29')).toMatchObject({ resigned: 1, awol_permanent: 1 })
  })
})

// ── Operations ──────────────────────────────────────────────────────────────

describe('OperationsTab', () => {
  const rows: StatRow[] = [
    app('2026-10-27', 'beyond_12h', 'client_request', 2),
    app('2026-10-27', 'beyond_12h', 'hazard', 1),
    app('2026-10-28', 'unmanned_post', 'total_post', 1),
    app('2026-10-28', 'unmanned_post', 'partial', 2),
  ]
  afterEach(() => vi.useRealTimers())

  it('shades the last two days of the late-filed charts from the server-passed date', () => {
    render(<OperationsTab rows={rows} range={RANGE} split="reason" />) // yesterday = 29 Oct
    expect(stacked('Beyond 12 hours').provisionalFrom).toBe('2026-10-28') // the day before yesterday
    expect(stacked('Unmanned posts — filed reviews').provisionalFrom).toBe('2026-10-28')
    expect(stacked('Beyond 12 hours').granularity).toBe('day')
  })

  it('follows the prop, not the clock', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-06-15T05:00:00Z'))
    render(<OperationsTab rows={rows} range={{ ...RANGE, yesterday: '2026-11-01', today: '2026-11-02' }} split="reason" />)
    expect(stacked('Beyond 12 hours').provisionalFrom).toBe('2026-10-31')
    expect(stacked('Unmanned posts — filed reviews').provisionalFrom).toBe('2026-10-31')
  })

  it('keeps the unmanned reviews as bars and the beyond-12h extensions as before', () => {
    render(<OperationsTab rows={rows} range={RANGE} split="reason" />)
    expect(stacked('Unmanned posts — filed reviews').kind).toBe('bar')
    expect(stacked('Beyond 12 hours').kind).toBe('area')
  })
})

// ── Overview ────────────────────────────────────────────────────────────────

describe('OverviewTab', () => {
  const OV_RANGE: ResolvedRange = {
    ...RANGE, from: '2026-10-01', to: '2026-10-29', prevFrom: '2026-09-02', prevTo: '2026-09-30',
  }
  const OV_STATE: ImportStateRow[] = [state('2026-10-27', false), state('2026-10-28', false), state('2026-10-29', true)]
  const draw = (rows: StatRow[]) =>
    render(<OverviewTab rows={rows} range={OV_RANGE} coverageSummary={[]} importState={OV_STATE} />)
  const tile = (label: string) => screen.getByText(label).closest('div.relative') as HTMLElement

  // previous period: 2 in, 1 out -> net 1
  const prev = [app('2026-09-10', 'movement_in', 'total', 2), app('2026-09-10', 'movement_out', 'total', 1)]

  it('shows ≈ on Net movement (and on its trend) when an estimate is behind it', () => {
    draw([...prev, app('2026-10-28', 'movement_in', 'total', 6.8, 4.8), app('2026-10-28', 'movement_out', 'total', 2)])
    expect(tile('Net movement').textContent).toContain('≈4.8')
    expect(tile('Net movement').textContent).toContain('≈3.8 higher than the previous period ↑')
  })

  it('looks exactly as before when every input is exact', () => {
    draw([...prev, app('2026-10-28', 'movement_in', 'total', 6), app('2026-10-28', 'movement_out', 'total', 2)])
    const text = tile('Net movement').textContent!
    expect(text).toContain('4')
    expect(text).toContain('3 higher than the previous period ↑')
    expect(text).not.toContain('≈')
  })

  it('a net of cancelling estimates is 0 and still ≈', () => {
    draw([app('2026-10-28', 'movement_in', 'total', 0.5, 0.5), app('2026-10-28', 'movement_out', 'total', 0.5, 0.5)])
    expect(tile('Net movement').textContent).toContain('≈0')
  })

  it('Exits this period sums its routes exactly, and with ≈ only if one carries an estimate', () => {
    draw([
      app('2026-10-28', 'resigned', 'total', 2), app('2026-10-28', 'dismissed', 'total', 1),
      app('2026-09-10', 'resigned', 'total', 1),
    ])
    expect(tile('Exits this period').textContent).toContain('3')
    expect(tile('Exits this period').textContent).toContain('2 more exits than the previous period ↑')
    expect(tile('Exits this period').textContent).not.toContain('≈')
    cleanup()
    draw([app('2026-10-28', 'resigned', 'total', 1.5, 1.5), app('2026-10-28', 'dismissed', 'total', 1)])
    expect(tile('Exits this period').textContent).toContain('≈2.5')
  })

  it('stocks are untouched: Active workforce prints its plain number', () => {
    draw([app('2026-10-28', 'guard_balance', 'active_workforce', 1840)])
    expect(tile('Active workforce').textContent).toContain('1840')
    expect(tile('Active workforce').textContent).not.toContain('≈')
  })

  it('the movements chart is diverging bars: in above zero, out below it, the net a line over them', () => {
    draw([
      app('2026-10-28', 'movement_in', 'total', 6.8, 4.8), app('2026-10-28', 'movement_out', 'total', 2),
      app('2026-10-28', 'guard_balance', 'active_workforce', 1840),
    ])
    const movements = stacked('Movements in / out / net')
    expect(movements.kind).toBe('bar')
    expect(movements.dims.map((d) => d.key)).toEqual(['in', 'out'])
    expect(movements.negativeDims).toEqual(['out'])
    expect(movements.lines).toEqual([expect.objectContaining({ key: 'net', label: 'Net' })])
    // no longer a line chart (guard balance, a stock, still is)
    expect(line('Movements in / out / net')).toBeNull()
    expect(line('Guard balance')).not.toBeNull()
  })

  it('fits the guard balance axis to its data (U7)', () => {
    draw([app('2026-10-28', 'guard_balance', 'active_workforce', 1840)])
    expect(line('Guard balance')!.yDomain).toBe('fit')
  })

  it('the movements chart keeps the estimates, the import days and the awaiting day; guard balance is left alone', () => {
    draw([
      app('2026-10-28', 'movement_in', 'total', 6.8, 4.8), app('2026-10-28', 'movement_out', 'total', 2),
      app('2026-10-28', 'guard_balance', 'active_workforce', 1840),
    ])
    const movements = stacked('Movements in / out / net')
    expect(movements.importDays).toEqual(['2026-10-28'])
    expect(movements.granularity).toBe('day')
    // out stays a POSITIVE count in the rows (the chart hangs it below zero; "Out 2", never "-2")
    expect(rowOn(movements, '2026-10-28')).toEqual({ day: '2026-10-28', in: 6.8, in__est: 4.8, out: 2, net: 4.8, net__est: 4.8 })
    // a day with nothing yet is a gap and the awaiting day feeds the band
    expect(rowOn(movements, '2026-10-29')).toMatchObject({ in: null, out: null, net: null })
    expect(movements.bucketInfo.map((b: { awaitingDays: number }) => b.awaitingDays).pop()).toBe(1)
    // a stock is not import-fed: no import lines
    expect(line('Guard balance')!.importDays).toBeNull()
  })

  it('an exact movements chart carries no estimated part anywhere', () => {
    draw([app('2026-10-28', 'movement_in', 'total', 6), app('2026-10-28', 'movement_out', 'total', 2)])
    const movements = stacked('Movements in / out / net')
    expect(rowOn(movements, '2026-10-28')).toEqual({ day: '2026-10-28', in: 6, out: 2, net: 4 })
    expect(movements.rows.some((r) => Object.keys(r).some((k) => k.endsWith('__est')))).toBe(false)
  })

  it('the net is netted per DAY then bucketed, exactly as the line chart did', () => {
    // one week bucket (Mon 26 Oct): in has 3 observed days, out only 2 of the same days
    render(
      <OverviewTab
        rows={[
          app('2026-10-26', 'movement_in', 'total', 4), app('2026-10-26', 'movement_out', 'total', 1),
          app('2026-10-27', 'movement_in', 'total', 3), app('2026-10-27', 'movement_out', 'total', 2),
          app('2026-10-28', 'movement_in', 'total', 10), // no out that day: left out of the net
        ]}
        range={{ ...OV_RANGE, from: '2026-10-26', to: '2026-10-29', granularity: 'week' }}
        coverageSummary={[]}
        importState={[]}
      />,
    )
    const week = rowOn(stacked('Movements in / out / net'), '2026-10-26')
    expect(week).toMatchObject({ in: 17, out: 3, net: 4 }) // (4−1)+(3−2), not 17−3
  })

  it('the movements chart keeps the reliable-era line, the day link and a note for sheet-era buckets', () => {
    draw([app('2026-10-28', 'movement_in', 'total', 1), app('2026-10-28', 'movement_out', 'total', 1)])
    const movements = stacked('Movements in / out / net')
    expect(movements.reliableFrom).toBe('2026-05-28')
    expect(movements.dayHref).toBe('/dashboard/admin/deployment/guard-movement?from={day}&to={day}')
    expect(movements.rowNotes).toHaveLength(movements.rows.length)
    cleanup()
    render(
      <OverviewTab
        rows={[
          { day: '2026-04-20', metric_key: 'movement_in', dim: 'total', value: 3, source: 'sheet' },
          { day: '2026-04-20', metric_key: 'movement_out', dim: 'total', value: 1, source: 'sheet' },
        ]}
        range={{ ...OV_RANGE, from: '2026-04-19', to: '2026-04-21' }}
        coverageSummary={[]}
        importState={[]}
      />,
    )
    const sheet = stacked('Movements in / out / net')
    expect(rowOn(sheet, '2026-04-20')).toMatchObject({ in: 3, out: 1, net: 2 })
    expect(sheet.rowNotes[sheet.rows.findIndex((r) => r.day === '2026-04-20')]).toBe('Sheet era (hand-encoded)')
  })

  it('shows the empty state when there are no movement figures at all', () => {
    draw([app('2026-10-28', 'guard_balance', 'active_workforce', 1840)])
    expect(within(cardOf('Movements in / out / net')).getByText('No data in the selected range.')).toBeTruthy()
  })

  it('table and CSV rows carry the estimated parts of the movements chart', () => {
    draw([app('2026-10-28', 'movement_in', 'total', 6.8, 4.8), app('2026-10-28', 'movement_out', 'total', 2)])
    const card = cardOf('Movements in / out / net')
    fireEvent.click(within(card).getByRole('button', { name: 'Show table' }))
    expect(within(card).getByRole('columnheader', { name: 'In (of which estimated)' })).toBeTruthy()
    expect(within(card).getByRole('columnheader', { name: 'Net (of which estimated)' })).toBeTruthy()
    expect(within(card).getByRole('columnheader', { name: 'Awaiting import (days)' })).toBeTruthy()
  })
})

// ── A1: the 7-day average on the flow charts ────────────────────────────────

describe('7-day average', () => {
  const lead = (days: string[], value = 1) => days.map((d) => app(d, 'backout', 'total', value))
  const LEAD_DAYS = ['2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25']
  const leadIn = (days = LEAD_DAYS, awaiting: string[] = []) => ({
    rows: lead(days),
    importState: days.map((d) => state(d, awaiting.includes(d))),
  })
  const avg = (p: Probe) => p.rollingAverage as Array<{ day: string; value: number | null; hasEstimate: boolean; provisional: boolean }>
  const draw = (over: Partial<Parameters<typeof MovementsTab>[0]> = {}) =>
    render(<MovementsTab rows={[app('2026-10-26', 'backout', 'total', 8)]} range={RANGE} importState={[]} leadIn={leadIn()} {...over} />)

  it('the first day of the range already has a full window from the lead-in days', () => {
    draw()
    const a = avg(stacked('Backouts'))
    expect(a.map((p) => p.day)).toEqual(['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29'])
    expect(a[0]).toMatchObject({ value: 2, hasEstimate: false, provisional: false }) // (6 × 1 + 8) / 7
    expect(a[1].value).toBeNull() // 27 Oct has no figure: no partial average
  })

  it('a one-day custom range still gets its average', () => {
    draw({ range: { ...RANGE, from: '2026-10-26', to: '2026-10-26', prevFrom: '2026-10-25', prevTo: '2026-10-25' } })
    expect(avg(stacked('Backouts'))).toEqual([expect.objectContaining({ day: '2026-10-26', value: 2 })])
  })

  it('a missing calendar day inside the window gives no average, not a partial one', () => {
    draw({ leadIn: leadIn(LEAD_DAYS.filter((d) => d !== '2026-10-22')) })
    expect(avg(stacked('Backouts'))[0].value).toBeNull()
  })

  it('days awaiting an import only inside the lead-in make the line provisional', () => {
    draw({ leadIn: leadIn(LEAD_DAYS, ['2026-10-24']) })
    expect(avg(stacked('Backouts'))[0]).toMatchObject({ value: 2, provisional: true })
  })

  it('draws no average at week granularity, and without a lead-in the first days have none', () => {
    draw({ range: { ...RANGE, granularity: 'week' } })
    expect(stacked('Backouts').rollingAverage).toBeNull()
    cleanup()
    draw({ leadIn: undefined })
    expect(avg(stacked('Backouts'))[0].value).toBeNull()
  })

  it('every flow chart of Movements and Discipline carries it; stocks and the cumulative area do not', () => {
    const flows = [app('2026-10-28', 'movement_in', 'total', 2), app('2026-10-28', 'movement_out', 'total', 1), app('2026-10-28', 'backout', 'total', 1)]
    draw({ rows: flows })
    expect(stacked('Movements in — by origin').rollingAverage).not.toBeNull()
    expect(stacked('Movements out — by destination').rollingAverage).not.toBeNull()
    cleanup()
    render(
      <DisciplineTab
        rows={[
          app('2026-10-28', 'resigned', 'total', 1), app('2026-10-28', 'suspension', 'total', 1),
          app('2026-10-28', 'awol_notice', '1st', 1), app('2026-10-28', 'awol_cases_open_by_seq', '0', 2),
        ]}
        range={RANGE} importState={[]} leadIn={leadIn()}
      />,
    )
    expect(stacked('Daily exits').rollingAverage).not.toBeNull()
    expect(stacked('Suspensions & investigations').rollingAverage).not.toBeNull()
    const [sent, open] = stackedIn(cardOf('AWOL notices'))
    expect(sent.rollingAverage).not.toBeNull()
    expect(open.rollingAverage).toBeNull()
    expect(stackedIn(cardOf('Cumulative exits'))[0].rollingAverage).toBeNull()
  })

  it('the table view and the CSV gain a "7-day average" column, ≈ and provisional as text', () => {
    draw({ leadIn: leadIn(LEAD_DAYS, ['2026-10-24']) })
    const card = cardOf('Backouts')
    fireEvent.click(within(card).getByRole('button', { name: 'Show table' }))
    expect(within(card).getByRole('columnheader', { name: '7-day average' })).toBeTruthy()
    expect(within(card).getByText('2 (provisional)')).toBeTruthy()
  })

  it('Overview: previous-period totals do not move when the range is shorter than the lead-in', () => {
    const one: ResolvedRange = { ...RANGE, from: '2026-10-29', to: '2026-10-29', prevFrom: '2026-10-28', prevTo: '2026-10-28' }
    const rows = [
      app('2026-10-29', 'resigned', 'total', 3), app('2026-10-28', 'resigned', 'total', 1),
      app('2026-10-25', 'resigned', 'total', 50), // six-day lead-in only: never part of the previous period
      app('2026-10-25', 'movement_in', 'total', 4), app('2026-10-25', 'movement_out', 'total', 1),
      app('2026-10-29', 'movement_in', 'total', 2), app('2026-10-29', 'movement_out', 'total', 1),
    ]
    render(<OverviewTab rows={rows} range={one} coverageSummary={[]} importState={[]} />)
    const tile = screen.getByText('Exits this period').closest('div.relative') as HTMLElement
    expect(tile.textContent).toContain('2 more exits than the previous period ↑')
    expect(tile.textContent).not.toContain('50')
    expect(stacked('Movements in / out / net').rollingAverage).not.toBeNull()
  })
})

// ── U5: emptiness per plotted series ─────────────────────────────────────────

describe('empty charts (U5)', () => {
  const WARNING_COPY = 'No warning totals recorded for this range. The double/triple-offence split can be hand-tallied —'

  it('Warnings: no plotted total -> a compact state, while the table still offers the split', () => {
    render(<DisciplineTab rows={[app('2026-10-28', 'warning', 'double', 2)]} range={RANGE} importState={[]} />)
    const card = cardOf('Warnings')
    expect(within(card).getByText(WARNING_COPY)).toBeTruthy()
    expect(within(card).getByRole('link', { name: 'Manual Entry →' }).getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/manual')
    expect(card.querySelector('[data-testid="line"]')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Show table' }))
    expect(within(card).getByRole('columnheader', { name: 'Double offence' })).toBeTruthy()
    expect(within(card).getByText('2')).toBeTruthy()
  })

  it('Warnings: a plotted total keeps the chart', () => {
    render(<DisciplineTab rows={[app('2026-10-28', 'warning', 'total', 1)]} range={RANGE} importState={[]} />)
    expect(within(cardOf('Warnings')).queryByText(WARNING_COPY)).toBeNull()
    expect(line('Warnings')).not.toBeNull()
  })

  it('Biometric violations: "Only Feb 2026 has data" links to Feb 2026 as a custom range and keeps the other params', () => {
    render(<OperationsTab rows={[]} range={RANGE} split="reason" />)
    const card = cardOf('Biometric violations')
    expect(within(card).getByText('Only Feb 2026 has data ·')).toBeTruthy()
    const href = within(card).getByRole('link', { name: 'Show Feb 2026 →' }).getAttribute('href')!
    const params = new URL(href, 'http://x').searchParams
    expect([params.get('range'), params.get('from'), params.get('to')]).toEqual(['custom', '2026-02-01', '2026-02-28'])
    expect(params.get('g')).toBe('week')
    expect(within(card).queryByText('No data in the selected range.')).toBeNull()
  })

  const filed = app('2026-10-28', 'accessibility_filed', '', 3)
  const categories = app('2026-10-28', 'accessibility_category', 'a', 2)

  it('Accessibility: only A–F empty -> that chart is a compact line, reports filed and the combined table stay', () => {
    render(<OperationsTab rows={[filed]} range={RANGE} split="reason" />)
    const card = cardOf('Accessibility')
    expect(within(card).getByText(/No A–F categories recorded for this range/)).toBeTruthy()
    expect(within(card).getByRole('link', { name: 'Manual Entry →' })).toBeTruthy()
    expect(line('Accessibility')).not.toBeNull()
    expect(stackedIn(card)).toHaveLength(0)
    fireEvent.click(within(card).getByRole('button', { name: 'Show table' }))
    expect(within(card).getByRole('columnheader', { name: 'Reports filed' })).toBeTruthy()
    expect(within(card).getByRole('columnheader', { name: 'E + F' })).toBeTruthy()
  })

  it('Accessibility: only reports filed empty -> the A–F chart stays, reports filed is a compact line', () => {
    render(<OperationsTab rows={[categories]} range={RANGE} split="reason" />)
    const card = cardOf('Accessibility')
    expect(within(card).getByText('No accessibility reports were filed in the app in this range.')).toBeTruthy()
    expect(stackedIn(card)).toHaveLength(1)
    expect(line('Accessibility')).toBeNull()
    expect(within(card).queryByText(/No A–F categories recorded/)).toBeNull()
  })

  it('Accessibility: both empty -> the card-level compact state, no charts', () => {
    render(<OperationsTab rows={[]} range={RANGE} split="reason" />)
    const card = cardOf('Accessibility')
    expect(within(card).getByText(/No accessibility figures for this range/)).toBeTruthy()
    expect(stackedIn(card)).toHaveLength(0)
    expect(line('Accessibility')).toBeNull()
  })
})

// ── U14: one palette for the Demand pair ─────────────────────────────────────

describe('DemandTab client-group pair', () => {
  const groups = coverageFor('lacking_relievers_4_1')!.dimGroups!
  const rows = [...groups.metroManila, ...groups.province].map((d) => app('2026-10-28', 'lacking_relievers_4_1', d, 2))
  const panels = () => stackedIn(cardOf('Lacking relievers by client group'))

  it('gives every series of both panels its own colour — no colour means two series side by side', () => {
    render(<DemandTab rows={rows} range={RANGE} ratio="4_1" group="all" />)
    const [metro, province] = panels()
    const colours = [...metro.dims, ...province.dims].map((d) => (d as { color?: string }).color)
    expect(colours).toHaveLength(groups.metroManila.length + groups.province.length)
    expect(new Set(colours).size).toBe(colours.length)
    expect(colours.every((c) => PAIR_PALETTE.includes(c as string))).toBe(true)
  })

  it('a series keeps its colour when the other panel is filtered away', () => {
    render(<DemandTab rows={rows} range={RANGE} ratio="4_1" group="all" />)
    const both = panels()[1].dims.map((d) => (d as { color?: string }).color)
    cleanup()
    render(<DemandTab rows={rows} range={RANGE} ratio="4_1" group="province" />)
    expect(panels()[0].dims.map((d) => (d as { color?: string }).color)).toEqual(both)
  })

  it('names each series beside its panel, top of the stack first', () => {
    render(<DemandTab rows={rows} range={RANGE} ratio="4_1" group="all" />)
    const list = screen.getByLabelText('Province series, top of the stack first')
    expect(within(list).getAllByRole('listitem')).toHaveLength(groups.province.length)
  })
})

describe('DemandTab names each series once', () => {
  const groups = coverageFor('lacking_relievers_4_1')!.dimGroups!
  const rows = [
    ...[...groups.metroManila, ...groups.province].map((d) => app('2026-10-28', 'lacking_relievers_4_1', d, 2)),
    app('2026-10-28', 'temporary_out', 'vacation', 3),
  ]

  it('the client-group panels keep their swatch list and hide the chart legend; other charts keep theirs', () => {
    render(<DemandTab rows={rows} range={RANGE} ratio="4_1" group="all" />)
    expect(screen.getByLabelText('Metro Manila series, top of the stack first')).toBeTruthy()
    expect(screen.getByLabelText('Province series, top of the stack first')).toBeTruthy()
    const panels = stackedIn(cardOf('Lacking relievers by client group'))
    expect(panels).toHaveLength(2)
    expect(panels.every((p) => p.hideSeriesLegend === true)).toBe(true)
    const temp = stackedIn(cardOf('Temporary out by type'))
    expect(temp).toHaveLength(1)
    expect(temp[0].hideSeriesLegend).toBeNull()
  })
})
