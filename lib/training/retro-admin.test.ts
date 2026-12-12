// lib/training/retro-admin.test.ts
import { describe, it, expect } from 'vitest'
import { aggregateRetroImpact, type RetroGuardEval } from './retro-admin'

const ev = (over: Partial<RetroGuardEval>): RetroGuardEval => ({
  employeeId: 'e', fullName: 'G', guardCode: null, detachmentName: null,
  locked: false, withinGrace: false, reason: null, curriculumName: null, graceEndsAt: null, ...over,
})

describe('aggregateRetroImpact', () => {
  it('buckets locked / within-grace / compliant and lists locked guards', () => {
    const r = aggregateRetroImpact([
      ev({ employeeId: '1', locked: true, reason: 'overdue', curriculumName: 'FL' }),
      ev({ employeeId: '2', withinGrace: true, reason: 'incomplete', curriculumName: 'FL' }),
      ev({ employeeId: '3' }), // compliant
    ])
    expect(r.locked).toBe(1)
    expect(r.withinGrace).toBe(1)
    expect(r.compliant).toBe(1)
    expect(r.lockedGuards.map((g) => g.employeeId)).toEqual(['1'])
  })
})
