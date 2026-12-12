// components/uir-stats/__tests__/PeriodCard.test.tsx
/** @vitest-environment jsdom */
//
// "The chart bars and the drawer rows cannot drift apart", for the UIR period card.
//
// The bar chart is replaced by a recorder so the ACTIVATION the card hands it — which
// marks are controls, what each one announces, and the trail it opens — can be compared
// with the list `DetailPanel` builds for the same card at the same split. Both read
// lib/uir-stats/period-bars; this is the test that fails if one of them stops.
//
// Twin of ci-stats/__tests__/PeriodCards.test.tsx and WaterfallCard.test.tsx.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import type { HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import {
  periodBarDrill, periodSeries, PERIOD_MODES, PERIOD_MODE_PARAM, PERIOD_CLIENT_CAP,
  DEFAULT_PERIOD_MODE, parsePeriodMode, type PeriodMode, type PeriodSeriesData,
} from '@/lib/uir-stats/period-bars'
import { uirKeysForCard, UIR_PERIOD_MODE_KEYS, UIR_KEYS_BY_CARD } from '@/lib/uir-stats/keys'
import { STATUS_LABEL } from '@/lib/uir-stats/format'
import { bucketLabel } from '@/lib/uir-stats/series'

type Activate = (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) =>
  { announce: string; onSelect: () => void; hit?: 'column' | 'mark' } | null
type BarProps = { rows: HealthBarChartRow[]; series: { dataKey: string; label: string; color?: string }[]; stacked?: boolean; barActivate?: Activate }

const seen: BarProps[] = []
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({
  HealthBarChart: (p: BarProps) => { seen.push(p); return null },
}))

const { PeriodChart } = await import('../PeriodChart')
const { cardList } = await import('../DetailPanel')

const BUCKETS = ['2026-08-10', '2026-08-17', '2026-08-24']
const MCDO = '68b884c5-3658-43e8-b386-bbe68c14022e'

const DATA: PeriodSeriesData = {
  series_status: BUCKETS.flatMap((bucket) => [
    { bucket, status: 'pending' as const, n: 4 },
    { bucket, status: 'approved' as const, n: 2 },
    { bucket, status: 'rejected' as const, n: 1 },
  ]),
  series_risk: BUCKETS.flatMap((bucket) => [
    { bucket, risk: 'red' as const, n: 3 },
    { bucket, risk: 'green' as const, n: 2 },
    { bucket, risk: 'none' as const, n: 1 },
  ]),
  series_type: BUCKETS.flatMap((bucket) => [
    { bucket, type: 'Theft', risk: 'red' as const, n: 3 },
    { bucket, type: '__other', risk: 'none' as const, n: 2 },
  ]),
  series_area: BUCKETS.flatMap((bucket) => [
    { bucket, area: 'NCR', n: 4 },
    { bucket, area: 'Unknown', n: 1 },
  ]),
  series_client: BUCKETS.flatMap((bucket) => [
    { bucket, client: 'McDonalds', client_id: MCDO, n: 5 },
    { bucket, client: 'Unknown', client_id: null, n: 1 },
  ]),
  type_totals: [{ type: 'Theft', risk: 'red' as const, n: 9 }, { type: null, risk: 'none' as const, n: 6 }],
}

/** `cardList` takes the whole result; the card takes the six blocks it splits by. */
const res = (over: Partial<PeriodSeriesData> = {}) => ({ ...DATA, ...over } as unknown as UirStatsResult)

/** Ask a recorded activation what one bar offers, the way recharts would. */
function ask(p: BarProps, dataKey: string, bucket: string) {
  const row = p.rows.find((r) => r.bucket === bucket)!
  return p.barActivate?.({ dataKey, category: String(row.label), value: Number(row[dataKey]), row }) ?? null
}
const last = () => seen[seen.length - 1]

const drawn = (onDrill?: (c: string, d: unknown) => void, mode: PeriodMode = DEFAULT_PERIOD_MODE, over: Partial<PeriodSeriesData> = {}) => {
  render(<PeriodChart result={{ ...DATA, ...over }} by="week" basis="incident" mode={mode} onModeChange={() => {}}
    showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
  return last()
}

beforeEach(() => { seen.length = 0 })

describe('PeriodChart — every stacked segment is its own control', () => {
  it('is stacked, and static without onDrill', () => {
    const p = drawn()
    expect(p.stacked).toBe(true)
    expect(p.barActivate).toBeUndefined()
  })

  it('takes its hit area from the MARK, never the column', () => {
    // Every segment of a stacked band is handed the same full-height `background`, so a
    // column hit would pile four hit areas on one another: the topmost swallows every
    // click and the three beneath become tab stops answering someone else's question.
    const p = drawn(() => {})
    for (const s of ['pending', 'approved', 'rejected']) expect(ask(p, s, BUCKETS[1])!.hit).toBe('mark')
  })

  it('drills the segment status AND the period, matching the mapping', () => {
    const onDrill = vi.fn()
    const p = drawn(onDrill)
    ask(p, 'approved', BUCKETS[1])!.onSelect()
    expect(onDrill).toHaveBeenCalledWith('period', periodBarDrill(periodSeries('status', DATA), 'approved', BUCKETS[1], { basis: 'incident' }))
    expect(onDrill).toHaveBeenCalledWith('period', [{ key: 'status', value: 'approved' }, { key: 'bucket', value: BUCKETS[1] }])
  })

  it('announces the slice, the period and the bar figure', () => {
    const p = drawn(() => {})
    expect(ask(p, 'pending', BUCKETS[0])!.announce)
      .toBe(`${STATUS_LABEL.pending} in ${bucketLabel(BUCKETS[0], 'week')}, 4 UIRs. Open the list.`)
  })

  it('opens, for every segment, exactly the trail the drawer row for that slice and period carries', () => {
    // The gap this closed: the drawer's rows were bare PERIODS while a segment drilled
    // `[{slice}, {bucket}]`, because the split was local state the panel could not see.
    // Both now read `periodSeries` through the `split` URL param, so the two agree
    // segment for row — which is what this asserts, for every one of the five splits.
    for (const mode of PERIOD_MODES) {
      const p = drawn(() => {}, mode)
      const stack = periodSeries(mode, DATA)
      const list = cardList('period', res(), 'week', [], 'incident', mode)!
      expect(list.rows, mode).toHaveLength(stack.keys.length * BUCKETS.length)
      let checked = 0
      for (const k of stack.keys) {
        for (const b of BUCKETS) {
          const row = list.rows.find((r) => r.label === `${stack.label(k)} · ${bucketLabel(b, 'week')}`)!
          expect(row, `${mode}/${k}/${b} has no drawer row`).toBeTruthy()
          // The row's figure IS the bar's figure — the same pivot, not a re-derivation.
          expect(row.n).toBe(stack.rows.find((r) => r.bucket === b)![k])
          const act = ask(p, k, b)
          // Offered by the chart exactly when the row is clickable, and to the same place.
          expect(Boolean(act), `${mode}/${k} chart and drawer disagree on whether it is a control`)
            .toBe(Boolean(row.drill))
          if (act) expect(row.drill).toEqual(periodBarDrill(stack, k, b, { basis: 'incident' }))
          checked++
        }
      }
      expect(checked).toBe(stack.keys.length * BUCKETS.length)
    }
  })

  it('names the drawer column after the split, and narrows to bare periods under a pinned slice', () => {
    const level0 = cardList('period', res(), 'week', [], 'incident', 'risk')!
    expect(level0.columns).toEqual(['Risk code and period', 'UIRs'])
    const pinned = cardList('period', res(), 'week', [{ key: 'risk', value: 'red' }], 'incident', 'risk')!
    expect(pinned.columns).toEqual(['Period', 'Code Red'])
    expect(pinned.rows.map((r) => r.n)).toEqual(BUCKETS.map(() => 3))
    // A second click on the same key is withdrawn (it would be a no-op that grows the
    // breadcrumb), so the row under a pinned slice drills the period alone — which is the
    // day-level second step #1125 established.
    expect(pinned.rows[0].drill).toEqual([{ key: 'bucket', value: BUCKETS[0] }])
    // …and a DIFFERENT slice of a pinned stack offers nothing: its cohort is not inside
    // the pinned one, so the click would widen the trail rather than narrow it.
    expect(periodBarDrill(periodSeries('risk', DATA), 'green', BUCKETS[0], { basis: 'incident', trail: [{ key: 'risk', value: 'red' }] })).toBeNull()
  })

  it('drills a client segment by uuid, and leaves the unattributed stack alone', () => {
    const p = drawn(() => {}, 'client')
    expect(ask(p, 'McDonalds', BUCKETS[0])!.onSelect).toBeTypeOf('function')
    expect(periodBarDrill(periodSeries('client', DATA), 'McDonalds', BUCKETS[0], { basis: 'incident' }))
      .toEqual([{ key: 'client', value: MCDO }, { key: 'bucket', value: BUCKETS[0] }])
    // 'Unknown' is the reports with no site: there is no client to filter to.
    expect(ask(p, 'Unknown', BUCKETS[0])).toBeNull()
    const list = cardList('period', res(), 'week', [], 'incident', 'client')!
    expect(list.rows.find((r) => r.label.startsWith('Unknown'))!.drill).toBeUndefined()
  })

  it('withdraws the residual and the un-filterable bucket in the type and area splits', () => {
    // `__other` is folded in the browser, and `area=Unknown` matches the literal string
    // the SQL coalesced to — neither is a set any filter selects.
    expect(periodBarDrill(periodSeries('type', DATA), '__other', BUCKETS[0], { basis: 'incident' })).toBeNull()
    expect(periodBarDrill(periodSeries('type', DATA), 'Theft', BUCKETS[0], { basis: 'incident' }))
      .toEqual([{ key: 'type', value: 'Theft' }, { key: 'bucket', value: BUCKETS[0] }])
    expect(periodBarDrill(periodSeries('area', DATA), 'Unknown', BUCKETS[0], { basis: 'incident' })).toBeNull()
    expect(periodBarDrill(periodSeries('area', DATA), 'NCR', BUCKETS[0], { basis: 'incident' })).toBeTruthy()
  })

  it('gives every drawn series a colour of its own, in every split', () => {
    // The check that keeps PERIOD_CLIENT_CAP tied to the palette it exists for. Uncapped,
    // the seven-colour palette wrapped (`p[keys.indexOf(k) % p.length]`) and the eighth
    // client drew in the first client's colour — two indistinguishable series in one
    // stacked bar, with nothing on screen saying so. Asserting distinctness rather than
    // the number means raising the cap without adding a colour fails here.
    const crowded = { series_client: BUCKETS.flatMap((bucket) =>
      Array.from({ length: 9 }, (_, i) => ({ bucket, client: `Client ${i}`, client_id: `id-${i}`, n: 9 - i }))) }
    for (const mode of PERIOD_MODES) {
      const p = drawn(undefined, mode, crowded)
      const colors = p.series.map((x) => x.color)
      expect(colors.every(Boolean), `${mode} has a series with no colour`).toBe(true)
      expect(new Set(colors).size, `${mode} draws two series in the same colour`).toBe(colors.length)
    }
    // …and the tail past the cap is one residual, ranked by volume rather than by name.
    const stack = periodSeries('client', { ...DATA, ...crowded })
    expect(stack.keys).toEqual(['Client 0', 'Client 1', 'Client 2', 'Client 3', 'Client 4', 'Client 5', '__other'])
    expect(stack.keys).toHaveLength(PERIOD_CLIENT_CAP + 1)
    expect(stack.value('__other')).toBeNull()
  })

  it('does not offer a zero segment in the drawer either', () => {
    // HealthBarChart withdraws a zero-height bar before it ever asks for an activation,
    // so a clickable zero row would be a route the chart does not have.
    const zeroed = { series_status: DATA.series_status.filter((s) => !(s.bucket === BUCKETS[0] && s.status === 'rejected')) }
    const list = cardList('period', res(zeroed), 'week', [], 'incident', 'status')!
    const row = list.rows.find((r) => r.label === `${STATUS_LABEL.rejected} · ${bucketLabel(BUCKETS[0], 'week')}`)!
    expect(row.n).toBe(0)
    expect(row.drill).toBeUndefined()
    // …while the same slice in a bucket that has one stays clickable.
    expect(list.rows.find((r) => r.label === `${STATUS_LABEL.rejected} · ${bucketLabel(BUCKETS[1], 'week')}`)!.drill).toBeTruthy()
    // for_revision has no rows at all in the fixture, so every one of its segments is out.
    expect(list.rows.filter((r) => r.label.startsWith(STATUS_LABEL.for_revision)).every((r) => !r.drill)).toBe(true)
  })

  it('withdraws a status the page basis cannot express', () => {
    // On the decided basis `parseUirStatsParams` drops `pending`, so the panel would
    // re-parse its own serialized trail into an EMPTY status set and list nothing under a
    // bar the reader had just clicked.
    const p = drawn(() => {}, 'status')
    expect(ask(p, 'pending', BUCKETS[0])).toBeTruthy()
    render(<PeriodChart result={DATA} by="week" basis="decided" mode="status" onModeChange={() => {}}
      showTable={false} onToggleTable={() => {}} onDrill={() => {}} />)
    const decided = last()
    expect(ask(decided, 'pending', BUCKETS[0])).toBeNull()
    expect(ask(decided, 'approved', BUCKETS[0])).toBeTruthy()
  })

  it('asks for the block its split reads, and only that one', () => {
    // The drawer's keys follow the split now — the one card-key list on this page that is
    // not fixed. Reading a block the panel did not request is `undefined` off an object
    // the type system calls complete (the partial-payload contract).
    for (const mode of PERIOD_MODES) {
      const keys = uirKeysForCard('period', [], mode)
      expect(keys, mode).toContain(UIR_PERIOD_MODE_KEYS[mode][0])
      for (const other of PERIOD_MODES) {
        if (other === mode || UIR_PERIOD_MODE_KEYS[mode].includes(UIR_PERIOD_MODE_KEYS[other][0])) continue
        expect(keys, `${mode} over-fetches ${other}`).not.toContain(UIR_PERIOD_MODE_KEYS[other][0])
      }
    }
    // The default arm and the literal the key guard reads are the same list.
    expect(UIR_PERIOD_MODE_KEYS[DEFAULT_PERIOD_MODE]).toEqual(UIR_KEYS_BY_CARD.period)
  })
})

describe('the split param', () => {
  it('is `split`, and anything else reads as the default', () => {
    // The dashboard writes and reads the param through this constant, and the CI page's
    // twin uses the same spelling — a shared link that names one page's split should not
    // mean something else on the other. Pinned here so a rename is a deliberate act.
    expect(PERIOD_MODE_PARAM).toBe('split')
    for (const m of PERIOD_MODES) expect(parsePeriodMode(m)).toBe(m)
    for (const junk of [null, undefined, '', 'stage', 'Client', 'status ']) {
      expect(parsePeriodMode(junk)).toBe(DEFAULT_PERIOD_MODE)
    }
  })
})
