// lib/doc201/movement.test.ts
import { describe, it, expect } from 'vitest'
import { computeMovementSummary, type MovementEventSlim } from './movement'

const IMPORT_DATE = '2026-08-01'
const ev = (
  kind: MovementEventSlim['kind'],
  employeeId: string,
  oldExpiry: string | null,
  newExpiry: string | null,
): MovementEventSlim => ({ kind, employeeId, oldExpiry, newExpiry })

describe('computeMovementSummary', () => {
  it('balances the reconciliation: baseline + newlyExpired + backlog − renewedCleared − leftScope = current', () => {
    const events = [
      // 3 renewed docs across 2 guards; 2 cleared a past expiry, 1 was future→future
      ev('renewed', 'g1', '2026-05-01', '2027-05-01'),
      ev('renewed', 'g1', '2026-06-01', '2027-06-01'),
      ev('renewed', 'g2', '2026-09-01', '2027-09-01'),
      // 4 newly expired docs across 3 guards
      ev('newly_expired', 'g3', '2026-07-15', '2026-07-15'),
      ev('newly_expired', 'g4', '2026-07-20', '2026-07-20'),
      ev('newly_expired', 'g4', '2026-07-21', '2026-07-21'),
      ev('newly_expired', 'g5', '2026-07-01', '2026-07-01'),
      // 2 backlog docs (new records already expired) on 1 new guard
      ev('new_record', 'g6', null, '2025-01-01'),
      ev('new_record', 'g6', null, '2025-06-01'),
      // 1 new record with a future date — NOT backlog
      ev('new_record', 'g7', null, '2027-01-01'),
    ]
    const s = computeMovementSummary(
      { totalExpired: 5181 },
      { totalExpired: 5178 },
      events,
      IMPORT_DATE,
    )
    expect(s.renewedDocs).toBe(3)
    expect(s.renewedGuards).toBe(2)
    expect(s.renewedClearedDocs).toBe(2) // only the two past→future renewals reduce the expired total
    expect(s.newlyExpiredDocs).toBe(4)
    expect(s.newlyExpiredGuards).toBe(3)
    expect(s.backlogDocs).toBe(2)
    expect(s.backlogGuards).toBe(1)
    expect(s.netChange).toBe(-3)
    // leftScope = 5181 + 4 + 2 − 2 − 5178 = 7
    expect(s.leftScope).toBe(7)
    // reconciliation running totals land exactly on current
    const last = s.reconciliation[s.reconciliation.length - 1]
    expect(last.running).toBe(5178)
  })

  it('a renewal that stays in the past (old past → new still past) does not count as cleared', () => {
    const s = computeMovementSummary(
      { totalExpired: 10 },
      { totalExpired: 10 },
      [ev('renewed', 'g1', '2020-01-01', '2021-01-01')],
      IMPORT_DATE,
    )
    expect(s.renewedDocs).toBe(1)
    expect(s.renewedClearedDocs).toBe(0)
    expect(s.leftScope).toBe(0)
  })

  it('zero-movement import reconciles with all zeros', () => {
    const s = computeMovementSummary({ totalExpired: 100 }, { totalExpired: 100 }, [], IMPORT_DATE)
    expect(s.leftScope).toBe(0)
    expect(s.netChange).toBe(0)
    expect(s.reconciliation[0].running).toBe(100)
  })

  it('negative residual (unexplained rise in expired total) shows a sign-aware re-entry row', () => {
    // e.g. a terminal guard re-entering active scope with an untouched already-expired
    // record generates NO event, so currentTotal rises unaccounted → residual negative.
    const s = computeMovementSummary({ totalExpired: 100 }, { totalExpired: 105 }, [], IMPORT_DATE)
    expect(s.leftScope).toBe(-5)
    const last = s.reconciliation[s.reconciliation.length - 1]
    expect(last.delta).toBe(5)
    expect(last.label).toBe('Re-entered scope / other adjustments')
    expect(last.running).toBe(105)
  })

  it('boundary day: oldExpiry === importDate is not cleared; newExpiry === importDate is not backlog', () => {
    const s = computeMovementSummary(
      { totalExpired: 10 },
      { totalExpired: 10 },
      [
        // old expiry ON the import date is not yet past → not cleared (strict <)
        ev('renewed', 'g1', IMPORT_DATE, '2027-01-01'),
        // new record expiring ON the import date is not yet past → not backlog
        ev('new_record', 'g2', null, IMPORT_DATE),
      ],
      IMPORT_DATE,
    )
    expect(s.renewedDocs).toBe(1)
    expect(s.renewedClearedDocs).toBe(0)
    expect(s.backlogDocs).toBe(0)
    expect(s.backlogGuards).toBe(0)
    expect(s.leftScope).toBe(0)
    const last = s.reconciliation[s.reconciliation.length - 1]
    expect(last.label).toBe('Left active scope (terminal / departed guards)')
    expect(last.running).toBe(10)
  })

  // Failure caught: an uncounted total read as 0, showing a fall of thousands of expired documents that never happened (#829).
  it.each([
    ['current', 5181, null],
    ['previous', null, 5178],
  ])('compares nothing when the %s total could not be counted, keeping the event figures', (_, prevTotal, currentTotal) => {
    const s = computeMovementSummary(
      { totalExpired: prevTotal },
      { totalExpired: currentTotal },
      [
        ev('renewed', 'g1', '2026-05-01', '2027-05-01'),
        ev('newly_expired', 'g2', '2026-07-15', '2026-07-15'),
        ev('new_record', 'g3', null, '2025-01-01'),
      ],
      IMPORT_DATE,
    )
    expect(s).toMatchObject({
      prevTotal, currentTotal, netChange: null, leftScope: null, reconciliation: [],
      renewedClearedDocs: 1, newlyExpiredDocs: 1, backlogDocs: 1,
    })
  })
})
