import { describe, it, expect } from 'vitest'
import { manhourDeviationHref, manhourDeviationLinker } from '../manhour-deviation-href'

describe('manhourDeviationHref', () => {
  it('carries the period, store and the page’s uppercase shift', () => {
    expect(manhourDeviationHref('mcdonalds', { periodStart: '2026-09-01', periodEnd: '2026-09-30', det: 'abc', shift: 'night' }))
      .toBe('/dashboard/reports/securityassistant/mcdonalds/manhour-deviation?periodStart=2026-09-01&periodEnd=2026-09-30&det=abc&shift=NS')
  })
  it('maps the day shift to DS', () => {
    expect(manhourDeviationHref('planet-sports', { periodStart: '2026-09-01', periodEnd: '2026-09-30', det: 'abc', shift: 'day' }))
      .toBe('/dashboard/reports/securityassistant/planet-sports/manhour-deviation?periodStart=2026-09-01&periodEnd=2026-09-30&det=abc&shift=DS')
  })
  it('omits det and shift when not given', () => {
    expect(manhourDeviationHref('planet-sports', { periodStart: '2026-09-01', periodEnd: '2026-09-30' }))
      .toBe('/dashboard/reports/securityassistant/planet-sports/manhour-deviation?periodStart=2026-09-01&periodEnd=2026-09-30')
  })
})

describe('manhourDeviationLinker', () => {
  it('binds the range once', () => {
    const mhd = manhourDeviationLinker('mcdonalds', { from: '2026-09-01', to: '2026-09-30' })
    expect(mhd()).toBe(manhourDeviationHref('mcdonalds', { periodStart: '2026-09-01', periodEnd: '2026-09-30' }))
    expect(mhd({ det: 'x', shift: 'night' })).toBe(manhourDeviationHref('mcdonalds', { periodStart: '2026-09-01', periodEnd: '2026-09-30', det: 'x', shift: 'night' }))
  })
})
