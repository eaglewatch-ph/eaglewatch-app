/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { CalendarHeatmap } from '../CalendarHeatmap'
import { HeatmapGrid } from '../HeatmapGrid'
import { DowCard } from '../DowCard'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const base = {
  kpis: { total: 17 },
  daily: [
    { day: '2026-08-31', n: 4, gd: 2, avg7: 4 }, { day: '2026-09-01', n: 0, gd: 2, avg7: 2 }, { day: '2026-09-02', n: 13, gd: 2, avg7: 5.7 },
  ],
  markers: { go_lives: [] },
  hour_dow: [{ dow: 6, hour: 20, n: 10 }, { dow: 6, hour: 21, n: 5 }, { dow: 1, hour: 3, n: 2 }],
  dow: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ dow: d, n: d === 6 ? 15 : d === 1 ? 2 : 0, guard_days: 10 })),
} as unknown as UirStatsResult
const noop = () => {}

describe('CalendarHeatmap', () => {
  it('renders one button per day and drills on click', () => {
    const onDrill = vi.fn()
    render(<CalendarHeatmap result={base} showTable={false} onToggleTable={noop} onDrill={onDrill} />)
    fireEvent.click(screen.getByRole('button', { name: /^2 Sep/ }))
    expect(onDrill).toHaveBeenCalledWith('calendar', [{ key: 'day', value: '2026-09-02' }])
    expect(screen.getByRole('button', { name: /^1 Sep/ }).getAttribute('aria-label')).toMatch(/0 UIRs/)
  })

  // The scale is "UIRs per guard-day". A day with UIRs and NO guard-days has no
  // rate at all, and used to be painted at the top of the ramp — the darkest
  // square on the grid — so an unknown rate read as the single worst day.
  it('paints a day with no guard-days off the blue ramp, not at its maximum', () => {
    const noGd = {
      ...base,
      daily: [
        { day: '2026-09-01', n: 1, gd: 10, avg7: 1 },   // 0.1/gd — the quiet one
        { day: '2026-09-02', n: 20, gd: 10, avg7: 2 },  // 2.0/gd — the real maximum
        { day: '2026-09-03', n: 3, gd: 0, avg7: 1 },    // rate unavailable
      ],
    } as unknown as UirStatsResult
    render(<CalendarHeatmap result={noGd} showTable={false} onToggleTable={noop} onDrill={noop} />)
    const bg = (d: RegExp) => (screen.getByRole('button', { name: d }).style.background)
    expect(bg(/^2 Sep/)).toMatch(/rgba\(37, 99, 235/)
    // Not on the blue ramp at all, and in particular not the darkest square.
    expect(bg(/^3 Sep/)).not.toMatch(/rgba\(37, 99, 235/)
    expect(bg(/^3 Sep/)).not.toBe(bg(/^2 Sep/))
    // …and it SAYS so, rather than leaving a screen-reader user with a bare count.
    expect(screen.getByRole('button', { name: /^3 Sep/ }).getAttribute('aria-label'))
      .toMatch(/no guard-days recorded, so the rate is not available/)
  })
})

describe('HeatmapGrid', () => {
  it('drills to dow + hour and names the peak window', () => {
    const onDrill = vi.fn()
    render(<HeatmapGrid result={base} showTable={false} onToggleTable={noop} onDrill={onDrill} />)
    fireEvent.click(screen.getAllByRole('button', { name: /Saturday 8–9 pm: 10 UIRs/ })[0])
    expect(onDrill).toHaveBeenCalledWith('hour-dow', [{ key: 'dow', value: '6' }, { key: 'hour', value: '20' }])
    expect(screen.getByText(/88% of UIRs land between 6–10 pm/)).toBeTruthy()
  })
})

describe('DowCard', () => {
  it('shows seven weekday bars and drills on click', () => {
    const onDrill = vi.fn()
    render(<DowCard result={base} showTable={false} onToggleTable={noop} onDrill={onDrill} />)
    fireEvent.click(screen.getByRole('button', { name: /Saturday/ }))
    expect(onDrill).toHaveBeenCalledWith('dow', [{ key: 'dow', value: '6' }])
  })
})
