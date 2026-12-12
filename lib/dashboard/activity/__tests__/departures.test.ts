// lib/dashboard/activity/__tests__/departures.test.ts
// Fix 2 of the 2026-07-27 episode-date-integrity spec: the activity feed's
// departure source used to accept every row with a non-null exit_reason, which
// let the 862 prior-guard-code markers through as "<Guard Name> — unknown_legacy",
// and deduped on a non-unique `created_at` — so a tie could silently replace a
// guard's real resignation with the placeholder.
import { describe, it, expect } from 'vitest'
import { isFeedDeparture, dedupeDeparturesByGuard } from '../queries'

describe('isFeedDeparture', () => {
  it('keeps a real terminal close', () => {
    expect(isFeedDeparture({ exit_reason: 'resigned', end_date: '2026-06-10' })).toBe(true)
  })

  it('excludes the unknown_legacy prior-code marker', () => {
    // These carry a non-null exit_reason but are not departures at all.
    expect(isFeedDeparture({ exit_reason: 'unknown_legacy', end_date: '2026-05-27' })).toBe(false)
  })

  it('excludes a close with no exit date', () => {
    expect(isFeedDeparture({ exit_reason: 'dismissed', end_date: null })).toBe(false)
  })

  it('excludes an open episode', () => {
    expect(isFeedDeparture({ exit_reason: null, end_date: null })).toBe(false)
  })
})

describe('dedupeDeparturesByGuard', () => {
  const guard = 'emp-1'
  // The 2026-05-27 backfill inserted the legacy marker in the SAME transaction
  // as the real close, so created_at ties are real, not hypothetical.
  const tied = '2026-05-27T09:00:00.000Z'
  const rowA = { id: 'aaa', employee_id: guard, created_at: tied, exit_reason: 'resigned', end_date: '2026-05-20' }
  const rowB = { id: 'zzz', employee_id: guard, created_at: tied, exit_reason: 'dismissed', end_date: '2026-05-22' }

  it('returns one row per guard', () => {
    const out = dedupeDeparturesByGuard([rowA, rowB], 25)
    expect(out).toHaveLength(1)
  })

  it('breaks a created_at tie deterministically, whatever order the rows arrive in', () => {
    const forwards = dedupeDeparturesByGuard([rowA, rowB], 25)[0].id
    const backwards = dedupeDeparturesByGuard([rowB, rowA], 25)[0].id
    expect(forwards).toBe(backwards)
    // Descending order on (created_at, id) => the higher id wins the tie.
    expect(forwards).toBe('zzz')
  })

  it('prefers the newer close when created_at differs', () => {
    const older = { ...rowA, created_at: '2026-05-01T00:00:00.000Z' }
    const newer = { ...rowB, created_at: '2026-06-01T00:00:00.000Z' }
    expect(dedupeDeparturesByGuard([older, newer], 25)[0].id).toBe(newer.id)
  })

  it('keeps distinct guards and honours the limit', () => {
    const rows = ['e1', 'e2', 'e3'].map((e, i) => ({
      id: `id-${i}`, employee_id: e, created_at: `2026-06-0${i + 1}T00:00:00.000Z`,
      exit_reason: 'resigned', end_date: '2026-06-01',
    }))
    expect(dedupeDeparturesByGuard(rows, 25)).toHaveLength(3)
    expect(dedupeDeparturesByGuard(rows, 2)).toHaveLength(2)
  })

  it('never drops rows with no employee_id', () => {
    const rows = [
      { id: 'x', employee_id: null, created_at: '2026-06-02T00:00:00.000Z' },
      { id: 'y', employee_id: null, created_at: '2026-06-01T00:00:00.000Z' },
    ]
    expect(dedupeDeparturesByGuard(rows, 25)).toHaveLength(2)
  })

  it('does not mutate the caller’s array', () => {
    const rows = [rowA, rowB]
    const snapshot = rows.map((r) => r.id)
    dedupeDeparturesByGuard(rows, 25)
    expect(rows.map((r) => r.id)).toEqual(snapshot)
  })
})
