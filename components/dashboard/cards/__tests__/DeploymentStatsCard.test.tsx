// @vitest-environment jsdom
// F4 (weekly-import work): the card prints movement sums through the estimate-aware formatter, so a figure that
// includes import estimates reads "≈" and the card says why; exact figures look exactly as before.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'

const loadStats = vi.hoisted(() => vi.fn())
const loadManualCoverage = vi.hoisted(() => vi.fn())
const loadImportState = vi.hoisted(() => vi.fn())
vi.mock('@/lib/deployment-stats/load', () => ({ loadStats, loadImportState, loadManualCoverage }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))
vi.mock('@/components/dashboard/CardShell', () => ({
  CardShell: ({ heroNum, heroCaption, subtitle, severity, children }: { heroNum?: number | string; heroCaption?: string; subtitle?: string; severity?: string; children: React.ReactNode }) => (
    <section>
      <div data-testid="hero" data-severity={severity}>{heroNum}</div>
      <div data-testid="hero-caption">{heroCaption}</div>
      <div data-testid="subtitle">{subtitle}</div>
      {children}
    </section>
  ),
}))

import { DeploymentStatsCard } from '../DeploymentStatsCard'

function row(day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow {
  return { day, metric_key, dim, value, estimated, source: 'app' }
}

async function renderCard(rows: StatRow[], importState: ImportStateRow[] = []) {
  loadStats.mockResolvedValue(rows)
  loadImportState.mockResolvedValue(importState)
  loadManualCoverage.mockResolvedValue({ rows: [], failed: false })
  render(await DeploymentStatsCard())
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DeploymentStatsCard', () => {
  it('loads the 14 days ending yesterday, never today', async () => {
    await renderCard([])
    expect(loadStats).toHaveBeenCalledTimes(1)
    expect(loadStats.mock.calls[0][0]).toMatchObject({ from: '2026-10-06', to: '2026-10-19' }) // today is 2026-10-20
  })

  it('leaves a row dated today out of the figures', async () => {
    await renderCard([
      row('2026-10-19', 'resigned', 'total', 2),
      row('2026-10-20', 'resigned', 'total', 7),
      row('2026-10-18', 'movement_in', 'total', 5),
      row('2026-10-20', 'movement_in', 'total', 100),
      row('2026-10-20', 'movement_out', 'total', 100),
    ])
    expect(screen.getByTestId('hero').textContent).toBe('2')
    expect(screen.getByText(/In 5 · Out — — 14 days to yesterday/)).toBeTruthy()
  })

  it('shows exact movement sums exactly and adds no estimate note', async () => {
    await renderCard([
      row('2026-10-19', 'resigned', 'total', 2),
      row('2026-10-10', 'movement_in', 'total', 12),
      row('2026-10-12', 'movement_out', 'total', 9),
    ])
    expect(screen.getByTestId('hero').textContent).toBe('2')
    expect(screen.getByText(/In 12 · Out 9 — 14 days to yesterday/)).toBeTruthy()
    expect(screen.queryByText(/estimated/)).toBeNull()
  })

  it('shows ≈ on a sum that includes weekly-import estimates, with the plain-English reason', async () => {
    await renderCard([
      row('2026-10-19', 'resigned', 'total', 0),
      row('2026-10-10', 'movement_in', 'total', 6.75, 6.75),
      row('2026-10-12', 'movement_out', 'total', 9),
    ])
    expect(screen.getByText(/In ≈6.8 · Out 9 — 14 days to yesterday/)).toBeTruthy()
    expect(screen.getByText('≈ estimated from the roster import')).toBeTruthy()
    // the whole line carries the same wording as a tooltip
    expect(screen.getByText(/In ≈6.8/).closest('p')?.getAttribute('title')).toBe('≈ estimated from the roster import')
  })

  it('loads the import state for the same 14 days, and an old schema (no state) leaves the card as it was', async () => {
    await renderCard([row('2026-10-19', 'resigned', 'total', 2)])
    expect(loadImportState).toHaveBeenCalledWith('2026-10-06', '2026-10-19')
    expect(screen.getByTestId('subtitle').textContent).toBe('Exits yesterday — ≥3 amber, ≥6 red')
    expect(screen.getByTestId('hero').textContent).toBe('2')
  })

  it('an awaiting yesterday never reads as a 0: hero, subtitle, sums and the so-far note say so', async () => {
    const state = (day: string, awaiting: boolean): ImportStateRow =>
      ({ day, awaiting, run_day: null, window_start: null, batch_events: null, batch_returns: null })
    await renderCard(
      [row('2026-10-19', 'resigned', 'total', 0), row('2026-10-12', 'movement_in', 'total', 4), row('2026-10-19', 'movement_out', 'total', 9)],
      [state('2026-10-18', false), state('2026-10-19', true)],
    )
    expect(screen.getByTestId('hero').textContent).toBe('—')
    expect(screen.getByTestId('hero-caption').textContent).toBe('awaiting import')
    expect(screen.getByTestId('hero').getAttribute('data-severity')).toBe('ok')
    expect(screen.getByTestId('subtitle').textContent).toContain('covered through 18 Oct')
    expect(screen.getByText(/In 4 · Out — — 13 of 14 days · through 18 Oct/)).toBeTruthy()
  })

  it('an awaiting day is a gap in the exits sparkline: the card breaks the line rather than joining across it', async () => {
    const state = (day: string, awaiting: boolean): ImportStateRow =>
      ({ day, awaiting, run_day: null, window_start: null, batch_events: null, batch_returns: null })
    // One resignation on every one of the 14 days (6-19 Oct); 16 Oct awaits, so its stored value is not drawn.
    const rows = Array.from({ length: 14 }, (_, i) => row(`2026-10-${String(6 + i).padStart(2, '0')}`, 'resigned', 'total', 1))
    await renderCard(rows, [state('2026-10-16', true)])
    expect(screen.getAllByTestId('trend-sparkline-segment')).toHaveLength(2) // 6-15 Oct and 17-19 Oct
    cleanup()
    await renderCard(rows, [state('2026-10-16', false)])
    expect(screen.getAllByTestId('trend-sparkline-segment')).toHaveLength(1) // nothing awaiting: one joined line
  })

  it('passes "so far" as the caption when yesterday awaits with a value stored, and no caption once covered', async () => {
    const state = (day: string, awaiting: boolean): ImportStateRow =>
      ({ day, awaiting, run_day: null, window_start: null, batch_events: null, batch_returns: null })
    await renderCard([row('2026-10-19', 'resigned', 'total', 3)], [state('2026-10-19', true)])
    expect(screen.getByTestId('hero').textContent).toBe('3')
    expect(screen.getByTestId('hero-caption').textContent).toBe('so far')
    cleanup()
    await renderCard([row('2026-10-19', 'resigned', 'total', 3)], [state('2026-10-19', false)])
    expect(screen.getByTestId('hero').textContent).toBe('3')
    expect(screen.getByTestId('hero-caption').textContent).toBe('')
  })

  it('reads "—" for an empty range rather than a fake zero', async () => {
    await renderCard([])
    expect(screen.getByTestId('hero').textContent).toBe('—')
    expect(screen.getByText(/In — · Out — — 14 days to yesterday/)).toBeTruthy()
  })
})
