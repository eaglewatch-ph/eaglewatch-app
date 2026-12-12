import { describe, it, expect } from 'vitest'
import { timelineWithin } from '../timeline'

const row = (id: string, submitted_at: string, extra: Record<string, unknown> = {}) => ({ id, type: 'start', submitted_at, ...extra })

describe('timelineWithin (the in-memory twin of loadSaTimelineAround\'s +-window)', () => {
  const AROUND = '2026-05-10T00:00:00Z'
  it('keeps rows from daysBack before to daysAhead after, inclusive, and drops the rest', () => {
    const rows = [
      row('before', '2026-05-07T23:59:59Z'),
      row('lo-edge', '2026-05-08T00:00:00Z'),
      row('mid', '2026-05-10T05:00:00Z'),
      row('hi-edge', '2026-05-12T00:00:00Z'),
      row('after', '2026-05-12T00:00:01Z'),
    ]
    expect(timelineWithin(rows, AROUND, { daysBack: 2, daysAhead: 2 }).map((r) => r.id)).toEqual(['lo-edge', 'mid', 'hi-edge'])
  })
  it('compares microseconds, like Postgres (a row a hair past the bound is out)', () => {
    expect(timelineWithin([row('x', '2026-05-12T00:00:00.000500+00:00')], AROUND, { daysBack: 2, daysAhead: 2 })).toEqual([])
  })
  it('projects to timeline entries only (no extra columns leak into the planner)', () => {
    expect(timelineWithin([row('a', '2026-05-10T01:00:00Z', { sa_id: 'sa1', deleted_at: null })], AROUND, { daysBack: 2, daysAhead: 2 }))
      .toEqual([{ id: 'a', type: 'start', submitted_at: '2026-05-10T01:00:00Z' }])
  })
  it('an unparseable anchor yields nothing', () => {
    expect(timelineWithin([row('a', '2026-05-10T01:00:00Z')], 'not a date')).toEqual([])
  })
})
