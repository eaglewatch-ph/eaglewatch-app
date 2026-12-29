import { describe, it, expect } from 'vitest'
import {
  aggregateArrivalCompliance,
  computeChronicOffenders,
  summarizeDetachmentCompliance,
  arrivalWindowRange,
} from '@/lib/deployment-soundoff/compliance'
import type { ArrivalObligationRow } from '@/lib/deployment-soundoff/read'

// Minimal row factory — only the fields the aggregator reads.
function row(p: {
  movementId: string; guardId: string; detachmentId: string
  state: 'pending' | 'overdue' | 'confirmed'; late?: boolean; minutesLate?: number | null
  effectiveDate: string
}): ArrivalObligationRow {
  return {
    movementId: p.movementId, guardId: p.guardId, guardName: `G-${p.guardId}`, guardCode: null,
    guardUserId: null, detachmentId: p.detachmentId, detachmentName: `D-${p.detachmentId}`,
    shift: 'DS', effectiveDate: p.effectiveDate, acknowledgedAt: `${p.effectiveDate}T06:00:00.000Z`,
    status: {
      state: p.state, late: p.late ?? false, minutesLate: p.minutesLate ?? null,
      satisfiedBy: null, satisfiedAt: null,
      expectedArrival: `${p.effectiveDate}T06:00:00.000Z`, deadline: `${p.effectiveDate}T08:00:00.000Z`,
    },
    explicitSoundoffId: null, recordedByName: null, recordedByRole: null,
    overdueNotifiedAt: null, reminderSentAt: null, escalatedNotifiedAt: null,
    officerEscalatedAt: null, reminderMinutes: 30,
    escalationTier1Minutes: 120, escalationTier2Minutes: 1440,
    verifiedLatitude: null, verifiedLongitude: null, verifiedPhotoUrl: null, verifiedPhotoLostAt: null,
  }
}

describe('aggregateArrivalCompliance', () => {
  it('counts missed / late / onTime per (guard, detachment) and skips pending', () => {
    const rows = [
      row({ movementId: 'm1', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-01' }),
      row({ movementId: 'm2', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-03' }),
      row({ movementId: 'm3', guardId: 'g1', detachmentId: 'd1', state: 'confirmed', late: true, minutesLate: 45, effectiveDate: '2026-06-04' }),
      row({ movementId: 'm4', guardId: 'g1', detachmentId: 'd1', state: 'confirmed', late: false, effectiveDate: '2026-06-05' }),
      row({ movementId: 'm5', guardId: 'g1', detachmentId: 'd1', state: 'pending', effectiveDate: '2026-06-06' }),
    ]
    const [agg] = aggregateArrivalCompliance(rows)
    expect(agg.total).toBe(4) // pending excluded
    expect(agg.missed.map((m) => m.movementId)).toEqual(['m1', 'm2'])
    expect(agg.late).toHaveLength(1)
    expect(agg.late[0].minutesLate).toBe(45)
    expect(agg.onTime).toBe(1)
    expect(agg.lastMissedDate).toBe('2026-06-03')
  })

  // Failure caught: a site that started its DAR weeks later scoring every guard "on time" for an arrival nobody recorded.
  it('leaves an unrecorded arrival out of the totals', () => {
    const seen = row({ movementId: 'm1', guardId: 'g1', detachmentId: 'd1', state: 'confirmed', effectiveDate: '2026-06-01' })
    seen.status.arrivalUnrecorded = true
    expect(aggregateArrivalCompliance([seen])).toEqual([])
  })

  it('separates by detachment', () => {
    const rows = [
      row({ movementId: 'm1', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-01' }),
      row({ movementId: 'm2', guardId: 'g1', detachmentId: 'd2', state: 'overdue', effectiveDate: '2026-06-01' }),
    ]
    expect(aggregateArrivalCompliance(rows)).toHaveLength(2)
  })
})

describe('computeChronicOffenders', () => {
  const base = aggregateArrivalCompliance([
    row({ movementId: 'm1', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-01' }),
    row({ movementId: 'm2', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-02' }),
    row({ movementId: 'm3', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-03' }),
  ])
  it('flags a guard at or above the threshold', () => {
    const out = computeChronicOffenders(base, { missedThreshold: 3, claimedMovementIds: new Set() })
    expect(out).toHaveLength(1)
    expect(out[0].unclaimedMissed).toHaveLength(3)
  })
  it('excludes already-claimed misses from the count', () => {
    const out = computeChronicOffenders(base, { missedThreshold: 3, claimedMovementIds: new Set(['m1']) })
    expect(out).toHaveLength(0) // only 2 unclaimed → below threshold
  })
  it('does not flag below threshold', () => {
    expect(computeChronicOffenders(base, { missedThreshold: 4, claimedMovementIds: new Set() })).toHaveLength(0)
  })
})

describe('summarizeDetachmentCompliance', () => {
  it('computes per-detachment rates', () => {
    const aggs = aggregateArrivalCompliance([
      row({ movementId: 'm1', guardId: 'g1', detachmentId: 'd1', state: 'overdue', effectiveDate: '2026-06-01' }),
      row({ movementId: 'm2', guardId: 'g2', detachmentId: 'd1', state: 'confirmed', late: false, effectiveDate: '2026-06-01' }),
      row({ movementId: 'm3', guardId: 'g3', detachmentId: 'd1', state: 'confirmed', late: false, effectiveDate: '2026-06-01' }),
      row({ movementId: 'm4', guardId: 'g4', detachmentId: 'd1', state: 'confirmed', late: false, effectiveDate: '2026-06-01' }),
    ])
    const [d] = summarizeDetachmentCompliance(aggs)
    expect(d.totalObligations).toBe(4)
    expect(d.missedCount).toBe(1)
    expect(d.missedRate).toBeCloseTo(0.25)
  })
})

describe('arrivalWindowRange', () => {
  it('produces an inclusive N-day window ending today', () => {
    expect(arrivalWindowRange(30, '2026-06-30')).toEqual({ from: '2026-06-01', to: '2026-06-30' })
  })
})
