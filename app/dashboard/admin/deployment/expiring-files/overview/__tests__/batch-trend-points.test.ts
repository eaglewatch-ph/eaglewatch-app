import { describe, it, expect } from 'vitest'
import { toBacklogPoints, deltaPairLabel, duplicateDateNote } from '../BatchTrendSection'

const batch = (over: Record<string, unknown> = {}) => ({
  id: 'b1',
  importedAt: '2026-07-01T02:00:00.000Z',
  fileDate: '2026-07-01',
  stats: { totalExpiredActiveScope: 800 },
  ...over,
}) as never

describe('toBacklogPoints', () => {
  it('sorts oldest-first regardless of query order', () => {
    const out = toBacklogPoints([
      batch({ id: 'b2', fileDate: '2026-07-31', stats: { totalExpiredActiveScope: 700 } }),
      batch(),
    ])
    expect(out.map((p) => p.date)).toEqual(['2026-07-01', '2026-07-31'])
  })

  it('falls back to the PHT date of imported_at when file_date is null', () => {
    // 2026-07-01T18:00Z is 2026-07-02 in Manila.
    const out = toBacklogPoints([batch({ fileDate: null, importedAt: '2026-07-01T18:00:00.000Z' })])
    expect(out[0].date).toBe('2026-07-02')
  })

  it('drops batches with no recorded total', () => {
    expect(toBacklogPoints([batch({ stats: null }), batch({ stats: {} })])).toEqual([])
  })

  it('breaks a shared file_date on imported_at, not on the query order', () => {
    // getCommittedBatches returns imported_at DESC, and a date-only sort is
    // stable — so the newer of two same-date imports used to stay in front.
    const out = toBacklogPoints([
      batch({ id: 'newer', importedAt: '2026-08-05T02:00:00.000Z', stats: { totalExpiredActiveScope: 5900 } }),
      batch({ id: 'older', importedAt: '2026-07-27T02:00:00.000Z', stats: { totalExpiredActiveScope: 5069 } }),
    ])
    expect(out.map((p) => p.batchId)).toEqual(['older', 'newer'])
  })

  it('makes the vs-previous delta read +149 on the live four-import shape', () => {
    // Prod as of 2026-08-12, in the order the query returns it. Two batches
    // share file_date 2026-07-23; the delta must difference the LAST two
    // chronologically (5,900 -> 6,049), not the 07-23 pair (5,069 -> 6,049).
    const out = toBacklogPoints([
      batch({ id: 'd', fileDate: '2026-08-12', importedAt: '2026-08-12T09:09:00.000Z', stats: { totalExpiredActiveScope: 6049 } }),
      batch({ id: 'c', fileDate: '2026-07-23', importedAt: '2026-08-05T02:00:00.000Z', stats: { totalExpiredActiveScope: 5900 } }),
      batch({ id: 'b', fileDate: '2026-07-23', importedAt: '2026-07-27T02:00:00.000Z', stats: { totalExpiredActiveScope: 5069 } }),
      batch({ id: 'a', fileDate: '2026-07-16', importedAt: '2026-07-20T02:00:00.000Z', stats: { totalExpiredActiveScope: 5181 } }),
    ])
    expect(out.map((p) => p.total)).toEqual([5181, 5069, 5900, 6049])
    expect(out[out.length - 1].total - out[out.length - 2].total).toBe(149)
  })
})

describe('deltaPairLabel', () => {
  const point = (date: string, importedAt: string) =>
    ({ batchId: date + importedAt, date, importedAt, total: 0 })

  it('names both as-of dates', () => {
    expect(
      deltaPairLabel(point('2026-07-23', '2026-08-05T02:00:00.000Z'), point('2026-08-12', '2026-08-12T09:09:00.000Z')),
    ).toBe('Jul 23, 2026 → Aug 12, 2026')
  })

  it('falls back to commit dates when both imports share one as-of date', () => {
    // Reading "Jul 23, 2026 → Jul 23, 2026" would look like a list compared
    // with itself — this is the pair that produced the +980 delta.
    expect(
      deltaPairLabel(point('2026-07-23', '2026-07-27T02:00:00.000Z'), point('2026-07-23', '2026-08-05T02:00:00.000Z')),
    ).toBe('both Jul 23, 2026 · imported Jul 27, 2026 → Aug 5, 2026')
  })

  it('reads imported_at in Manila time (same-date branch)', () => {
    // 2026-08-05T18:00Z is already Aug 6 in Manila.
    expect(
      deltaPairLabel(point('2026-07-23', '2026-07-27T02:00:00.000Z'), point('2026-07-23', '2026-08-05T18:00:00.000Z')),
    ).toContain('→ Aug 6, 2026')
  })
})

describe('duplicateDateNote', () => {
  const at = (date: string, i = 0) =>
    ({ batchId: `${date}-${i}`, date, importedAt: `${date}T0${i}:00:00.000Z`, total: 0 })

  it('says nothing when every import has its own date', () => {
    expect(duplicateDateNote([at('2026-07-16'), at('2026-08-12')])).toBeNull()
  })

  it('names the date the live history doubled up on', () => {
    expect(
      duplicateDateNote([at('2026-07-16'), at('2026-07-23', 1), at('2026-07-23', 2), at('2026-08-12')]),
    ).toBe('Jul 23, 2026 was imported twice — both sit on one point of the line.')
  })

  it('counts beyond two', () => {
    expect(duplicateDateNote([at('2026-07-23', 1), at('2026-07-23', 2), at('2026-07-23', 3)])).toBe(
      'Jul 23, 2026 was imported 3 times — all sit on one point of the line.',
    )
  })

  it('names two repeated dates', () => {
    expect(
      duplicateDateNote([at('2026-07-23', 1), at('2026-07-23', 2), at('2026-08-02', 1), at('2026-08-02', 2)]),
    ).toBe(
      'Jul 23, 2026 and Aug 2, 2026 were each imported more than once — repeated dates share a point on the line.',
    )
  })

  it('summarises a third repeated date rather than listing everything', () => {
    const note = duplicateDateNote([
      at('2026-07-23', 1), at('2026-07-23', 2),
      at('2026-08-02', 1), at('2026-08-02', 2),
      at('2026-09-11', 1), at('2026-09-11', 2),
    ])!
    expect(note).toContain('Jul 23, 2026, Aug 2, 2026 and 1 more date')
  })
})
