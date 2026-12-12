import { describe, it, expect } from 'vitest'
import { RATE_LIMITS, USER_MESSAGES, type RateLimitName } from '@/lib/rate-limit/limits'

describe('RATE_LIMITS', () => {
  it('includes every documented named limit', () => {
    const expected: RateLimitName[] = [
      'soundoff_submit',
      'uir_submit',
      'photo_upload',
      'dtr_edit',
      'dtr_confirm',
      'movement_submit',
      'soundoff_bulk_confirm',
      'owner_announcement_post',
      'owner_announcement_modify',
      'guard_request_decision',
      'guard_request_vote',
      'default_server_action',
      'auth_callback',
      'unsubscribe',
    ]
    for (const name of expected) {
      expect(RATE_LIMITS[name]).toBeDefined()
      expect(typeof RATE_LIMITS[name].limit).toBe('number')
      expect(typeof RATE_LIMITS[name].windowSeconds).toBe('number')
      expect(RATE_LIMITS[name].limit).toBeGreaterThan(0)
      expect(RATE_LIMITS[name].windowSeconds).toBeGreaterThan(0)
    }
  })

  it('has the spec-mandated numbers', () => {
    expect(RATE_LIMITS.soundoff_submit).toEqual({ limit: 75, windowSeconds: 3600 })
    expect(RATE_LIMITS.uir_submit).toEqual({ limit: 30, windowSeconds: 3600 })
    expect(RATE_LIMITS.photo_upload).toEqual({ limit: 150, windowSeconds: 3600 })
    expect(RATE_LIMITS.dtr_edit).toEqual({ limit: 750, windowSeconds: 3600 })
    expect(RATE_LIMITS.movement_submit).toEqual({ limit: 300, windowSeconds: 3600 })
    expect(RATE_LIMITS.owner_announcement_post).toEqual({ limit: 45, windowSeconds: 3600 })
    expect(RATE_LIMITS.guard_request_vote).toEqual({ limit: 20, windowSeconds: 3600 })
    expect(RATE_LIMITS.default_server_action).toEqual({ limit: 450, windowSeconds: 60 })
    expect(RATE_LIMITS.auth_callback).toEqual({ limit: 60, windowSeconds: 60 })
    expect(RATE_LIMITS.unsubscribe).toEqual({ limit: 300, windowSeconds: 60 })
  })

  it('SA payroll day ticks have their own bucket, so reviewing days can never lock out Approve', () => {
    expect(RATE_LIMITS.sa_payroll_day_tick).toEqual({ limit: 1200, windowSeconds: 3600 })
    expect(RATE_LIMITS.sa_payroll_decision).toEqual({ limit: 300, windowSeconds: 3600 })
    expect(USER_MESSAGES.sa_payroll_day_tick).not.toBe(USER_MESSAGES.sa_payroll_decision)
    expect(USER_MESSAGES.sa_payroll_day_tick).toMatch(/day/i)
  })
})

describe('USER_MESSAGES', () => {
  it('provides custom messages for friendly actions', () => {
    expect(USER_MESSAGES.photo_upload).toMatch(/photo/i)
    expect(USER_MESSAGES.soundoff_submit).toMatch(/sound-off/i)
    expect(USER_MESSAGES.uir_submit).toMatch(/UIR/i)
  })
})
