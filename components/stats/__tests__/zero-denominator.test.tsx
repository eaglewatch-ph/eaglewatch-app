/** @vitest-environment jsdom */
// Class A of the 2026-09-11 stats-review consolidation: a zero denominator is
// "not applicable" — never 0 %, and never a missed target.
//
// Both statistics reviews found this independently. A CI period with incidents
// but no CCTV requests drew an amber 0 % ring against a 100 % target while the
// SAME card's table twin correctly showed "—"; a clean UIR period reported 0 %
// on all five service levels and read as five failures. The rule: render a
// neutral "—", carry it into the accessible text, and exclude the row from
// target-failure interpretation (both the miss count AND the total it is
// quoted against).
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { QualityGauges } from '../QualityGauges'
import { TargetsCard as CiTargetsCard } from '@/components/ci-stats/TargetsCard'
import { TargetsCard as UirTargetsCard } from '@/components/uir-stats/TargetsCard'
import { DEFAULT_TARGETS as CI_TARGETS } from '@/lib/ci-stats/types'
import { DEFAULT_TARGETS as UIR_TARGETS } from '@/lib/uir-stats/targets'
import type { CiStatsResult } from '@/lib/ci-stats/types'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const noop = () => {}

describe('QualityGauges — a zero-denominator gauge', () => {
  // 12 incidents, none of which requested CCTV: `cctvform` has num 0 / den 0,
  // while `photos` alongside it is a genuine 50 %.
  const gauges = [
    { key: 'photos', label: 'Photos', num: 6, den: 12, target: 0.9 },
    { key: 'cctvform', label: 'CCTV form when requested', num: 0, den: 0, target: 1 },
  ]

  it('renders a neutral dash, not 0 %', () => {
    render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} />)
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.queryByText('0%')).toBeNull()
  })

  it('draws no progress arc, so it cannot read as a missed target', () => {
    const { container } = render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} />)
    // The amber "short of target" stroke belongs to `photos` (50 % vs 90 %) only.
    expect(container.querySelectorAll('circle[stroke="#b45309"]')).toHaveLength(1)
  })

  it('says "no data" in the accessible text of the gauge and the card summary', () => {
    render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} />)
    expect(screen.getByLabelText(/CCTV form when requested no data, target 100 percent/)).toBeTruthy()
    expect(screen.getByText(/CCTV form when requested no data/)).toBeTruthy()
  })

  it('agrees with its own table twin', () => {
    render(<QualityGauges id="gauges" gauges={gauges} showTable onToggleTable={noop} />)
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.queryByText('0 %')).toBeNull()
  })

  it('renders a zero-denominator gauge as a non-interactive block, not a button', () => {
    const onPick = vi.fn()
    render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} onPick={onPick} />)
    // The genuine 50 % gauge (`photos`) is a <button>; `cctvform` (0/0) is a plain,
    // dashed-border <div> -- the card-chrome toggle-table button is excluded by title.
    const photosGauge = screen.getByTitle('Photos: 6 of 12')
    expect(photosGauge.tagName).toBe('BUTTON')
    const cctvGauge = screen.getByTitle('CCTV form when requested: nothing to measure for this period')
    expect(cctvGauge.tagName).toBe('DIV')
  })

  it('does not fire onPick when a zero-denominator gauge is clicked', () => {
    const onPick = vi.fn()
    render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} onPick={onPick} />)
    const dashBlock = screen.getByTitle('CCTV form when requested: nothing to measure for this period')
    fireEvent.click(dashBlock)
    expect(onPick).not.toHaveBeenCalled()
  })
})

describe('QualityGauges — a gauge whose numerator exceeds its denominator', () => {
  // A real data-quality signal (e.g. more GPS pings logged than reports), not a
  // rendering bug -- the ring must not overdraw past a full circle, but the
  // printed percentage must keep telling the truth.
  const gauges = [{ key: 'over', label: 'Over-counted flag', num: 15, den: 10, target: 0.9 }]

  it('prints the true percentage above 100 %', () => {
    render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} />)
    expect(screen.getByText('150%')).toBeTruthy()
  })

  it('clamps the ring stroke to a full circle instead of overdrawing', () => {
    const { container } = render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} />)
    const r = 26, c = 2 * Math.PI * r
    const arc = container.querySelector('circle[stroke="#047857"]')
    expect(arc).toBeTruthy()
    const dasharray = arc!.getAttribute('stroke-dasharray') ?? ''
    const [drawn] = dasharray.split(' ').map(Number)
    // Clamped to the full circumference, not 1.5x it.
    expect(drawn).toBeCloseTo(c, 1)
  })

  it('keeps the accessible label consistent with the true percentage', () => {
    render(<QualityGauges id="gauges" gauges={gauges} showTable={false} onToggleTable={noop} />)
    expect(screen.getByLabelText(/Over-counted flag 150 percent, target 90 percent/)).toBeTruthy()
  })
})

describe('CI TargetsCard — a zero-denominator row', () => {
  const kpis = { total: 12, resolved_n: 10, within_target: 9, lag_n: 8, lag_within: 8 } as CiStatsResult['kpis']
  // cctv_form_den 0 = nothing requested; the other five measures are all met.
  const quality = { total: 12, filed_within_24h: 12, photos: 12, time_spent: 12, cctv_form_num: 0, cctv_form_den: 0 } as CiStatsResult['quality']

  it('is excluded from the met count AND from the total it is quoted against', () => {
    render(<CiTargetsCard kpis={kpis} quality={quality} targets={CI_TARGETS} isAdmin={false} pageBasis="incident" showTable={false} onToggleTable={noop} />)
    // Five measurable, all met — not "5 of 6", which read as one failure.
    expect(screen.getByText(/5 of 5 measurable targets met\./)).toBeTruthy()
    expect(screen.getByText(/1 has nothing to measure/)).toBeTruthy()
  })
})

describe('UIR TargetsCard — a zero-denominator row', () => {
  const base = {
    kpis: { total: 0, pending: 0, decided: 0, within_24h: 0, with_photo: 0, red_blue: 0, red_blue_agency: 0 },
    guard_days: { days: 0, ge2: 0 },
  } as unknown as UirStatsResult

  it('renders dashes rather than five 0 % rows', () => {
    render(<UirTargetsCard result={base} targets={UIR_TARGETS} isAdmin={false} showTable={false} onToggleTable={noop} />)
    // Four shares have no denominator; `pending` is a raw count and stays 0.
    expect(screen.getAllByText('—')).toHaveLength(4)
  })

  it('reports nothing as missed when nothing can be measured', () => {
    render(<UirTargetsCard result={base} targets={UIR_TARGETS} isAdmin={false} showTable={false} onToggleTable={noop} />)
    // `pending_alert` (0 pending against an alert of 50) is the one measurable row.
    expect(screen.getByText(/Every measurable target is being met for the current filter\./)).toBeTruthy()
    expect(screen.getByText(/4 have nothing to measure/)).toBeTruthy()
  })

  it('states the "neither met nor missed" reading in the accessible label', () => {
    render(<UirTargetsCard result={base} targets={UIR_TARGETS} isAdmin={false} showTable={false} onToggleTable={noop} />)
    expect(screen.getByLabelText(/Decided within 24 h: no data for this filter, so its target of 80 % is neither met nor missed\./)).toBeTruthy()
  })

  it('still counts a real miss when the denominator is there', () => {
    const measurable = {
      kpis: { total: 10, pending: 99, decided: 10, within_24h: 1, with_photo: 1, red_blue: 4, red_blue_agency: 0 },
      guard_days: { days: 100, ge2: 0 },
    } as unknown as UirStatsResult
    render(<UirTargetsCard result={measurable} targets={UIR_TARGETS} isAdmin={false} showTable={false} onToggleTable={noop} />)
    expect(screen.getByText(/5 of the 5 service levels are short/)).toBeTruthy()
    // The summary must not report any N/A row (the static legend below the bars
    // mentions dashes unconditionally, so match the summary's own phrasing).
    expect(screen.queryByText(/have nothing to measure for this filter/)).toBeNull()
  })
})
