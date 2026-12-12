import { describe, it, expect } from 'vitest'
import { buildTargetingIndex, type TargetingSubject } from './targeting-bulk'
import type { CurriculumAssignmentRow } from '@/lib/training/assignment'

const ASSIGNMENTS: CurriculumAssignmentRow[] = [
  { curriculumId: 'sup', detachmentId: null, clientId: null, position: 'Supervisor' },
  { curriculumId: 'mcdo', detachmentId: null, clientId: 'client-mcdo', position: null },
  { curriculumId: 'site', detachmentId: 'det-1', clientId: null, position: null },
]

const subject = (o: Partial<TargetingSubject> & { employeeId: string }): TargetingSubject => ({
  detachmentId: null, clientId: null, positions: [], ...o,
})

describe('buildTargetingIndex', () => {
  it('gives every subject the default curriculum first, then matched assignments', () => {
    const idx = buildTargetingIndex({
      subjects: [subject({ employeeId: 'e1', detachmentId: 'det-1', clientId: 'client-mcdo', positions: ['Supervisor'] })],
      assignments: ASSIGNMENTS,
      defaultCurriculumId: 'onboarding',
    })
    expect(idx.get('e1')).toEqual(['onboarding', 'mcdo', 'site', 'sup'])
  })

  it('matches on position alone when the subject has no detachment', () => {
    const idx = buildTargetingIndex({
      subjects: [subject({ employeeId: 'e2', positions: ['Supervisor'] })],
      assignments: ASSIGNMENTS,
      defaultCurriculumId: 'onboarding',
    })
    expect(idx.get('e2')).toEqual(['onboarding', 'sup'])
  })

  it('returns only the default when nothing matches', () => {
    const idx = buildTargetingIndex({
      subjects: [subject({ employeeId: 'e3', detachmentId: 'det-9' })],
      assignments: ASSIGNMENTS,
      defaultCurriculumId: 'onboarding',
    })
    expect(idx.get('e3')).toEqual(['onboarding'])
  })

  it('returns an empty list (not undefined) when there is no default curriculum', () => {
    const idx = buildTargetingIndex({
      subjects: [subject({ employeeId: 'e4', detachmentId: 'det-9' })],
      assignments: ASSIGNMENTS,
      defaultCurriculumId: null,
    })
    expect(idx.get('e4')).toEqual([])
  })

  it('covers every subject, so callers can iterate the index instead of the input', () => {
    const idx = buildTargetingIndex({
      subjects: [subject({ employeeId: 'a' }), subject({ employeeId: 'b' })],
      assignments: [],
      defaultCurriculumId: 'onboarding',
    })
    expect([...idx.keys()].sort()).toEqual(['a', 'b'])
  })
})
