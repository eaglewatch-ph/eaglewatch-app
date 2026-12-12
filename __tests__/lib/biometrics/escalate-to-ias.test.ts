// __tests__/lib/biometrics/escalate-to-ias.test.ts
import { describe, it, expect } from 'vitest'
import { prefillIASFromViolation } from '@/lib/biometrics/escalate-to-ias'

describe('prefillIASFromViolation', () => {
  it('pre-fills Section A 5W for tardiness_duty', () => {
    const draft = prefillIASFromViolation({
      violation: {
        id: 'V1', guard_id: 'EMP-G1', detachment_id: 'DET-A',
        work_date: '2026-02-05', shift: 'DS',
        violation_type: 'tardiness_duty',
        violation_data: { minutesLate: 10, shiftStartPHT: '07:00', scanInAt: '2026-02-05T07:10:00+08:00' },
      },
      guardFullName: 'Tito Nene',
      detachmentName: 'Inoza Tower',
    })
    expect(draft.deviation).toContain('Tardiness')
    expect(draft.incident_who).toBe('Tito Nene')
    expect(draft.incident_what).toContain('10 minutes late')
    expect(draft.incident_what).toContain('Expected 07:00 on DS shift')
    expect(draft.incident_where).toBe('Inoza Tower')
    expect(draft.incident_when).toBe('2026-02-05T00:00:00+08:00')
  })

  it('pre-fills Section A for no_time_in', () => {
    const draft = prefillIASFromViolation({
      violation: {
        id: 'V2', guard_id: 'EMP-G2', detachment_id: 'DET-A',
        work_date: '2026-02-06', shift: 'NS',
        violation_type: 'no_time_in',
        violation_data: { darTimeIn: '2026-02-06T19:00:00+08:00', scanOutAt: '2026-02-07T07:05:00+08:00' },
      },
      guardFullName: 'Rodel Nilda',
      detachmentName: 'Inoza Tower',
    })
    expect(draft.incident_what).toContain('No biometric time-in')
    expect(draft.deviation).toContain('Time-keeping')
  })
})
