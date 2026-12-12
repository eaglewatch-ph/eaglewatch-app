/** @vitest-environment jsdom */
// The "table twin" of a card must be a second READING of the same numbers, not a second
// COMPUTATION of them. These three shipped as separate computations and disagreed with
// the chart beside them (CI statistics design review, 2026-09-14).
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SitesCard } from '../SitesCard'
import { TargetsCard } from '../TargetsCard'
import { ageTone } from '@/lib/ci-stats/format'
import { DEFAULT_TARGETS as CI_TARGETS, type SiteRow } from '@/lib/ci-stats/types'
import type { CiStatsForViewerShape } from '@/lib/ci-stats/viewer-projection'

const noop = () => {}

const site = (over: Partial<SiteRow>): SiteRow => ({
  detachment_id: null, site: 'S', n: 1, open: 0, median_crit: 5, oldest_open_days: 0, photo_rate: 1, ...over,
} as SiteRow)

describe('SitesCard — the twin carries the ranking the chart is showing', () => {
  it('re-sorts with the mode toggle instead of staying in RPC order', async () => {
    const sites = [
      site({ detachment_id: 'a', site: 'Alpha', n: 9, open: 1 }),
      site({ detachment_id: 'b', site: 'Bravo', n: 2, open: 7 }),
    ]
    render(<SitesCard sites={sites} onPickSite={noop} showTable onToggleTable={noop} />)
    const rowLabel = () => within(screen.getAllByRole('table')[0]).getAllByRole('row')[1].textContent
    expect(rowLabel()).toContain('Alpha')
    await userEvent.click(screen.getByRole('radio', { name: 'Most open' }))
    // The card's own toggle used to move the chart and leave the twin behind, so a table
    // reader could not obtain the ranking the card was showing.
    expect(rowLabel()).toContain('Bravo')
  })
})

describe('TargetsCard — a card with measurable rows is not blank', () => {
  it('renders when the incident cohort is empty but work was done in the window', () => {
    // `kpis.total` is the INCIDENT cohort; `resolved_n` / `lag_n` are the work windows.
    // Gating the whole card on the first blanked it while the two rows it exists to
    // report were perfectly measurable.
    const kpis = { total: 0, resolved_n: 10, within_target: 9, lag_n: 8, lag_within: 8 } as CiStatsForViewerShape['kpis']
    const quality = { total: 0, filed_within_24h: 0, photos: 0, time_spent: 0, cctv_form_num: 0, cctv_form_den: 0 } as CiStatsForViewerShape['quality']
    render(<TargetsCard kpis={kpis} quality={quality} targets={CI_TARGETS} isAdmin={false} pageBasis="incident" showTable={false} onToggleTable={noop} />)
    expect(screen.getByText(/2 of 2 measurable targets met/)).toBeTruthy()
  })

  it('names the page basis on the four cohort rows, not a hardcoded incident date', () => {
    const kpis = { total: 12, resolved_n: 10, within_target: 9, lag_n: 8, lag_within: 8 } as CiStatsForViewerShape['kpis']
    const quality = { total: 12, filed_within_24h: 12, photos: 12, time_spent: 12, cctv_form_num: 2, cctv_form_den: 2 } as CiStatsForViewerShape['quality']
    render(<TargetsCard kpis={kpis} quality={quality} targets={CI_TARGETS} isAdmin={false} pageBasis="filed" showTable={false} onToggleTable={noop} />)
    // `ci_stats` builds the cohort on the page basis, so these four move with it...
    expect(screen.getByText(/Photos attached \(date filed\)/)).toBeTruthy()
    // ...while the two work rows stay pinned to their own action dates.
    expect(screen.getByText(/Resolved within 14 d \(date resolved\)/)).toBeTruthy()
  })
})

describe('ageTone — overdue is the server flag, never the rounded display age', () => {
  it('marks a case the "past target" tile counts but rounding hides', () => {
    // 14.25 days rounds to 14 and fails `> 14`, so the row read on-target while the tile
    // above it counted the case overdue.
    expect(ageTone(14, 14, true)).toContain('amber')
    expect(ageTone(14, 14, false)).not.toContain('amber')
  })
})
