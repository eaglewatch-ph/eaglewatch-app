import { describe, it, expect } from 'vitest'
import {
  summarizeTrackCoverage, summarizeOverallCoverage, decideTrainingCoverageVerdict,
  type CoverageMember,
} from './coverage'

const m = (o: Partial<CoverageMember> & { employeeId: string }): CoverageMember => ({
  hasAccount: true, enrolled: true, started: true, complete: false, ...o,
})

describe('summarizeTrackCoverage', () => {
  it('splits a track population into the six stages', () => {
    const t = summarizeTrackCoverage(
      { curriculumId: 'sup', curriculumName: 'EWI Supervisor Training', isDefault: false },
      [
        m({ employeeId: 'a', complete: true }),
        m({ employeeId: 'b', started: false }),
        m({ employeeId: 'c', enrolled: false, started: false }),
        m({ employeeId: 'd', hasAccount: false, enrolled: false, started: false }),
      ],
    )
    expect(t).toEqual({
      curriculumId: 'sup', curriculumName: 'EWI Supervisor Training', isDefault: false,
      targeted: 4, reachable: 3, noAccount: 1, enrolled: 2, started: 1, complete: 1,
    })
  })
})

describe('summarizeOverallCoverage', () => {
  it('dedupes employees across tracks instead of summing per-track totals', () => {
    // one employee targeted by two tracks, enrolled in only one
    const o = summarizeOverallCoverage([
      { employeeId: 'a', hasAccount: true, targetedCount: 2, enrolledCount: 1, startedCount: 1, completeCount: 0 },
    ])
    expect(o).toEqual({
      targeted: 1, reachable: 1, noAccount: 0,
      fullyEnrolled: 0, partiallyEnrolled: 1, notEnrolled: 0, reachableNotEnrolled: 0,
      started: 1, allComplete: 0,
    })
  })

  it('counts an employee with zero of their targeted tracks as notEnrolled', () => {
    const o = summarizeOverallCoverage([
      { employeeId: 'a', hasAccount: true, targetedCount: 1, enrolledCount: 0, startedCount: 0, completeCount: 0 },
    ])
    expect(o.notEnrolled).toBe(1)
    expect(o.partiallyEnrolled).toBe(0)
  })

  // The failure caught: the panel calls people with no account "reachable" (more of them than are reachable at all).
  it('leaves a person with no account out of the reachable-but-not-enrolled count', () => {
    const none = { targetedCount: 1, enrolledCount: 0, startedCount: 0, completeCount: 0 }
    const o = summarizeOverallCoverage([
      { employeeId: 'a', hasAccount: true, ...none },
      { employeeId: 'b', hasAccount: false, ...none },
    ])
    expect(o.reachableNotEnrolled).toBe(1)
    expect(o.notEnrolled).toBe(2)
  })

  it('ignores employees targeted by nothing — they are not part of the programme', () => {
    const o = summarizeOverallCoverage([
      { employeeId: 'a', hasAccount: true, targetedCount: 0, enrolledCount: 0, startedCount: 0, completeCount: 0 },
    ])
    expect(o.targeted).toBe(0)
  })
})

describe('decideTrainingCoverageVerdict', () => {
  const base = { targeted: 100, reachable: 100, noAccount: 0, fullyEnrolled: 100, partiallyEnrolled: 0, notEnrolled: 0, reachableNotEnrolled: 0, started: 100, allComplete: 50 }

  it('reports provisioning first — it is the ceiling on everything below it', () => {
    const v = decideTrainingCoverageVerdict({ ...base, reachable: 40, noAccount: 60, fullyEnrolled: 40, started: 40 })
    expect(v.kind).toBe('provisioning_bottleneck')
  })

  it('reports activation when everyone is reachable but many are unenrolled', () => {
    const v = decideTrainingCoverageVerdict({ ...base, fullyEnrolled: 50, notEnrolled: 50, started: 50 })
    expect(v.kind).toBe('activation_bottleneck')
  })

  it('reports engagement when enrolled but not starting', () => {
    const v = decideTrainingCoverageVerdict({ ...base, started: 10 })
    expect(v.kind).toBe('engagement_bottleneck')
  })

  it('reports healthy when every rate clears its floor', () => {
    expect(decideTrainingCoverageVerdict(base).kind).toBe('healthy')
  })

  it('calls an empty programme healthy rather than dividing by zero', () => {
    const v = decideTrainingCoverageVerdict({
      targeted: 0, reachable: 0, noAccount: 0, fullyEnrolled: 0,
      partiallyEnrolled: 0, notEnrolled: 0, reachableNotEnrolled: 0, started: 0, allComplete: 0,
    })
    expect(v.kind).toBe('healthy')
  })
})
