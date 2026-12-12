// components/ci-stats/__tests__/PeriodCards.test.tsx
/** @vitest-environment jsdom */
//
// "The chart bars and the drawer rows cannot drift apart", for the three period cards.
// The two chart modules are replaced by recorders so the ACTIVATION each card hands the
// bar chart — which marks are controls, what each one announces, and the trail it opens —
// can be compared with the list `CiDetailPanel` builds for the same card. Both read
// lib/ci-stats/period-bars; this is the test that fails if one of them stops.
//
// Twin of FlowChart.test.tsx (CI flow) and uir-stats/__tests__/WaterfallCard.test.tsx.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import type { HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import type { CiStatsForViewerShape } from '@/lib/ci-stats/viewer-projection'
import { CCTV_PERIOD_SERIES, cctvPeriodBarDrill, effortBarDrill, periodBarDrill, periodSeries, PERIOD_MODES, DEFAULT_PERIOD_MODE, type PeriodMode } from '@/lib/ci-stats/period-bars'
import { ciKeysForCard, CI_PERIOD_MODE_KEYS, CI_KEYS_BY_CARD } from '@/lib/ci-stats/keys'
import { STAGE_LABEL } from '@/lib/ci-stats/format'
import { FIXTURE } from '@/lib/ci-stats/__fixtures__/result'
import { bucketLabel } from '@/lib/uir-stats/series'

type Activate = (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) =>
  { announce: string; onSelect: () => void; hit?: 'column' | 'mark' } | null
type BarProps = { rows: HealthBarChartRow[]; series: { dataKey: string; label: string; color?: string }[]; stacked?: boolean; barActivate?: Activate }

const seen: BarProps[] = []
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({
  HealthBarChart: (p: BarProps) => { seen.push(p); return null },
}))

const { CctvByPeriod } = await import('../CctvByPeriod')
const { CiPeriodChart } = await import('../CiPeriodChart')
const { EffortCard } = await import('../EffortCard')
const { cardList, payloadForCard: payloadForCardSync } = await import('../CiDetailPanel')

const BUCKETS = ['2026-08-10', '2026-08-17', '2026-08-24']
const MCDO = '68b884c5-3658-43e8-b386-bbe68c14022e'
const CCTV = [
  { bucket: BUCKETS[0], requested: 9, given: 4 },
  { bucket: BUCKETS[1], requested: 2, given: 0 },
  { bucket: BUCKETS[2], requested: 5, given: 5 },
]
const EFFORT_PERIODS = [
  { bucket: BUCKETS[0], hours: 12.5 },
  { bucket: BUCKETS[1], hours: 3 },
  { bucket: BUCKETS[2], hours: 47.5 },
]
const STAGE_SERIES = BUCKETS.flatMap((bucket) => [
  { bucket, stage: 'open' as const, n: 4 },
  { bucket, stage: 'resolved' as const, n: 2 },
  { bucket, stage: 'emailed' as const, n: 1 },
])

const res = (over: Partial<CiStatsForViewerShape>): CiStatsForViewerShape =>
  ({ ...FIXTURE, ...over } as CiStatsForViewerShape)

/** Ask a recorded activation what one bar offers, the way recharts would. */
function ask(p: BarProps, dataKey: string, bucket: string) {
  const row = p.rows.find((r) => r.bucket === bucket)!
  return p.barActivate?.({ dataKey, category: String(row.label), value: Number(row[dataKey]), row }) ?? null
}
const last = () => seen[seen.length - 1]

beforeEach(() => { seen.length = 0 })

/* ------------------------------------------------------------------- cctv ---------- */

describe('CctvByPeriod — bars and drawer rows open the same trail', () => {
  const drawn = (onDrill?: (c: string, d: unknown) => void) => {
    render(<CctvByPeriod rows={CCTV} byType={[]} by="week" showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    return last()
  }

  it('draws both series and leaves the bars static with no onDrill', () => {
    const p = drawn()
    expect(p.series.map((s) => s.dataKey)).toEqual(['requested', 'given'])
    expect(p.barActivate).toBeUndefined()
  })

  it('opens, for every bar, exactly the trail the drawer row for that series and period carries', () => {
    const p = drawn(() => {})
    const list = cardList('cctv_period', res({ cctv: { ...FIXTURE.cctv, by_period: CCTV } }), 'week', 'incident', [])!
    expect(list.rows).toHaveLength(CCTV_PERIOD_SERIES.length * CCTV.length)
    let checked = 0
    for (const s of CCTV_PERIOD_SERIES) {
      for (const b of CCTV) {
        const row = list.rows.find((r) => r.label === `${s.label} · ${bucketLabel(b.bucket, 'week')}`)!
        expect(row, `${s.key} ${b.bucket} has no drawer row`).toBeTruthy()
        // The row's figure IS the bar's figure — the same `pick`, not a re-derivation.
        expect(row.n).toBe(s.pick(b))
        const act = ask(p, s.key, b.bucket)
        // A zero bar is withdrawn by HealthBarChart itself (it is drawn at zero height),
        // so the chart still offers it here; what matters is that when it IS offered the
        // trail is the row's trail.
        expect(act, `${s.key} ${b.bucket} is not a control`).toBeTruthy()
        expect(row.drill).toEqual(cctvPeriodBarDrill(s.key, b.bucket))
        checked++
      }
    }
    expect(checked).toBe(6)
  })

  it('announces the series, the period and the bar figure', () => {
    const p = drawn(() => {})
    expect(ask(p, 'requested', BUCKETS[0])!.announce)
      .toBe(`Requested in ${bucketLabel(BUCKETS[0], 'week')}, 9 CIs. Open the list.`)
  })

  it('opens the card with the trail when a bar is selected', () => {
    const onDrill = vi.fn()
    const p = drawn(onDrill)
    ask(p, 'given', BUCKETS[2])!.onSelect()
    expect(onDrill).toHaveBeenCalledWith('cctv_period', [{ key: 'cctv', value: 'given' }, { key: 'bucket', value: BUCKETS[2] }])
  })

  it('narrows to the period alone once a series is pinned, and withdraws the other series', () => {
    const trail = [{ key: 'cctv' as const, value: 'requested' }]
    const list = cardList('cctv_period', res({ cctv: { ...FIXTURE.cctv, by_period: CCTV } }), 'week', 'incident', trail)!
    expect(list.columns).toEqual(['Period', 'Requested'])
    expect(list.rows.map((r) => r.n)).toEqual([9, 2, 5])
    expect(list.rows[0].drill).toEqual([{ key: 'bucket', value: BUCKETS[0] }])
  })
})

/* ----------------------------------------------------------------- period ---------- */

describe('CiPeriodChart — every stacked segment is its own control', () => {
  const RISK_SERIES = BUCKETS.flatMap((bucket) => [
    { bucket, risk: 'red' as const, n: 3 },
    { bucket, risk: 'green' as const, n: 2 },
  ])
  const CLIENT_SERIES = BUCKETS.flatMap((bucket) => [
    { bucket, client: 'McDonalds', client_id: MCDO, n: 5 },
    { bucket, client: 'Unknown', client_id: null, n: 1 },
  ])
  const data = {
    series_stage: STAGE_SERIES, series_risk: RISK_SERIES, series_type: [], series_area: [],
    series_client: CLIENT_SERIES, type_totals: FIXTURE.type_totals,
  }
  const drawn = (onDrill?: (c: string, d: unknown) => void, mode: PeriodMode = 'stage') => {
    render(<CiPeriodChart data={data} by="week" basis="incident" mode={mode} onModeChange={() => {}} showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    return last()
  }

  it('is stacked, and static without onDrill', () => {
    const p = drawn()
    expect(p.stacked).toBe(true)
    expect(p.barActivate).toBeUndefined()
  })

  it('takes its hit area from the MARK, never the column', () => {
    // Every segment of a stacked band is handed the same full-height `background`, so a
    // column hit would pile three hit areas on one another: the topmost swallows every
    // click and the two beneath become tab stops answering someone else's question.
    const p = drawn(() => {})
    for (const stage of ['open', 'resolved', 'emailed']) {
      expect(ask(p, stage, BUCKETS[1])!.hit).toBe('mark')
    }
  })

  it('drills the segment stage AND the period, matching the mapping', () => {
    const onDrill = vi.fn()
    const p = drawn(onDrill)
    ask(p, 'resolved', BUCKETS[1])!.onSelect()
    expect(onDrill).toHaveBeenCalledWith('period', periodBarDrill(periodSeries('stage', data), 'resolved', BUCKETS[1], { basis: 'incident' }))
    expect(onDrill).toHaveBeenCalledWith('period', [{ key: 'stage', value: 'resolved' }, { key: 'bucket', value: BUCKETS[1] }])
  })

  it('opens, for every segment, exactly the trail the drawer row for that slice and period carries', () => {
    // The gap this closed: the drawer's rows were bare PERIODS while a segment drilled
    // `[{slice}, {bucket}]`, because the split was local state the panel could not see.
    // Both now read `periodSeries` through the `split` URL param, so the two agree
    // segment for row — which is what this asserts, for every mode that has data.
    for (const mode of ['stage', 'risk', 'client'] as PeriodMode[]) {
      const p = drawn(() => {}, mode)
      const stack = periodSeries(mode, data)
      const list = cardList('period', res(data), 'week', 'incident', [], mode)!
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
    const level0 = cardList('period', res(data), 'week', 'incident', [], 'risk')!
    expect(level0.columns).toEqual(['Risk code and period', 'CIs'])
    const pinned = cardList('period', res(data), 'week', 'incident', [{ key: 'risk', value: 'red' }], 'risk')!
    expect(pinned.columns).toEqual(['Period', 'Code Red'])
    expect(pinned.rows.map((r) => r.n)).toEqual(BUCKETS.map(() => 3))
    // A second click on the same key is withdrawn (it would be a no-op that grows the
    // breadcrumb), so the row under a pinned slice drills the period alone — which is the
    // day-level second step #1125 established.
    expect(pinned.rows[0].drill).toEqual([{ key: 'bucket', value: BUCKETS[0] }])
  })

  it('drills a client segment by uuid, and leaves the unattributed stack alone', () => {
    const p = drawn(() => {}, 'client')
    expect(ask(p, 'McDonalds', BUCKETS[0])!.onSelect).toBeTypeOf('function')
    expect(periodBarDrill(periodSeries('client', data), 'McDonalds', BUCKETS[0], { basis: 'incident' }))
      .toEqual([{ key: 'client', value: MCDO }, { key: 'bucket', value: BUCKETS[0] }])
    // 'Unknown' is the incidents with no site: there is no client to filter to.
    expect(ask(p, 'Unknown', BUCKETS[0])).toBeNull()
    const list = cardList('period', res(data), 'week', 'incident', [], 'client')!
    expect(list.rows.find((r) => r.label.startsWith('Unknown'))!.drill).toBeUndefined()
  })

  it('gives every drawn series a colour of its own, in every split', () => {
    // #1149's defect, and the check that keeps PERIOD_CLIENT_CAP tied to the palette it
    // exists for: uncapped, the seven-colour palette wrapped and the eighth client drew
    // in the first client's colour — two indistinguishable series in one stacked bar,
    // with nothing on screen saying so. Asserting distinctness rather than the number
    // means raising the cap without adding a colour fails here.
    const crowded = { ...data, series_client: BUCKETS.flatMap((bucket) =>
      Array.from({ length: 9 }, (_, i) => ({ bucket, client: 'Client ' + i, client_id: 'id-' + i, n: 9 - i }))) }
    for (const mode of PERIOD_MODES) {
      render(<CiPeriodChart data={crowded} by="week" basis="incident" mode={mode} onModeChange={() => {}} showTable={false} onToggleTable={() => {}} />)
      const p = last()
      const colors = p.series.map((x) => x.color)
      expect(colors.every(Boolean), mode + ' has a series with no colour').toBe(true)
      expect(new Set(colors).size, mode + ' draws two series in the same colour').toBe(colors.length)
    }
  })

  it('does not offer a zero segment in the drawer either', () => {
    // HealthBarChart withdraws a zero-height bar before it ever asks for an activation,
    // so a clickable zero row would be a route the chart does not have.
    const zeroed = { ...data, series_stage: STAGE_SERIES.filter((s) => !(s.bucket === BUCKETS[0] && s.stage === 'emailed')) }
    const list = cardList('period', res(zeroed), 'week', 'incident', [], 'stage')!
    const row = list.rows.find((r) => r.label === `${STAGE_LABEL.emailed} · ${bucketLabel(BUCKETS[0], 'week')}`)!
    expect(row.n).toBe(0)
    expect(row.drill).toBeUndefined()
    // …while the same slice in a bucket that has one stays clickable.
    expect(list.rows.find((r) => r.label === `${STAGE_LABEL.emailed} · ${bucketLabel(BUCKETS[1], 'week')}`)!.drill).toBeTruthy()
  })

  it('withdraws a stage the page basis cannot express', () => {
    render(<CiPeriodChart data={data} by="week" basis="emailed" mode="stage" onModeChange={() => {}} showTable={false} onToggleTable={() => {}} onDrill={() => {}} />)
    const p = last()
    expect(ask(p, 'open', BUCKETS[0])).toBeNull()
    expect(ask(p, 'emailed', BUCKETS[0])).toBeTruthy()
  })

  it('asks for the block its split reads, and only that one', () => {
    // The drawer's keys follow the split now — the one card-key list on this page that is
    // not fixed. Reading a block the panel did not request is `undefined` off an object
    // the type system calls complete (the partial-payload contract).
    for (const mode of PERIOD_MODES) {
      const keys = ciKeysForCard('period', mode)
      expect(keys, mode).toContain(CI_PERIOD_MODE_KEYS[mode][0])
      for (const other of PERIOD_MODES) {
        if (other === mode || CI_PERIOD_MODE_KEYS[mode].includes(CI_PERIOD_MODE_KEYS[other][0])) continue
        expect(keys, `${mode} over-fetches ${other}`).not.toContain(CI_PERIOD_MODE_KEYS[other][0])
      }
    }
    // The default arm and the literal the key guard reads are the same list.
    expect(CI_PERIOD_MODE_KEYS[DEFAULT_PERIOD_MODE]).toEqual(CI_KEYS_BY_CARD.period)
  })
})

/* ----------------------------------------------------------------- effort ---------- */

describe('EffortCard — the one card whose bar is not a count', () => {
  const effort = { ...FIXTURE.effort, hours_total: 63, by_period: EFFORT_PERIODS }
  const drawn = (onDrill?: (c: string, d: unknown) => void) => {
    render(<EffortCard effort={effort} by="week" showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    return last()
  }

  it('is static without onDrill', () => {
    expect(drawn().barActivate).toBeUndefined()
  })

  it('opens the same bucket the drawer row drills, and states hours in both places', () => {
    const p = drawn(() => {})
    const list = cardList('effort', res({ effort }), 'week', 'incident', [])!
    expect(list.columns).toEqual(['Period', 'Hours'])
    for (const b of EFFORT_PERIODS) {
      const row = list.rows.find((r) => r.label === bucketLabel(b.bucket, 'week'))!
      expect(row.n).toBe(b.hours)
      expect(row.drill).toEqual(effortBarDrill(b.bucket))
      expect(ask(p, 'hours', b.bucket)!.announce).toContain(`${b.hours.toFixed(1)} hours claimed`)
    }
  })

  it('shares against the hours listed, not the cohort row count', () => {
    // 47.5 hours over 23 incidents is not 207%. The list carries its own denominator.
    const list = cardList('effort', res({ effort }), 'week', 'incident', [])!
    expect(list.total).toBe(63)
    expect(list.fmt!(47.5)).toBe('47.5')
  })
})

/* -------------------------------------------------- the partial-payload gap ---------- */

describe('payloadForCard — a card is never rendered from another card\'s payload', () => {
  it('returns the payload only when it was fetched for this card', async () => {
    const { payloadForCard } = await import('../CiDetailPanel')
    const forEffort = { card: 'effort', mode: DEFAULT_PERIOD_MODE, data: { marker: 1 } }
    expect(payloadForCard('effort', forEffort)).toEqual({ marker: 1 })
    expect(payloadForCard('cctv_period', forEffort)).toBeNull()
    expect(payloadForCard('effort', null)).toBeNull()
    expect(payloadForCard(null, forEffort)).toBeNull()
  })

  it('is load-bearing: the period cards no longer read one shared block', () => {
    // Until they were split, `period`, `cctv_period` and `effort` all read `series_stage`,
    // so rendering one card's list from another's payload happened to work. Each now reads
    // its own block, and the panel only ever fetches the keys of the card it is opening —
    // so the guard above is the only thing between them. Measured in the browser: without
    // it, opening the effort card straight after the CCTV card threw "Cannot read
    // properties of undefined (reading 'by_period')" into the panel's CardBoundary.
    const cctvOnly = res({ cctv: { ...FIXTURE.cctv, by_period: CCTV } })
    // `effort` is present on the FIXTURE, so strip it the way a partial response would.
    const stripped = { ...cctvOnly, effort: undefined } as unknown as CiStatsForViewerShape
    expect(() => cardList('effort', stripped, 'week', 'incident', [])).toThrow()
    expect(payloadForCardSync('effort', { card: 'cctv_period', mode: DEFAULT_PERIOD_MODE, data: stripped })).toBeNull()
  })

  it('withholds a period payload fetched under a different split', () => {
    // The same gap one axis over: the period card's keys follow the split, so a payload
    // fetched under `stage` is missing the block a `risk` list reads even though the CARD
    // has not changed — and there is always one render between the split changing and the
    // refetch effect clearing the result.
    const stageOnly = { ...res({ series_stage: STAGE_SERIES }), series_risk: undefined } as unknown as CiStatsForViewerShape
    const fetched = { card: 'period', mode: 'stage' as PeriodMode, data: stageOnly }
    expect(() => cardList('period', stageOnly, 'week', 'incident', [], 'risk')).toThrow()
    expect(payloadForCardSync('period', fetched, 'risk')).toBeNull()
    expect(payloadForCardSync('period', fetched, 'stage')).toBe(stageOnly)
    // Every other card has one key list, so the split must not withhold their payloads.
    expect(payloadForCardSync('effort', { card: 'effort', mode: 'stage' as PeriodMode, data: stageOnly }, 'risk')).toBe(stageOnly)
  })
})
