import { describe, it, expect, vi } from 'vitest'

// Only the service-role client is faked; getEmailPauseState itself runs for real.
let readResult: { data: unknown; error: unknown } = { data: [], error: null }
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({ select: () => ({ in: async () => readResult }) }),
  }),
}))

import { computeEmailPaused, computePausedUntil, getEmailPauseState } from './email-pause'

const NOW = Date.parse('2026-06-26T10:00:00.000Z')

describe('computeEmailPaused', () => {
  it('off when flag absent or not "true"', () => {
    expect(computeEmailPaused(undefined, undefined, NOW)).toBe(false)
    expect(computeEmailPaused('false', undefined, NOW)).toBe(false)
  })
  it('paused indefinitely when true with no until', () => {
    expect(computeEmailPaused('true', undefined, NOW)).toBe(true)
    expect(computeEmailPaused('true', '', NOW)).toBe(true)
  })
  it('paused when until is in the future', () => {
    expect(computeEmailPaused('true', '2026-06-26T12:00:00.000Z', NOW)).toBe(true)
  })
  it('not paused when until has passed (auto-resume)', () => {
    expect(computeEmailPaused('true', '2026-06-26T09:00:00.000Z', NOW)).toBe(false)
  })
  it('treats a malformed until as indefinite pause', () => {
    expect(computeEmailPaused('true', 'not-a-date', NOW)).toBe(true)
  })
})

describe('computePausedUntil', () => {
  it('indefinite → null', () => {
    expect(computePausedUntil('indefinite', NOW)).toBeNull()
  })
  it('presets → now + N hours (ISO)', () => {
    expect(computePausedUntil('1h', NOW)).toBe('2026-06-26T11:00:00.000Z')
    expect(computePausedUntil('4h', NOW)).toBe('2026-06-26T14:00:00.000Z')
    expect(computePausedUntil('24h', NOW)).toBe('2026-06-27T10:00:00.000Z')
  })
  it('custom ISO passes through', () => {
    expect(computePausedUntil({ untilIso: '2026-06-30T01:00:00.000Z' }, NOW))
      .toBe('2026-06-30T01:00:00.000Z')
  })
})

describe('getEmailPauseState read failure', () => {
  it('logs a failed app_settings read and still fails open as "not paused"', async () => {
    // supabase-js resolves { error } instead of throwing; before, this was swallowed silently.
    readResult = { data: null, error: { code: 'XX000', message: 'boom' } }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const state = await getEmailPauseState()
    expect(state).toEqual({ paused: false, until: null })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe('[email-pause] read failed; failing open (not paused)')
    spy.mockRestore()
  })
})
