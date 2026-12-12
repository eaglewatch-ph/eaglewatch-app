import { describe, expect, it } from 'vitest'
import {
  buildTimelineSites,
  earliestIdofStarts,
  monthSteps,
  visibleSiteIds,
  type TimelineSite,
  type TimelineSourceRow,
} from './timelapse'

function row(over: Partial<TimelineSourceRow>): TimelineSourceRow {
  return {
    id: 'a', status: 'operational', start_date: null, end_date: null,
    created_at: '2026-01-15T03:00:00.000Z', ...over,
  }
}

describe('earliestIdofStarts', () => {
  it('keeps the earliest start per detachment, skipping nulls', () => {
    const m = earliestIdofStarts([
      { detachment_id: 'a', start_date: '2025-03-01' },
      { detachment_id: 'a', start_date: '2024-06-15' },
      { detachment_id: 'b', start_date: null },
      { detachment_id: null, start_date: '2020-01-01' },
    ])
    expect(m.get('a')).toBe('2024-06-15')
    expect(m.has('b')).toBe(false)
    expect(m.size).toBe(1)
  })
})

describe('buildTimelineSites', () => {
  it('prefers real start_date, then IDOF, then created_at — flagging inferred', () => {
    const idof = new Map([['b', '2024-02-01']])
    const sites = buildTimelineSites([
      row({ id: 'a', start_date: '2023-05-10' }),
      row({ id: 'b' }),
      row({ id: 'c' }),
    ], idof)
    expect(sites).toEqual<TimelineSite[]>([
      { id: 'a', start: '2023-05-10', end: null, inferred: false },
      { id: 'b', start: '2024-02-01', end: null, inferred: true },
      { id: 'c', start: '2026-01-15', end: null, inferred: true },
    ])
  })

  it('excludes terminated sites with no recorded end_date (cannot place closure)', () => {
    const sites = buildTimelineSites([
      row({ id: 'x', status: 'terminated' }),
      row({ id: 'y', status: 'terminated', start_date: '2022-01-01', end_date: '2024-09-30' }),
    ], new Map())
    expect(sites).toEqual([{ id: 'y', start: '2022-01-01', end: '2024-09-30', inferred: false }])
  })
})

describe('monthSteps', () => {
  it('runs inclusive from the earliest start month to the current month', () => {
    const sites: TimelineSite[] = [
      { id: 'a', start: '2025-11-20', end: null, inferred: false },
      { id: 'b', start: '2025-09-02', end: null, inferred: true },
    ]
    expect(monthSteps(sites, '2026-01-15')).toEqual([
      '2025-09', '2025-10', '2025-11', '2025-12', '2026-01',
    ])
  })

  it('returns [] for no sites', () => {
    expect(monthSteps([], '2026-01-15')).toEqual([])
  })
})

describe('visibleSiteIds', () => {
  const sites: TimelineSite[] = [
    { id: 'open', start: '2024-03-10', end: null, inferred: false },
    { id: 'closed', start: '2024-03-10', end: '2025-06-15', inferred: false },
  ]
  it('shows a site from its start month', () => {
    expect(visibleSiteIds(sites, '2024-03')).toEqual(new Set(['open', 'closed']))
    expect(visibleSiteIds(sites, '2024-02')).toEqual(new Set())
  })
  it('fades a site out from its end month', () => {
    expect(visibleSiteIds(sites, '2025-05')).toEqual(new Set(['open', 'closed']))
    expect(visibleSiteIds(sites, '2025-06')).toEqual(new Set(['open']))
    expect(visibleSiteIds(sites, '2026-01')).toEqual(new Set(['open']))
  })
})
