import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import DataBehindBanner from './DataBehindBanner'
import { computeDoc201Freshness } from '@/lib/doc201/freshness'
import { dataBehindLine, importStaleness } from '@/lib/doc201/freshness-labels'

afterEach(cleanup)

const none = { stopped: 0, superseded: 0 }
const current = computeDoc201Freshness([{ importDate: '2026-11-12', fileDate: '2026-11-12', absentColumns: [] }])
// The newest export dropped APE: that column is behind the newest list.
const lagging = computeDoc201Freshness([
  { importDate: '2026-11-12', fileDate: '2026-11-12', absentColumns: ['medical_cert'] },
  { importDate: '2026-11-05', fileDate: '2026-11-05', absentColumns: [] },
])

describe('dataBehindLine', () => {
  it('is null when everything is current', () => {
    expect(dataBehindLine({ freshness: current, today: '2026-11-13', unfinished: none })).toBeNull()
  })

  it('is null when nothing was ever imported (no claim either way)', () => {
    expect(dataBehindLine({ freshness: computeDoc201Freshness([]), today: '2026-11-13', unfinished: none })).toBeNull()
  })

  it('flags a stale newest import using the shared threshold', () => {
    // The threshold is 21 days: 21 is still fine, 22 is stale.
    expect(dataBehindLine({ freshness: current, today: '2026-12-03', unfinished: none })).toBeNull()
    expect(dataBehindLine({ freshness: current, today: '2026-12-04', unfinished: none })).toMatch(/newest import is 22 days ago/)
    expect(importStaleness(current, '2026-12-04')).toEqual({ daysAgo: 22, stale: true })
    expect(importStaleness(current, '2026-11-13')?.stale).toBe(false)
  })

  it('flags a lagging column', () => {
    expect(lagging.lagging.length).toBeGreaterThan(0)
    expect(dataBehindLine({ freshness: lagging, today: '2026-11-13', unfinished: none })).toMatch(/APE.* behind the newest list/)
  })

  it('flags a stopped import even before any import committed', () => {
    expect(dataBehindLine({ freshness: computeDoc201Freshness([]), today: '2026-11-13', unfinished: { stopped: 1, superseded: 0 } }))
      .toMatch(/an import didn't finish/)
    expect(dataBehindLine({ freshness: current, today: '2026-11-13', unfinished: { stopped: 1, superseded: 1 } }))
      .toMatch(/2 imports didn't finish/)
  })
})

describe('DataBehindBanner', () => {
  it('shows the line with a link to the freshness anchor', () => {
    render(<DataBehindBanner text="Some data is behind: APE is behind the newest list." />)
    expect(screen.getByRole('status').textContent).toContain('Some data is behind')
    expect(screen.getByRole('link', { name: 'Check if the data is up to date' }).getAttribute('href')).toBe('#freshness')
  })
})
