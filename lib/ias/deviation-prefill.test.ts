import { describe, it, expect } from 'vitest'
import { prefillIasFromDeviation } from './deviation-prefill'

describe('prefillIasFromDeviation', () => {
  it('maps a flagged deviation row into an IasRecordDraft', () => {
    const draft = prefillIasFromDeviation({
      guardId: 'g1', detachmentId: 'd1', guardFullName: 'Juan Dela Cruz', detachmentName: 'Store 149',
      deviationKind: 'Late arrival', deviationCategory: 'attendance', reason: 'No show until 10am', submittedAt: '2026-06-01T01:00:00Z', deviationActionId: 'dev-1',
    })
    expect(draft.guard_id).toBe('g1')
    expect(draft.detachment_id).toBe('d1')
    expect(draft.deviation).toBe('Late arrival')
    expect(draft.incident_who).toBe('Juan Dela Cruz')
    expect(draft.incident_where).toBe('Store 149')
    expect(draft.incident_why).toBe('No show until 10am')
    expect(draft.source_type).toBe('deviation_action')
    expect(draft.source_id).toBe('dev-1')
  })
  it('falls back to category when kind is empty', () => {
    const draft = prefillIasFromDeviation({
      guardId: 'g1', detachmentId: null, guardFullName: 'X', detachmentName: '—',
      deviationKind: null, deviationCategory: 'uir', reason: null, submittedAt: '2026-06-01T01:00:00Z', deviationActionId: 'dev-1',
    })
    expect(draft.deviation).toBe('uir')
  })
})
