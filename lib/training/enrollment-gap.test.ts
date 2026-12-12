import { describe, it, expect } from 'vitest'
import { describeEnrollmentGap } from './enrollment-gap'

describe('describeEnrollmentGap', () => {
  it('reports the sync stamp when the employee is enrolled', () => {
    expect(describeEnrollmentGap({ isEnrolled: true, hasAccount: true, syncedAt: '2026-08-17T01:00:00Z' }))
      .toEqual({ kind: 'enrolled', syncedAt: '2026-08-17T01:00:00Z' })
  })

  it('normalises a missing stamp to null rather than undefined', () => {
    expect(describeEnrollmentGap({ isEnrolled: true, hasAccount: true }))
      .toEqual({ kind: 'enrolled', syncedAt: null })
  })

  it('blames the missing account before anything else', () => {
    expect(describeEnrollmentGap({ isEnrolled: false, hasAccount: false }))
      .toEqual({ kind: 'no_account' })
  })

  it('still blames the missing account when a sync stamp exists', () => {
    // The sweep stamps employees it CONSIDERED, including unreachable ones.
    // Letting the stamp win here would send HR to curriculum settings to fix
    // something that is not broken.
    expect(describeEnrollmentGap({ isEnrolled: false, hasAccount: false, syncedAt: '2026-08-17T01:00:00Z' }))
      .toEqual({ kind: 'no_account' })
  })

  it('distinguishes never-synced from synced-but-untargeted for reachable employees', () => {
    expect(describeEnrollmentGap({ isEnrolled: false, hasAccount: true }))
      .toEqual({ kind: 'never_synced' })
    expect(describeEnrollmentGap({ isEnrolled: false, hasAccount: true, syncedAt: '2026-08-17T01:00:00Z' }))
      .toEqual({ kind: 'not_targeted', syncedAt: '2026-08-17T01:00:00Z' })
  })
})
