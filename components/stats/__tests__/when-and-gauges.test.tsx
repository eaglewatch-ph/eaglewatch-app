/**
 * The UIR <-> CI divergence the 2026-09-14 design review called out: the shared
 * components in this directory were "consistently the dumber fork" of cards the
 * uir-stats directory already had. Every case here is one of those gaps, asserted on
 * the accessibility tree rather than on the markup, because what a reader is TOLD is
 * the thing that was wrong.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QualityGauges } from '../QualityGauges'
import { HeatmapGrid } from '../HeatmapGrid'
import { DowBars } from '../DowBars'

const noop = () => {}
const card = { showTable: false, onToggleTable: noop }

const GAUGES = [
  { key: 'filed24', label: 'Filed within 24 h', num: 26, den: 73, target: 0.8 },
  { key: 'gps', label: 'GPS', num: 61, den: 73, target: 0.9 },
  { key: 'cctvform', label: 'CCTV form when requested', num: 5, den: 10, target: 1 },
]

describe('QualityGauges — a filter a screen reader can tell is on', () => {
  it('announces nothing about pressed state when the caller has not said these are toggles', () => {
    render(<QualityGauges id="gauges" gauges={GAUGES} onPick={noop} {...card} />)
    // Not `false` — announcing "not pressed" on a button that never presses is its
    // own small lie, and it is what a blanket aria-pressed={on} would have done.
    expect(screen.getByRole('button', { name: /Filed within 24 h/ })).not.toHaveAttribute('aria-pressed')
  })

  it('marks the active gauges pressed and the rest not', () => {
    render(<QualityGauges id="gauges" gauges={GAUGES} activeKeys={['gps']} onPick={noop} {...card} />)
    expect(screen.getByRole('button', { name: /^GPS/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Filed within 24 h/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('names which filters are on in the summary, so it need not be read off six buttons', () => {
    const { container } = render(<QualityGauges id="gauges" gauges={GAUGES} activeKeys={['gps', 'filed24']} onPick={noop} {...card} />)
    expect(container.querySelector('.sr-only')?.textContent).toContain('Filtering by Filed within 24 h and GPS')
  })

  it('says nothing about filtering when nothing is filtered', () => {
    const { container } = render(<QualityGauges id="gauges" gauges={GAUGES} activeKeys={[]} onPick={noop} {...card} />)
    expect(container.querySelector('.sr-only')?.textContent).not.toContain('Filtering by')
  })

  it('the pick reaches the caller by key, which is what makes the toggle possible', async () => {
    const onPick = vi.fn()
    render(<QualityGauges id="gauges" gauges={GAUGES} activeKeys={['gps']} onPick={onPick} {...card} />)
    await userEvent.click(screen.getByRole('button', { name: /^GPS/ }))
    expect(onPick).toHaveBeenCalledWith('gps')
  })

  it('an active gauge offers to CLEAR rather than to re-apply', () => {
    render(<QualityGauges id="gauges" gauges={GAUGES} activeKeys={['gps']} onPick={noop} {...card} />)
    expect(screen.getByRole('button', { name: /^GPS/ })).toHaveAttribute('title', expect.stringContaining('Clear this filter'))
  })

  it('a zero-denominator gauge stays out of it — there is nothing to filter to', () => {
    render(<QualityGauges id="gauges" gauges={[{ key: 'video', label: 'Video', num: 0, den: 0, target: 0.5 }, ...GAUGES]} activeKeys={[]} onPick={noop} {...card} />)
    expect(screen.queryByRole('button', { name: /^Video/ })).toBeNull()
  })
})

const HOUR_DOW = [{ dow: 5, hour: 13, n: 3 }, { dow: 1, hour: 9, n: 1 }]

describe('HeatmapGrid — the 7 x 24 cells are the controls they look like', () => {
  const open = async () => {
    await userEvent.click(screen.getByRole('radio', { name: '7 × 24' }))
  }

  it('each cell is a button carrying its own full reading', async () => {
    render(<HeatmapGrid id="hours" bands={[1, 0, 0, 3, 0, 0]} hourDow={HOUR_DOW} unit="CIs" onPickCell={noop} {...card} />)
    await open()
    // A 4px square has no text inside it, so without this it is announced as nothing.
    expect(screen.getByRole('button', { name: 'Friday 1–2 pm: 3 CIs' })).toBeTruthy()
  })

  it('reports the weekday as an ISO weekday and the hour as an hour', async () => {
    const onPickCell = vi.fn()
    render(<HeatmapGrid id="hours" bands={[1, 0, 0, 3, 0, 0]} hourDow={HOUR_DOW} unit="CIs" onPickCell={onPickCell} {...card} />)
    await open()
    await userEvent.click(screen.getByRole('button', { name: 'Friday 1–2 pm: 3 CIs' }))
    // 5 = Friday, matching extract(isodow) — the unit the RPC filter reads.
    expect(onPickCell).toHaveBeenCalledWith(5, 13)
  })

  it('without a handler the cells are not controls, and no role="img" swallows them', async () => {
    const { container } = render(<HeatmapGrid id="hours" bands={[1, 0, 0, 3, 0, 0]} hourDow={HOUR_DOW} unit="CIs" {...card} />)
    await open()
    expect(screen.queryByRole('button', { name: /Friday/ })).toBeNull()
    expect(within(container).getByRole('img', { name: 'Friday 1–2 pm: 3 CIs' })).toBeTruthy()
  })

  it('the shading finally has a key', async () => {
    render(<HeatmapGrid id="hours" bands={[1, 0, 0, 3, 0, 0]} hourDow={HOUR_DOW} unit="CIs" onPickCell={noop} {...card} />)
    await open()
    expect(screen.getByText(/darkest = 3 in an hour/)).toBeTruthy()
  })

  it('a four-hour band is NOT a control — `hour` holds one hour, so a click could not be honest', () => {
    render(<HeatmapGrid id="hours" bands={[1, 0, 0, 3, 0, 0]} hourDow={HOUR_DOW} unit="CIs" onPickCell={noop} {...card} />)
    expect(screen.queryByRole('button', { name: /12–4 am/ })).toBeNull()
    expect(screen.getByRole('img', { name: '12–4 am: 1 CIs' })).toBeTruthy()
  })
})

describe('DowBars — a weekday bar drills like UIR’s has always done', () => {
  it('each bar is a button named for its day and its count', async () => {
    const onPickDow = vi.fn()
    render(<DowBars id="dow" dow={[1, 2, 0, 0, 10, 0, 0]} unit="CIs" onPickDow={onPickDow} {...card} />)
    await userEvent.click(screen.getByRole('button', { name: 'Friday: 10 CIs' }))
    expect(onPickDow).toHaveBeenCalledWith(5)
  })

  it('a zero day still has a name — the count above it is blank there', () => {
    render(<DowBars id="dow" dow={[1, 2, 0, 0, 10, 0, 0]} unit="CIs" onPickDow={noop} {...card} />)
    expect(screen.getByRole('button', { name: 'Wednesday: 0 CIs' })).toBeTruthy()
  })
})
