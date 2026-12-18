import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

// Chart internals (recharts, lazy impls) are out of scope: this test is about which groups start open.
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({ HealthBarChart: () => null }))
vi.mock('../ExperienceTrendChart', () => ({ ExperienceTrendChart: () => null }))
vi.mock('../ExperienceExitTimingChart', () => ({ ExperienceExitTimingChart: () => null }))
vi.mock('../CohortRetentionChart', () => ({ CohortRetentionChart: () => null }))

import { ExperienceCharts } from '../ExperienceCharts'

type Props = Parameters<typeof ExperienceCharts>[0]

const BASE: Props = {
  bands: [], thenBands: null, thenDate: null, comparing: false, medianLabel: null, compareToggleHref: '/x',
  trend: [], exitTiming: [], undatedExitCount: 0, reasons: [], leaderboard: [], losers: [], groupBy: 'det',
  boardHrefs: {}, loserHrefs: {}, detFilter: null, cohortRows: [], unitFiltered: false,
  reasonHrefs: {}, reasonFilter: null, clearReasonHref: '/x',
  tenureFilter: null, clearTenureHref: '/x', returnedFilter: null, clearReturnedHref: '/x',
  subReasonFilter: null, clearSubReasonHref: '/x',
  subReasons: [{ subReason: 'pay', count: 3, years: 4.2 }] as Props['subReasons'],
  subReasonNotCaptured: 0, subReasonHrefs: {}, subReasonExportHref: '/x', subReasonFocus: null,
  exitTimingExportHref: '/x', earlyByReason: [], earlyReasonHrefs: {}, earlyReasonExportHref: '/x', earlyBackouts: 0,
  boomerangByReason: [], boomerangReasonHrefs: {}, boomerangReasonExportHref: '/x', boomerangBackouts: 0,
  boomerangBySubReason: [], boomerangSubReasonHrefs: {}, boomerangSubReasonExportHref: '/x',
}

function details(container: HTMLElement) {
  const all = Array.from(container.querySelectorAll('details'))
  const group = all.find(d => d.textContent?.includes('Early exits and who comes back') && d.querySelector('summary')?.textContent?.includes('Early exits and who comes back'))
  const sub = all.find(d => d.querySelector('summary')?.textContent?.includes('Why they left'))
  return { group, sub }
}

// Catches: a reader drilled in from the "Early exits" / "Boomerang rate" KPI tile (or a panel link) landing on a
// COLLAPSED group, so the panels that explain the filtered Lost table are hidden; and the reverse, a group that
// starts open with no drill and pushes the main charts down the page.
describe('ExperienceCharts collapsible groups', () => {
  it('keeps the early-exits group and the sub-reason disclosure closed with no drill, content still in the DOM', () => {
    const { container } = render(<ExperienceCharts {...BASE} />)
    const { group, sub } = details(container)
    expect(group).toBeDefined()
    expect(group!.open).toBe(false)
    expect(sub).toBeDefined()
    expect(sub!.open).toBe(false)
    expect(group!.textContent).toContain('Early exits by reason')
    expect(group!.textContent).toContain('Who comes back, by exit reason')
  })

  it('opens the early-exits group when a tenure drill is active', () => {
    const { container } = render(<ExperienceCharts {...BASE} tenureFilter="Under 90 days" />)
    expect(details(container).group!.open).toBe(true)
  })

  it('opens the early-exits group when a returned drill is active', () => {
    const { container } = render(<ExperienceCharts {...BASE} returnedFilter="Returned" />)
    expect(details(container).group!.open).toBe(true)
  })

  it('opens the sub-reason disclosure when a sub-reason drill is active', () => {
    const { container } = render(<ExperienceCharts {...BASE} subReasonFilter="Pay" />)
    const { group, sub } = details(container)
    expect(sub!.open).toBe(true)
    expect(group!.open).toBe(false)
  })
})
