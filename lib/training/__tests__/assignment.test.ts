// lib/training/__tests__/assignment.test.ts
import { describe, it, expect } from 'vitest'
import { matchAssignedCurricula } from '@/lib/training/assignment'

const DEFAULT = 'cur-default'
const FL = 'cur-fl'
const GADC = 'cur-gadc'
const SHOW_ALL = 'cur-show-all'
const SUP = 'cur-supervisor'

describe('matchAssignedCurricula', () => {
  it('always includes the default curriculum when present', () => {
    expect(matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [], assignments: [],
    })).toEqual([DEFAULT])
  })

  it('omits a null default and returns empty when nothing matches', () => {
    expect(matchAssignedCurricula({
      alwaysOnCurriculumIds: [], detachmentId: 'det-1', clientId: 'cli-1', positions: [], assignments: [],
    })).toEqual([])
  })

  it('includes a detachment-targeted curriculum', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out.sort()).toEqual([DEFAULT, FL].sort())
  })

  it('includes a client-targeted curriculum', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [{ curriculumId: FL, detachmentId: null, clientId: 'cli-1', position: null }],
    })
    expect(out.sort()).toEqual([DEFAULT, FL].sort())
  })

  it('does not include a curriculum targeting a different detachment/client', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [
        { curriculumId: FL, detachmentId: 'det-2', clientId: null, position: null },
        { curriculumId: GADC, detachmentId: null, clientId: 'cli-2', position: null },
      ],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('dedupes when one curriculum targets BOTH the guard detachment and its client', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [
        { curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null },
        { curriculumId: FL, detachmentId: null, clientId: 'cli-1', position: null },
      ],
    })
    expect(out).toEqual([DEFAULT, FL])
    expect(out.filter((id) => id === FL)).toHaveLength(1)
  })

  it('handles a null detachment (unassigned guard) — default only', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: null, clientId: null, positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('does not duplicate the default when an assignment also targets it', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: null, positions: [],
      assignments: [{ curriculumId: DEFAULT, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('multiple always-on ids appear in order and are deduped', () => {
    const A = 'cur-a', B = 'cur-b'
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [A, B, A], detachmentId: null, clientId: null, positions: [], assignments: [],
    })
    expect(out).toEqual([A, B])
  })

  it('always-on ids come before matched assignments in the output', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: null, positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT, FL])
    expect(out.indexOf(DEFAULT)).toBeLessThan(out.indexOf(FL))
  })

  it('a show_to_all-style extra always-on id is included alongside the default in order', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT, SHOW_ALL], detachmentId: 'det-1', clientId: 'cli-1', positions: [],
      assignments: [{ curriculumId: FL, detachmentId: 'det-1', clientId: null, position: null }],
    })
    expect(out).toEqual([DEFAULT, SHOW_ALL, FL])
    expect(out.indexOf(DEFAULT)).toBeLessThan(out.indexOf(SHOW_ALL))
    expect(out.indexOf(SHOW_ALL)).toBeLessThan(out.indexOf(FL))
  })

  it('includes a position-targeted curriculum when the guard holds that position', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1',
      positions: ['Detachment Commander'],
      assignments: [{ curriculumId: SUP, detachmentId: null, clientId: null, position: 'Detachment Commander' }],
    })
    expect(out).toEqual([DEFAULT, SUP])
  })

  it('does not include a position-targeted curriculum for a non-holder', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1',
      positions: ['Safety Marshal'],
      assignments: [{ curriculumId: SUP, detachmentId: null, clientId: null, position: 'Detachment Commander' }],
    })
    expect(out).toEqual([DEFAULT])
  })

  it('matches a position target even when the guard has no detachment (office-side)', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [], detachmentId: null, clientId: null,
      positions: ['Security Assistant'],
      assignments: [{ curriculumId: SUP, detachmentId: null, clientId: null, position: 'Security Assistant' }],
    })
    expect(out).toEqual([SUP])
  })

  it('dedupes when a curriculum targets BOTH the detachment and a held position', () => {
    const out = matchAssignedCurricula({
      alwaysOnCurriculumIds: [DEFAULT], detachmentId: 'det-1', clientId: 'cli-1',
      positions: ['Supervisor'],
      assignments: [
        { curriculumId: SUP, detachmentId: 'det-1', clientId: null, position: null },
        { curriculumId: SUP, detachmentId: null, clientId: null, position: 'Supervisor' },
      ],
    })
    expect(out).toEqual([DEFAULT, SUP])
  })
})
