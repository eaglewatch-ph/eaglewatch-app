// components/uir-stats/__tests__/SiteTable.test.tsx
/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { SiteTable } from '../SiteTable'
import type { SiteRow, UirStatsResult } from '@/lib/uir-stats/types'

const site = (o: Partial<SiteRow>): SiteRow => ({ detachment_id: 'd', site: 'S', client: 'McDonalds', area: 'NCR', city: 'QC', n: 0, red_blue: 0, rejected: 0, decided: 0, approved: 0, with_photo: 0, store_side: 0, weighted: 0, median_h: null, guard_days: 0, guards: 0, ...o })
const result = {
  kpis: { total: 130 },
  sites: [
    site({ detachment_id: 'a', site: 'Alpha', n: 100, guard_days: 100, weighted: 150, rejected: 1, red_blue: 30 }),
    site({ detachment_id: 'b', site: 'Bravo', n: 30, guard_days: 10, weighted: 90, rejected: 5, red_blue: 9 }),
  ],
} as unknown as UirStatsResult

describe('SiteTable', () => {
  it('ranks by the chosen mode, exposes aria-sort, and drills on row click', () => {
    const onDrill = vi.fn()
    render(<SiteTable result={result} showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    const firstRow = () => within(screen.getAllByRole('row')[1]).getByText(/Alpha|Bravo/).textContent
    expect(firstRow()).toBe('Alpha')
    fireEvent.click(screen.getByRole('radio', { name: /per guard-day/i }))
    expect(firstRow()).toBe('Bravo')
    expect(screen.getByRole('columnheader', { name: /per guard-day/i }).getAttribute('aria-sort')).toBe('descending')
    fireEvent.click(screen.getAllByRole('row')[1])
    expect(onDrill).toHaveBeenCalledWith('sites', [{ key: 'det', value: 'b' }])
  })
  it('sorts by a clicked column header and flips direction on the second click', () => {
    render(<SiteTable result={result} showTable={false} onToggleTable={() => {}} onDrill={() => {}} />)
    const rej = screen.getByRole('columnheader', { name: /rej/i })
    fireEvent.click(within(rej).getByRole('button'))
    expect(rej.getAttribute('aria-sort')).toBe('descending')
    expect(within(screen.getAllByRole('row')[1]).getByText(/Alpha|Bravo/).textContent).toBe('Bravo')
    fireEvent.click(within(rej).getByRole('button'))
    expect(rej.getAttribute('aria-sort')).toBe('ascending')
  })

  // The table twin IS the accessible equivalent of the chart, so the two
  // disagreeing about which site leads is the a11y guarantee breaking. The twin
  // used to call rankSites() itself and ignore the clicked header entirely.
  it('gives the table twin the SAME order as the chart, including a clicked sort', () => {
    const { container, rerender } = render(<SiteTable result={result} showTable={false} onToggleTable={() => {}} onDrill={() => {}} />)
    const leader = () => within(container.querySelectorAll('tbody tr')[0] as HTMLElement).getByText(/Alpha|Bravo/).textContent
    // Default ranking ("most"): Alpha leads, and the twin agrees.
    expect(leader()).toBe('Alpha')
    rerender(<SiteTable result={result} showTable onToggleTable={() => {}} onDrill={() => {}} />)
    expect(leader()).toBe('Alpha')

    // Sort by rejections in the chart: Bravo leads. The twin must follow — it
    // used to re-rank by `mode` and still show Alpha.
    rerender(<SiteTable result={result} showTable={false} onToggleTable={() => {}} onDrill={() => {}} />)
    fireEvent.click(within(screen.getByRole('columnheader', { name: /rej/i })).getByRole('button'))
    expect(leader()).toBe('Bravo')
    rerender(<SiteTable result={result} showTable onToggleTable={() => {}} onDrill={() => {}} />)
    expect(leader()).toBe('Bravo')
  })

  it('drills from the keyboard, not only the mouse', () => {
    const onDrill = vi.fn()
    render(<SiteTable result={result} showTable={false} onToggleTable={() => {}} onDrill={onDrill} />)
    const row = screen.getAllByRole('row')[1]
    expect(row.getAttribute('tabindex')).toBe('0')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onDrill).toHaveBeenCalledWith('sites', [{ key: 'det', value: 'a' }])
    fireEvent.keyDown(row, { key: ' ' })
    expect(onDrill).toHaveBeenCalledTimes(2)
    // A key that is not an activation key must not drill.
    fireEvent.keyDown(row, { key: 'a' })
    expect(onDrill).toHaveBeenCalledTimes(2)
  })

  // #1123 made the table twin follow the clicked sort. The sr-only summary did not,
  // so a screen-reader user was told the list was ranked by the MODE while it was not.
  it('the accessible summary names the clicked sort, not the mode', () => {
    const { container } = render(<SiteTable result={result} showTable={false} onToggleTable={() => {}} onDrill={vi.fn()} />)
    const summary = () => container.querySelector('.sr-only')?.textContent ?? ''
    expect(summary()).toMatch(/Top site by/)
    const before = summary()
    fireEvent.click(screen.getByRole('button', { name: /Rej\./ }))
    expect(summary()).not.toBe(before)
    expect(summary()).toMatch(/highest first/)
  })
})
