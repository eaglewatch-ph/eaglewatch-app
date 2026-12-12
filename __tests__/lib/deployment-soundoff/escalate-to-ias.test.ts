import { describe, it, expect } from 'vitest'
import {
  prefillIASFromArrivalChronic,
  buildChronicNarrative,
  ARRIVAL_CHRONIC_DEVIATION,
  ARRIVAL_CHRONIC_OFFENSE,
} from '@/lib/deployment-soundoff/escalate-to-ias'

describe('buildChronicNarrative', () => {
  it('lists missed charges and late context', () => {
    const s = buildChronicNarrative({
      windowDays: 30,
      missed: [
        { effectiveDate: '2026-06-01', shift: 'DS', deadline: '2026-06-01T08:00:00Z' },
        { effectiveDate: '2026-06-03', shift: 'NS', deadline: '2026-06-03T20:00:00Z' },
      ],
      late: [{ effectiveDate: '2026-06-05', shift: 'DS', minutesLate: 45 }],
    })
    expect(s).toContain('2 occasion')
    expect(s).toContain('Jun 1')
    expect(s).toContain('Jun 3')
    expect(s).toContain('late on 1')
    expect(s).toContain('+45m')
  })
  it('omits the late clause when there is no late context', () => {
    const s = buildChronicNarrative({ windowDays: 30, missed: [{ effectiveDate: '2026-06-01', shift: 'DS', deadline: 'x' }], late: [] })
    expect(s).not.toContain('late on')
  })
})

describe('prefillIASFromArrivalChronic', () => {
  it('maps to an IasRecordDraft with the chronic deviation/offense and earliest-date anchor', () => {
    const d = prefillIASFromArrivalChronic({
      guardId: 'g1', guardName: 'Juan Dela Cruz', detachmentId: 'd1', detachmentName: 'McDo 7th Ave',
      windowDays: 30,
      missed: [
        { effectiveDate: '2026-06-03', shift: 'NS', deadline: 'x' },
        { effectiveDate: '2026-06-01', shift: 'DS', deadline: 'x' },
      ],
      late: [],
    })
    expect(d.guard_id).toBe('g1')
    expect(d.detachment_id).toBe('d1')
    expect(d.deviation).toBe(ARRIVAL_CHRONIC_DEVIATION)
    expect(d.offense).toBe(ARRIVAL_CHRONIC_OFFENSE)
    expect(d.incident_who).toBe('Juan Dela Cruz')
    expect(d.incident_where).toBe('McDo 7th Ave')
    expect(d.incident_when).toBe('2026-06-01T00:00:00+08:00') // earliest claimed
    expect(d.incident_why).toContain('investigation')
  })
  it('honors a narrative override', () => {
    const d = prefillIASFromArrivalChronic({
      guardId: 'g1', guardName: 'X', detachmentId: 'd1', detachmentName: 'D',
      windowDays: 30, missed: [{ effectiveDate: '2026-06-01', shift: 'DS', deadline: 'x' }], late: [],
      narrativeOverride: 'Custom narrative.',
    })
    expect(d.incident_what).toBe('Custom narrative.')
  })
})
