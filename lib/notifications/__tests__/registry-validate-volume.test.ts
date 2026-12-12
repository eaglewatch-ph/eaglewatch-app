// lib/notifications/__tests__/registry-validate-volume.test.ts
import { describe, it, expect } from 'vitest'
import { validateRegistryPatch } from '../registry-validate'

describe('validateRegistryPatch — email volume controls', () => {
  it('accepts positive ints', () => {
    expect(validateRegistryPatch({ email_throttle_seconds: 14400 })).toEqual({ ok: true })
    expect(validateRegistryPatch({ email_fanout_cap: 25 })).toEqual({ ok: true })
  })
  it('accepts null (= clear the control)', () => {
    expect(validateRegistryPatch({ email_throttle_seconds: null })).toEqual({ ok: true })
    expect(validateRegistryPatch({ email_fanout_cap: null })).toEqual({ ok: true })
  })
  it('rejects zero, negatives, non-integers', () => {
    expect(validateRegistryPatch({ email_throttle_seconds: 0 }).ok).toBe(false)
    expect(validateRegistryPatch({ email_fanout_cap: -1 }).ok).toBe(false)
    expect(validateRegistryPatch({ email_throttle_seconds: 1.5 }).ok).toBe(false)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(validateRegistryPatch({ email_fanout_cap: 'ten' as any }).ok).toBe(false)
  })
  it('rejects NaN and Infinity', () => {
    expect(validateRegistryPatch({ email_throttle_seconds: NaN }).ok).toBe(false)
    expect(validateRegistryPatch({ email_throttle_seconds: Infinity }).ok).toBe(false)
    expect(validateRegistryPatch({ email_fanout_cap: -Infinity }).ok).toBe(false)
  })
})

describe('validateRegistryPatch — digest cadence', () => {
  it('accepts daily, weekly, off', () => {
    expect(validateRegistryPatch({ email_digest_cadence: 'daily' })).toEqual({ ok: true })
    expect(validateRegistryPatch({ email_digest_cadence: 'weekly' })).toEqual({ ok: true })
    expect(validateRegistryPatch({ email_digest_cadence: 'off' })).toEqual({ ok: true })
  })
  it('accepts null (= use the cron\'s native schedule)', () => {
    expect(validateRegistryPatch({ email_digest_cadence: null })).toEqual({ ok: true })
  })
  it('rejects any other string', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = validateRegistryPatch({ email_digest_cadence: 'hourly' as any })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('Digest cadence must be daily, weekly, or off')
  })
})
