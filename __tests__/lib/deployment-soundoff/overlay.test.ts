import { describe, it, expect } from 'vitest'
import { reduceOpenObligationsToOverlay, computeIsRedeployment, type ArrivalOverlay } from '@/lib/deployment-soundoff/overlay'
import type { ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import type { ArrivalState } from '@/lib/deployment-soundoff/arrival-status'

function row(o: {
  guardId: string
  state: ArrivalState
  movementId?: string
  detachmentId?: string | null
  detachmentName?: string | null
  deadline?: string
}): ArrivalObligationRow {
  return {
    movementId: o.movementId ?? `m-${o.guardId}-${o.state}`,
    guardId: o.guardId,
    guardName: '',
    guardCode: null,
    guardUserId: null,
    detachmentId: o.detachmentId ?? 'det1',
    detachmentName: o.detachmentName ?? 'Det 1',
    shift: 'DS',
    effectiveDate: '2026-06-04',
    acknowledgedAt: '2026-06-04T00:00:00.000Z',
    status: {
      state: o.state,
      late: false,
      minutesLate: null,
      satisfiedBy: null,
      satisfiedAt: null,
      expectedArrival: '2026-06-04T22:00:00.000Z',
      deadline: o.deadline ?? '2026-06-05T00:00:00.000Z',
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

describe('reduceOpenObligationsToOverlay', () => {
  it('keeps only pending/overdue (drops confirmed)', () => {
    const m = reduceOpenObligationsToOverlay([
      row({ guardId: 'g1', state: 'confirmed' }),
      row({ guardId: 'g2', state: 'pending' }),
    ])
    expect(m.has('g1')).toBe(false)
    expect(m.get('g2')?.state).toBe('pending')
  })

  it('most-urgent wins when a guard has multiple open obligations (overdue > pending)', () => {
    const m = reduceOpenObligationsToOverlay([
      row({ guardId: 'g1', state: 'pending', detachmentName: 'P' }),
      row({ guardId: 'g1', state: 'overdue', detachmentName: 'O' }),
    ])
    expect(m.get('g1')?.state).toBe('overdue')
    expect(m.get('g1')?.detachmentName).toBe('O')
  })

  it('maps row fields into the overlay shape', () => {
    const m = reduceOpenObligationsToOverlay([
      row({ guardId: 'g1', state: 'pending', detachmentId: 'detX', detachmentName: 'Store X', deadline: '2026-06-05T01:00:00.000Z' }),
    ])
    expect(m.get('g1')).toEqual({
      state: 'pending',
      detachmentId: 'detX',
      detachmentName: 'Store X',
      shift: 'DS',
      effectiveDate: '2026-06-04',
      deadline: '2026-06-05T01:00:00.000Z',
    })
  })

  it('returns an empty map for no open rows', () => {
    expect(reduceOpenObligationsToOverlay([]).size).toBe(0)
  })
})

describe('computeIsRedeployment', () => {
  const ov = (detachmentId: string | null): ArrivalOverlay => ({
    state: 'pending', detachmentId, detachmentName: detachmentId, shift: 'DS',
    effectiveDate: '2026-06-04', deadline: '2026-06-05T00:00:00.000Z',
  })
  it('different current post → true', () => {
    expect(computeIsRedeployment(ov('B'), 'A')).toBe(true)
  })
  it('same post → false', () => {
    expect(computeIsRedeployment(ov('A'), 'A')).toBe(false)
  })
  it('overlay has no detachment → false', () => {
    expect(computeIsRedeployment(ov(null), 'A')).toBe(false)
  })
  it('guard has no current post → false (first deployment, not redeployment)', () => {
    expect(computeIsRedeployment(ov('B'), null)).toBe(false)
  })
})
