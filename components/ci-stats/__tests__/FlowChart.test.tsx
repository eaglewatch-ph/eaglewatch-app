// components/ci-stats/__tests__/FlowChart.test.tsx
/** @vitest-environment jsdom */
//
// The card half of "the chart bars and the drawer rows cannot drift apart", on the CI
// side. The chart itself is exercised in
// components/dashboard/charts/__tests__/HealthBarChart.activate.test.tsx; here the two
// chart modules are replaced by recorders so the ACTIVATION the card hands the bar chart —
// which marks are controls, and the trail each one opens — can be compared, bar for bar,
// with the list `CiDetailPanel` renders for the same card. Both read
// lib/ci-stats/flow-bars; this is the test that fails if one of them stops.
//
// Twin of components/uir-stats/__tests__/WaterfallCard.test.tsx.
import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import type { CiStatsForViewerShape } from '@/lib/ci-stats/viewer-projection'
import { FLOW_SERIES, FLOW_BAR_KEYS, flowBarDrill } from '@/lib/ci-stats/flow-bars'
import { FIXTURE } from '@/lib/ci-stats/__fixtures__/result'
import { bucketLabel } from '@/lib/uir-stats/series'

type Activate = (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) =>
  { announce: string; onSelect: () => void } | null
type BarProps = { rows: HealthBarChartRow[]; series: { dataKey: string; label: string }[]; barActivate?: Activate }

const seen: BarProps[] = []
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({
  HealthBarChart: (p: BarProps) => { seen.push(p); return null },
}))
const lineSeen: { rows: HealthBarChartRow[]; series: { dataKey: string }[] }[] = []
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({
  HealthLineChart: (p: { rows: HealthBarChartRow[]; series: { dataKey: string }[] }) => { lineSeen.push(p); return null },
}))

const { FlowChart } = await import('../FlowChart')
const { cardList } = await import('../CiDetailPanel')

const FLOW = [
  { bucket: '2026-08-10', new: 6, resolved: 2, open_at_end: 40 },
  { bucket: '2026-08-17', new: 8, resolved: 5, open_at_end: 43 },
  { bucket: '2026-08-24', new: 0, resolved: 3, open_at_end: 40 },
]
const res = (): CiStatsForViewerShape => ({ ...FIXTURE, resolution: { ...FIXTURE.resolution, flow: FLOW } }) as CiStatsForViewerShape

function draw(props: Partial<Parameters<typeof FlowChart>[0]> = {}) {
  seen.length = 0
  lineSeen.length = 0
  render(<FlowChart flow={FLOW} by="week" showTable={false} onToggleTable={() => {}} {...props} />)
  return seen[seen.length - 1]
}

/** Ask the recorded activation what one bar offers, the way recharts would. */
function ask(p: BarProps, dataKey: string, bucket: string) {
  const row = p.rows.find((r) => r.bucket === bucket)!
  return p.barActivate?.({ dataKey, category: String(row.label), value: Number(row[dataKey]), row }) ?? null
}

describe('FlowChart', () => {
  it('draws only the two bar series — the stock is the line', () => {
    const p = draw({ onDrill: vi.fn() })
    expect(p.series.map((s) => s.dataKey)).toEqual([...FLOW_BAR_KEYS])
    expect(p.series.map((s) => s.label)).toEqual(['New', 'Resolved'])
    expect(lineSeen[lineSeen.length - 1].series.map((s) => s.dataKey)).toEqual(['open'])
  })

  it('offers nothing at all when the card was given no onDrill', () => {
    expect(draw().barActivate).toBeUndefined()
  })

  it('names each control with its own figure, not just the axis label', () => {
    const p = draw({ onDrill: vi.fn() })
    expect(ask(p, 'new', '2026-08-17')?.announce).toBe('New in 17 Aug, 8 CIs. Open the list.')
    expect(ask(p, 'resolved', '2026-08-10')?.announce).toBe('Resolved in 10 Aug, 2 CIs. Open the list.')
  })

  it('carries the raw bucket, not just its label — a label is not an identity', () => {
    const p = draw({ onDrill: vi.fn() })
    expect(p.rows.map((r) => r.bucket)).toEqual(FLOW.map((f) => f.bucket))
  })

  it('opens the same trail the drawer row for that bar opens', () => {
    const onDrill = vi.fn()
    const p = draw({ onDrill })
    // The drawer at level 0 — the level the dashboard chart is always at.
    const list = cardList('flow', res(), 'week', 'incident', [])!
    for (const key of FLOW_BAR_KEYS) {
      const label = FLOW_SERIES.find((s) => s.key === key)!.label
      for (const f of FLOW) {
        const act = ask(p, key, f.bucket)
        const expected = flowBarDrill(key, f.bucket)
        expect(act, `${key} ${f.bucket} offers no control`).toBeTruthy()
        onDrill.mockClear()
        act!.onSelect()
        expect(onDrill).toHaveBeenCalledWith('flow', expected)
        // …and that is what the drawer row carries too.
        const row = list.rows.find((r) => r.label.startsWith(`${label} · `) && r.label.endsWith(bucketLabel(f.bucket, 'week')))
        expect(row, `drawer has no ${key} row for ${f.bucket}`).toBeTruthy()
        expect(row!.drill).toEqual(expected)
        expect(row!.n).toBe(FLOW_SERIES.find((s) => s.key === key)!.pick(f))
      }
    }
  })

  it("does not offer the line's series as a bar — the drawer row is its route", () => {
    const p = draw({ onDrill: vi.fn() })
    expect(ask(p, 'open', '2026-08-17')).toBeNull()
    // …but the drawer still lists it, and it still drills.
    const list = cardList('flow', res(), 'week', 'incident', [])!
    const row = list.rows.find((r) => r.label.startsWith('Open at end · '))
    expect(row?.drill).toEqual([{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-08-10' }])
  })

  it('says in the sr-only summary which marks are controls and which are not', () => {
    const { container } = render(<FlowChart flow={FLOW} by="week" showTable={false} onToggleTable={() => {}} onDrill={vi.fn()} />)
    const text = container.textContent ?? ''
    expect(text).toContain('14 new, 10 resolved')
    expect(text).toContain('40 open at the end of the last period')
    expect(text).toContain('the open-at-end line is not a control')
  })

  it('drops the claim about controls when the bars are not controls', () => {
    const { container } = render(<FlowChart flow={FLOW} by="week" showTable={false} onToggleTable={() => {}} />)
    expect(container.textContent ?? '').not.toContain('not a control')
  })
})

