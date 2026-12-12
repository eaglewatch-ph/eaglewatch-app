import { describe, expect, it } from 'vitest'
import { promiseSweepHealth } from './promise-sweep-health'

describe('promiseSweepHealth', () => {
  it('a clean run is not degraded', () => {
    expect(promiseSweepHealth({ promise: { errors: 0, timeBudgetHit: false }, scan: { scanErrors: 0 }, digest: { digest: 'sent' } })).toEqual({})
    expect(promiseSweepHealth({ promise: null, scan: null, digest: null })).toEqual({})
  })

  it('a hit time budget alone is degraded with the budget text', () => {
    expect(promiseSweepHealth({ promise: { errors: 0, timeBudgetHit: true }, scan: { scanErrors: 0 }, digest: null })).toEqual({
      degraded: true,
      degraded_detail: 'due-date reminders: time budget reached, the rest resumes tomorrow',
    })
  })

  it('a hit time budget no longer hides an unmarked digest: both texts are reported', () => {
    const out = promiseSweepHealth({ promise: { errors: 0, timeBudgetHit: true }, scan: null, digest: { digest: 'sent', deliveredMarkFailed: true } })
    expect(out.degraded).toBe(true)
    expect(out.degraded_detail).toContain('time budget reached')
    expect(out.degraded_detail).toContain('went out but was not marked delivered')
  })

  it('a hit time budget no longer hides a failed digest or outbox errors', () => {
    const out = promiseSweepHealth({ promise: { errors: 2, timeBudgetHit: true }, scan: { scanErrors: 1 }, digest: { digest: 'failed' } })
    expect(out.degraded_detail).toContain('time budget reached')
    expect(out.degraded_detail).toContain('3 outbox row(s) or scan(s) failed')
    expect(out.degraded_detail).toContain('did not go out')
  })

  it('without the time budget the problems are reported as before', () => {
    expect(promiseSweepHealth({ promise: { errors: 0, timeBudgetHit: false }, scan: null, digest: { digest: 'failed' } })).toEqual({
      degraded: true,
      degraded_detail: 'the weekly overdue digest did not go out; a manual re-run sends it',
    })
  })

  it('in_progress and disabled digests are not problems', () => {
    expect(promiseSweepHealth({ promise: null, scan: null, digest: { digest: 'in_progress' } })).toEqual({})
    expect(promiseSweepHealth({ promise: null, scan: null, digest: { digest: 'disabled' } })).toEqual({})
  })
})
