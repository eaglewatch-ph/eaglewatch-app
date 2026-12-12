import { describe, it, expect } from 'vitest'
import { compareArrivalUrgency, type ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import type { ArrivalState } from '@/lib/deployment-soundoff/arrival-status'

function row(movementId: string, state: ArrivalState, deadline: string): ArrivalObligationRow {
  return {
    movementId,
    guardId: 'g-' + movementId,
    guardName: 'Guard ' + movementId,
    guardCode: null,
    guardUserId: null,
    detachmentId: null,
    detachmentName: null,
    shift: null,
    effectiveDate: '2026-06-02',
    acknowledgedAt: '2026-06-02T00:00:00.000Z',
    status: {
      state,
      late: false,
      minutesLate: null,
      satisfiedBy: null,
      satisfiedAt: null,
      expectedArrival: '2026-06-02T06:00:00.000Z',
      deadline,
    },
    explicitSoundoffId: null,
    recordedByName: null,
    recordedByRole: null,
    overdueNotifiedAt: null,
    reminderSentAt: null,
    escalatedNotifiedAt: null,
    officerEscalatedAt: null,
    reminderMinutes: 30,
    escalationTier1Minutes: 120,
    escalationTier2Minutes: 1440,
    verifiedLatitude: null,
    verifiedLongitude: null,
    verifiedPhotoUrl: null, verifiedPhotoLostAt: null,
  }
}

describe('compareArrivalUrgency', () => {
  it('ranks overdue before pending before confirmed, regardless of deadline', () => {
    const confirmed = row('a', 'confirmed', '2026-06-02T01:00:00.000Z') // earliest deadline
    const pending = row('b', 'pending', '2026-06-02T20:00:00.000Z')
    const overdue = row('c', 'overdue', '2026-06-02T23:00:00.000Z') // latest deadline
    const sorted = [confirmed, pending, overdue].sort(compareArrivalUrgency)
    expect(sorted.map((r) => r.movementId)).toEqual(['c', 'b', 'a'])
  })

  it('within the same state, the earliest deadline (most overdue) comes first', () => {
    const later = row('x', 'overdue', '2026-06-02T10:00:00.000Z')
    const earlier = row('y', 'overdue', '2026-06-02T08:00:00.000Z')
    const sorted = [later, earlier].sort(compareArrivalUrgency)
    expect(sorted.map((r) => r.movementId)).toEqual(['y', 'x'])
  })

  it('is deterministic (movementId tiebreak) when state + deadline are equal', () => {
    const d = '2026-06-02T08:00:00.000Z'
    const b = row('b', 'overdue', d)
    const a = row('a', 'overdue', d)
    const sorted = [b, a].sort(compareArrivalUrgency)
    expect(sorted.map((r) => r.movementId)).toEqual(['a', 'b'])
  })

  it('produces a stable most-urgent-first ordering across a mixed set', () => {
    const rows = [
      row('confirmed-late', 'confirmed', '2026-06-02T02:00:00.000Z'),
      row('pending-soon', 'pending', '2026-06-02T19:00:00.000Z'),
      row('pending-later', 'pending', '2026-06-02T21:00:00.000Z'),
      row('overdue-fresh', 'overdue', '2026-06-02T11:00:00.000Z'),
      row('overdue-stale', 'overdue', '2026-06-02T07:00:00.000Z'),
    ]
    const sorted = rows.slice().sort(compareArrivalUrgency)
    expect(sorted.map((r) => r.movementId)).toEqual([
      'overdue-stale',
      'overdue-fresh',
      'pending-soon',
      'pending-later',
      'confirmed-late',
    ])
  })
})
