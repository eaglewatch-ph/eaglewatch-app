// app/dashboard/admin/deployment/guard-movement/tracker/in-scope.test.ts
import { describe, it, expect } from 'vitest'
import { isInTrackerScope } from './in-scope'

describe('isInTrackerScope', () => {
  it('counts an acknowledged leave movement', () => {
    expect(isInTrackerScope({ movement_type: 'on_vacation_leave', review_status: 'acknowledged' })).toBe(true)
  })

  it('counts an approved_back_to_duty RTB row', () => {
    expect(isInTrackerScope({ movement_type: 'request_back_to_duty', review_status: 'approved_back_to_duty' })).toBe(true)
  })

  it('rejects a pending filing (not yet acknowledged → not in tracker)', () => {
    expect(isInTrackerScope({ movement_type: 'on_vacation_leave', review_status: 'pending' })).toBe(false)
  })

  it('rejects a deployment movement (not a tracker bucket)', () => {
    expect(isInTrackerScope({ movement_type: 'deployment', review_status: 'acknowledged' })).toBe(false)
  })

  it('rejects rows with missing fields', () => {
    expect(isInTrackerScope({})).toBe(false)
  })
})
