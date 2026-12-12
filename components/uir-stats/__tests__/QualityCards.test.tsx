/** @vitest-environment jsdom */
// The two report-quality cards, against the P2s the 2026-09-11 Codex pass found.
//
// 1. Admin-edited targets. Both cards quoted a LOCAL constant (0.9 photo rate)
//    while TargetsCard on the same page quoted the live app_settings value, so
//    the moment an admin changed the target the page disagreed with itself.
// 2. A forced `state="empty"`. ChartCard renders the table twin only in the
//    'ready' state, so a card that keys `empty` off its own CHART's rows tells
//    a viewer "No UIRs match these filters" AND hides a populated table behind
//    its own "Show as table" button.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QualityGauges } from '../QualityGauges'
import { EvidenceBySite } from '../EvidenceBySite'
import { ControllableCard } from '../ControllableCard'
import { DEFAULT_TARGETS, type UirStatsTargets } from '@/lib/uir-stats/targets'
import type { SiteRow, UirStatsResult } from '@/lib/uir-stats/types'
import type { UirStatsParams as Params } from '@/lib/uir-stats/params'

const noop = () => {}
const site = (o: Partial<SiteRow>): SiteRow => ({ detachment_id: 'd', site: 'S', client: 'McDonalds', area: 'NCR', city: 'QC', n: 0, red_blue: 0, rejected: 0, decided: 0, approved: 0, with_photo: 0, store_side: 0, weighted: 0, median_h: null, guard_days: 0, guards: 0, ...o })
const params = { agency: null, photos: null, gps: null } as unknown as Params
const edited: UirStatsTargets = { ...DEFAULT_TARGETS, photoRate: 0.6, agencyNotifiedRb: 0.75 }

describe('QualityGauges — the live targets, not a hardcoded constant', () => {
  const result = { quality: { total: 100, agency_notified: 80, with_photo: 70, with_gps: 60, filed_within_2h: 40, red_blue: 20, red_blue_agency: 16 } } as unknown as UirStatsResult

  it('quotes the admin-edited photo target', () => {
    render(<QualityGauges result={result} params={params} targets={edited} showTable={false} onToggleTable={noop} onChange={noop} />)
    expect(screen.getByText(/target 60 %/)).toBeTruthy()
    expect(screen.queryByText(/target 90 %/)).toBeNull()
  })

  it('calls 70 % a MISS at a 90 % target and a PASS at a 60 % one', () => {
    const amber = (c: HTMLElement) => !!c.querySelector('.text-amber-700')
    const { container: strict } = render(<QualityGauges result={result} params={params} targets={DEFAULT_TARGETS} showTable={false} onToggleTable={noop} onChange={noop} />)
    expect(amber(strict)).toBe(true)
    const { container: loose } = render(<QualityGauges result={result} params={params} targets={edited} showTable={false} onToggleTable={noop} onChange={noop} />)
    expect(amber(loose)).toBe(false)
  })
})

describe('EvidenceBySite', () => {
  const big = { sites: [site({ detachment_id: 'a', site: 'Alpha', n: 40, with_photo: 28 })] } as unknown as UirStatsResult
  // Every site below the ≥10-UIR ranking floor: nothing to rank, plenty to table.
  const small = { sites: [site({ detachment_id: 'a', site: 'Alpha', n: 4, with_photo: 1 }), site({ detachment_id: 'b', site: 'Bravo', n: 2, with_photo: 2 })] } as unknown as UirStatsResult

  it('colours against the admin-edited target', () => {
    // 28/40 = 70 %: amber under the 90 % default, green under the edited 60 %.
    const bar = (t: UirStatsTargets) => {
      const { container } = render(<EvidenceBySite result={big} targets={t} showTable={false} onToggleTable={noop} onDrill={noop} />)
      return (container.querySelector('[data-testid="bar-a"]') as HTMLElement).style.background
    }
    expect(bar(DEFAULT_TARGETS)).toBe('rgb(217, 119, 6)')
    expect(bar(edited)).toBe('rgb(4, 120, 87)')
    expect(screen.getByText(/Below the 60 % target/)).toBeTruthy()
  })

  it('does not claim "no UIRs" when no site clears the ranking floor', () => {
    render(<EvidenceBySite result={small} targets={DEFAULT_TARGETS} showTable={false} onToggleTable={noop} onDrill={noop} />)
    expect(screen.queryByText(/No UIRs match these filters/)).toBeNull()
    expect(screen.getAllByText(/No site has 10 or more UIRs/).length).toBeGreaterThan(0)
  })

  it('still shows the table twin for those sites', () => {
    render(<EvidenceBySite result={small} targets={DEFAULT_TARGETS} showTable onToggleTable={noop} onDrill={noop} />)
    expect(screen.getByText('Alpha')).toBeTruthy()
    expect(screen.getByText('Bravo')).toBeTruthy()
  })

  it('is genuinely empty when there are no sites at all', () => {
    render(<EvidenceBySite result={{ sites: [] } as unknown as UirStatsResult} targets={DEFAULT_TARGETS} showTable={false} onToggleTable={noop} onDrill={noop} />)
    expect(screen.getByText(/No UIRs match these filters/)).toBeTruthy()
  })
})

describe('ControllableCard — every UIR unflagged', () => {
  const unflagged = { controllable_by_type: [{ type: 'Theft', risk: 'red', guard: 0, store: 0, unknown: 12 }] } as unknown as UirStatsResult

  it('says the flag is missing rather than "No UIRs match these filters"', () => {
    render(<ControllableCard result={unflagged} showTable={false} onToggleTable={noop} />)
    expect(screen.queryByText(/No UIRs match these filters/)).toBeNull()
    expect(screen.getAllByText(/No UIR in this view carries the guard-controllable flag/).length).toBeGreaterThan(0)
  })

  it('keeps the table twin, which has the unflagged counts', () => {
    render(<ControllableCard result={unflagged} showTable onToggleTable={noop} />)
    expect(screen.getByText('Theft')).toBeTruthy()
    expect(screen.getByText('12')).toBeTruthy()
  })

  it('is still empty when there are no types', () => {
    render(<ControllableCard result={{ controllable_by_type: [] } as unknown as UirStatsResult} showTable={false} onToggleTable={noop} />)
    expect(screen.getByText(/No UIRs match these filters/)).toBeTruthy()
  })
})
