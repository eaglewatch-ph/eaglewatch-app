// components/uir-stats/__tests__/WaterfallCard.test.tsx
/** @vitest-environment jsdom */
//
// The card half of "the chart bars and the drawer rows cannot drift apart". The chart
// itself is exercised in charts/__tests__/Waterfall.test.tsx; here the chart module is
// replaced by a recorder so the ROWS the card hands it — which bars are controls, and the
// trail each one opens — can be compared, bar for bar, with the list `DetailPanel`
// renders for the same card. Both read lib/uir-stats/waterfall-bars; this is the test
// that fails if one of them stops.
import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { WaterfallRow } from '../charts/Waterfall'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { Drill } from '@/lib/uir-stats/view'
import { WATERFALL_BAR_DRILL, waterfallBarDrill, type WaterfallBarId } from '@/lib/uir-stats/waterfall-bars'

const seen: WaterfallRow[][] = []
vi.mock('../charts/Waterfall', () => ({
  Waterfall: (p: { rows: WaterfallRow[] }) => { seen.push(p.rows); return null },
}))

const { WaterfallCard } = await import('../WaterfallCard')
const { cardList } = await import('../DetailPanel')

const W = { opening: 120, new: 80, approved: 50, rejected: 10, closing: 140, other: 0 }
const res = (over: Partial<typeof W> = {}): UirStatsResult =>
  ({ backlog: { waterfall: { ...W, ...over }, per_day: [] } }) as unknown as UirStatsResult

function draw(props: Partial<Parameters<typeof WaterfallCard>[0]> = {}) {
  seen.length = 0
  render(<WaterfallCard result={res()} statusFiltered={false} showTable={false} onToggleTable={() => {}} {...props} />)
  return seen[seen.length - 1]
}

/** The chart's bar order, and the id each label stands for. */
const AS_ID: Record<string, WaterfallBarId> = {
  Opening: 'opening', Filed: 'filed', Approved: 'approved', Rejected: 'rejected', Other: 'other', Closing: 'closing',
}
/** The drawer's label for the same bar. */
const DRAWER_LABEL: Record<WaterfallBarId, string> = {
  opening: 'Opening backlog', filed: 'Filed in period', approved: 'Approved',
  rejected: 'Rejected', other: 'Left pending without a decision', closing: 'Closing backlog',
}

describe('WaterfallCard', () => {
  it('makes exactly the three movement bars controls, and only when it can drill', () => {
    expect(draw().filter((r) => r.activate).map((r) => r.label)).toEqual([])
    expect(draw({ onDrill: vi.fn() }).filter((r) => r.activate).map((r) => r.label)).toEqual(['Filed', 'Approved', 'Rejected'])
  })

  it('names each control with its own figure, not just the axis label', () => {
    const rows = draw({ onDrill: vi.fn() })
    expect(rows.find((r) => r.label === 'Filed')?.activate?.announce).toBe('Filed in period, 80 UIRs. Open the list.')
    expect(rows.find((r) => r.label === 'Approved')?.activate?.announce).toBe('Approved, 50 UIRs. Open the list.')
  })

  it('opens the same trail the drawer row for that bar opens', () => {
    const onDrill = vi.fn()
    const rows = draw({ onDrill })
    // The drawer at level 0 — the level the dashboard chart is always at.
    const list = cardList('waterfall', res(), 'day', [])!
    for (const row of rows) {
      const id = AS_ID[row.label]
      const drawerRow = list.rows.find((r) => r.label === DRAWER_LABEL[id])
      expect(drawerRow, `drawer has no row for ${id}`).toBeTruthy()
      if (!row.activate) {
        expect(drawerRow!.drill, `${id} drills in the drawer but not in the chart`).toBeUndefined()
        continue
      }
      onDrill.mockClear()
      row.activate.onSelect()
      expect(onDrill).toHaveBeenCalledWith('waterfall', WATERFALL_BAR_DRILL[id])
      // …and that is what the drawer row carries too.
      expect(drawerRow!.drill).toEqual(WATERFALL_BAR_DRILL[id])
    }
  })

  it('keeps the unaccounted bar a plain residual when it appears', () => {
    const onDrill = vi.fn()
    seen.length = 0
    render(<WaterfallCard result={res({ other: -7 })} statusFiltered={false} showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    const other = seen[seen.length - 1].find((r) => r.label === 'Other')
    expect(other).toBeTruthy()
    expect(other!.activate).toBeUndefined()
  })
})

describe('waterfallBarDrill', () => {
  it('withdraws all three movement bars once any one of them is in the trail', () => {
    // seriesDrillHit resolves the FIRST match in trail order, so offering a second
    // movement bar under the first would answer the wrong basis.
    for (const taken of [[{ key: 'bar', value: 'filed' }], [{ key: 'status', value: 'approved' }]] as Drill[][]) {
      for (const id of ['filed', 'approved', 'rejected'] as WaterfallBarId[]) {
        expect(waterfallBarDrill(id, taken)).toBeNull()
      }
    }
  })

  it('leaves the movement bars offered under an unrelated drill step', () => {
    expect(waterfallBarDrill('filed', [{ key: 'det', value: 'd1' }])).toEqual(WATERFALL_BAR_DRILL.filed)
  })

  it('never offers a stock or the residual', () => {
    for (const id of ['opening', 'closing', 'other'] as WaterfallBarId[]) expect(waterfallBarDrill(id)).toBeNull()
  })
})
