import { describe, it, expect, vi, beforeEach } from 'vitest'

const rpcMock = vi.fn()
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}))

import { claimEmailThrottle, throttleClaimKey } from '../email-throttle'

describe('claimEmailThrottle', () => {
  beforeEach(() => rpcMock.mockReset())

  it('true when the RPC grants the claim', async () => {
    rpcMock.mockResolvedValue({ data: true, error: null })
    await expect(claimEmailThrottle('k', 60)).resolves.toBe(true)
    expect(rpcMock).toHaveBeenCalledWith('try_claim_email_throttle', { p_key: 'k', p_min_interval_seconds: 60 })
  })
  it('false when inside the interval', async () => {
    rpcMock.mockResolvedValue({ data: false, error: null })
    await expect(claimEmailThrottle('k', 60)).resolves.toBe(false)
  })
  it('FAILS OPEN on RPC error (extra email beats a lost alert)', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'boom' } })
    await expect(claimEmailThrottle('k', 60)).resolves.toBe(true)
  })
  it('FAILS OPEN on throw', async () => {
    // mockRejectedValueOnce (not the persistent mockRejectedValue) — the
    // persistent variant trips a vitest/tinyspy unhandled-rejection false
    // positive here when preceded by another test's mockResolvedValue +
    // beforeEach(mockReset); see the same workaround already in
    // lib/cron-health/with-cron-health.test.ts.
    rpcMock.mockRejectedValueOnce(new Error('net down'))
    await expect(claimEmailThrottle('k', 60)).resolves.toBe(true)
  })
})

describe('throttleClaimKey', () => {
  it('is stable and address-keyed', () => {
    expect(throttleClaimKey('personal', 'arrival_soundoff_overdue', 'a@b.ph'))
      .toBe('throttle:personal:arrival_soundoff_overdue:a@b.ph')
  })
})
