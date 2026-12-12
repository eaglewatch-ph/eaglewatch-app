// @vitest-environment jsdom
// F11 (weekly-import work): the panel explains the zero floor and the import spreading in one plain line, and its
// per-metric day count says "days computed" (from the floor a zero-filled quiet day counts too).
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { DataCoveragePanel } from '../DataCoveragePanel'
import { METRIC_KEYS } from '@/lib/deployment-stats/types'
import { coverageFor } from '@/lib/deployment-stats/coverage'
import { IMPORT_SPREAD_COVERAGE_LINE } from '@/lib/deployment-stats/coverage'
import type { StatCoverageSummary } from '@/lib/deployment-stats/load'

afterEach(cleanup)

const summary: StatCoverageSummary[] = [
  { metric_key: 'movement_in', source: 'app', days: 125, rowsTotal: 900, minDay: '2026-04-28', maxDay: '2026-10-29' },
]

describe('DataCoveragePanel', () => {
  it('prints the one-line explanation of the zero floor and the weekly-import spreading', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    expect(screen.getByText(IMPORT_SPREAD_COVERAGE_LINE)).toBeTruthy()
    expect(IMPORT_SPREAD_COVERAGE_LINE).toContain('2026-08-13')
  })

  it('labels the app-era day count "days computed", not a bare "d"', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    expect(screen.getByText('2026-04-28 → 2026-10-29 (125 days computed)')).toBeTruthy()
    expect(screen.queryByText(/\(125d\)/)).toBeNull()
  })

  // U6: a stacked list, not a table — nothing to clip or drop at 390px or 1440px
  it('is a stacked list: one entry per metric, no table and no column that can clip', () => {
    const { container } = render(<DataCoveragePanel coverageSummary={summary} />)
    expect(container.querySelector('table')).toBeNull()
    expect(container.querySelector('.overflow-x-auto, .overflow-auto')).toBeNull()
    const region = screen.getByRole('region', { name: 'Per-metric data coverage' })
    const items = within(region).getAllByRole('listitem')
    expect(items).toHaveLength(METRIC_KEYS.filter((k) => coverageFor(k)).length)
  })

  it('every entry keeps its metric, source, eras and reliable-from — nothing dropped', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    const items = within(screen.getByRole('region', { name: 'Per-metric data coverage' })).getAllByRole('listitem')
    for (const li of items) {
      expect(li.textContent).toContain('Sheet era')
      expect(li.textContent).toContain('App era')
      expect(li.textContent).toContain('Reliable from')
    }
    const first = METRIC_KEYS.map((k) => coverageFor(k)).find(Boolean)!
    expect(items[0].textContent).toContain(first.label)
    expect(items[0].textContent).toContain(first.source)
  })

  // F1: compact entries — the chip's popover holds the long note, so the entry must not print it as well.
  it('does not print a metric\'s caveat note in its entry — the chip popover holds it', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    const items = within(screen.getByRole('region', { name: 'Per-metric data coverage' })).getAllByRole('listitem')
    let withNote = 0
    for (const li of items) {
      const label = li.querySelector('span.font-medium')!.textContent!
      const key = METRIC_KEYS.find((k) => coverageFor(k)?.label === label)!
      const note = coverageFor(key)!.note
      if (!note) continue
      withNote += 1
      expect(li.textContent).not.toContain(note.slice(0, 60))
    }
    expect(withNote).toBeGreaterThan(5)
  })

  it('keeps the short source line and the quality chip on an entry whose note is not printed', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    const movementIn = coverageFor('movement_in')!
    const li = within(screen.getByRole('region', { name: 'Per-metric data coverage' })).getAllByRole('listitem')
      .find((el) => el.textContent?.includes(movementIn.label) && el.textContent.includes(movementIn.source))!
    expect(within(li).getByText(movementIn.source)).toBeTruthy()
    expect(within(li).getAllByRole('button').length).toBe(1)
    expect(li.textContent).not.toContain(movementIn.note!.slice(0, 60))
  })

  it('aligns entries to the top: no vertical centring on the row', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    const li = within(screen.getByRole('region', { name: 'Per-metric data coverage' })).getAllByRole('listitem')[0]
    expect(li.className).toContain('md:items-start')
    expect(li.className).not.toMatch(/items-center/)
  })

  it('shows the quality chip of a metric with a caveat inside its entry', () => {
    render(<DataCoveragePanel coverageSummary={summary} />)
    const movementIn = within(screen.getByRole('region', { name: 'Per-metric data coverage' })).getAllByRole('listitem')
      .find((li) => li.textContent?.includes(coverageFor('movement_in')!.label))!
    expect(within(movementIn).getAllByRole('button').length).toBeGreaterThan(0)
  })
})
