import { afterEach, describe, expect, it, vi } from 'vitest'
import { findDuplicateSASoundoff } from '../duplicate-check'

/** A fake PostgREST builder that records every filter call. */
function fakeDb() {
  const calls: Array<[string, ...unknown[]]> = []
  const q: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'eq', 'is', 'gte', 'lte', 'order', 'limit']) {
    q[m] = (...a: unknown[]) => { calls.push([m, ...a]); return q }
  }
  q.maybeSingle = async () => ({ data: null })
  return { db: q, calls }
}

afterEach(() => vi.useRealTimers())

describe('findDuplicateSASoundoff', () => {
  it('bounds a day-off by the Manila day, so a 7:41 AM repeat is caught', async () => {
    // 2026-08-23 07:41:51 PHT = 2026-08-22T23:41:51Z — the real repeat that got through.
    vi.useFakeTimers({ now: new Date('2026-08-22T23:42:00Z') })
    const { db, calls } = fakeDb()
    await findDuplicateSASoundoff(db, 'sa-1', 'day_off', null)
    expect(calls).toContainEqual(['gte', 'submitted_at', '2026-08-22T16:00:00.000Z'])
    expect(calls).toContainEqual(['lte', 'submitted_at', '2026-08-23T15:59:59.999Z'])
    // The earlier copy at 23:41:51Z sits inside that window.
    expect('2026-08-22T23:41:51.036Z' >= '2026-08-22T16:00:00.000Z').toBe(true)
  })

  it('keeps the 6-hour, same-shift window for start/end', async () => {
    vi.useFakeTimers({ now: new Date('2026-09-28T12:00:00Z') })
    const { db, calls } = fakeDb()
    await findDuplicateSASoundoff(db, 'sa-1', 'start', 'DS')
    expect(calls).toContainEqual(['gte', 'submitted_at', '2026-09-28T06:00:00.000Z'])
    expect(calls).toContainEqual(['eq', 'shift', 'DS'])
    expect(calls.some((c) => c[0] === 'lte')).toBe(false)
  })
})
