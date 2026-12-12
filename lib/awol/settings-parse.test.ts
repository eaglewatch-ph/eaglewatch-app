import { describe, it, expect, vi } from 'vitest'
import { parseThresholdDays } from './settings'

describe('parseThresholdDays', () => {
  it('parses in-range ints', () => expect(parseThresholdDays('14', 7)).toBe(14))
  it('falls back on garbage / out-of-range', () => {
    expect(parseThresholdDays('', 7)).toBe(7)
    expect(parseThresholdDays('0', 7)).toBe(7)
    expect(parseThresholdDays('121', 7)).toBe(7)
    expect(parseThresholdDays('abc', 7)).toBe(7)
  })
})

describe('getAwolSettings', () => {
  it('throws when the read fails, instead of returning blank names and default rules', async () => {
    // A failed read used to come back as blank signatories, 77.00 postage and strict DMC, which letters and the Settings form then used as if real.
    const { getAwolSettings } = await import('./settings')
    const admin = await import('@/lib/supabase/admin')
    vi.spyOn(admin, 'createAdminClient').mockReturnValue({
      from: () => ({ select: () => ({ in: async () => ({ data: null, error: { message: 'boom' } }) }) }),
    } as never)
    await expect(getAwolSettings()).rejects.toThrow('AWOL settings read failed')
  })
})
