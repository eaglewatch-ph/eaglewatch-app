import { beforeEach, describe, expect, it, vi } from 'vitest'

// R1-B1: the movement_submit token of "Reassign to an open store" is spent ONCE for the two steps. The pre-check reserves it
// (reserveMovementQuota) and submitMovement redeems it. Here the REAL submitMovement, quota-reservation and reassignAfterUnassign run
// (only the rate-limit bucket, the section gate and the clock are stubbed): the exported submitMovement still gates when called
// directly, and nothing a caller can send forges a reservation.

const { requireSectionEdit, bucket } = vi.hoisted(() => ({
  requireSectionEdit: vi.fn(),
  bucket: { limit: 300, used: 0, names: [] as string[] },
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  // A stateful bucket like consume_rate_limit: every gate call spends a token, the (limit+1)th is refused.
  gate: async (name: string) => {
    bucket.names.push(name)
    bucket.used += 1
    return { allowed: bucket.used <= bucket.limit }
  },
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))

import { submitMovement } from '../submit'
import { reserveMovementQuota, gateMovementSubmit } from '../quota-reservation'
import { reassignAfterUnassign } from '../reassign-after-unassign'

const DENIED = { ok: false as const, error: 'Read-only access for your classification' }
const fd = () => { const f = new FormData(); f.set('movementType', 'assignment_order'); return f }

beforeEach(() => {
  vi.clearAllMocks()
  bucket.limit = 300; bucket.used = 0; bucket.names = []
  // Past the quota the section gate refuses, so the run ends there: what the tests count is the quota only.
  requireSectionEdit.mockResolvedValue(DENIED)
})

describe('submitMovement still gates the movement quota when called directly', () => {
  it('no reservation: spends a token, and a spent bucket refuses before the section gate', async () => {
    await submitMovement(fd(), { audience: 'admin' })
    expect(bucket.names).toEqual(['movement_submit'])
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)

    bucket.used = bucket.limit
    expect(await submitMovement(fd(), { audience: 'admin' })).toEqual({ ok: false, error: 'limited' })
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a look-alike object', { userId: 'u1' }],
    ['a frozen look-alike object', Object.freeze({ userId: 'u1' })],
    ['a JSON copy of a real reservation', 'copy'],
    ['a string', 'reserved'],
    ['true', true],
    ['null', null],
  ])('%s is not a reservation: the quota is still gated', async (_n, forged) => {
    let sent: unknown = forged
    if (forged === 'copy') {
      const r = await reserveMovementQuota('u1')
      if (!r.ok) throw new Error('unexpected')
      bucket.names = []; bucket.used = 0
      sent = JSON.parse(JSON.stringify(r.reservation))
    }
    await submitMovement(fd(), { audience: 'admin', quotaReservation: sent as never })
    expect(bucket.names).toEqual(['movement_submit'])
  })
})

describe('a real reservation', () => {
  it('is redeemed once: the same token is not spent twice, and a second use gates again', async () => {
    const r = await reserveMovementQuota('u1')
    if (!r.ok) throw new Error('unexpected')
    expect(bucket.names).toEqual(['movement_submit'])
    await submitMovement(fd(), { audience: 'admin', quotaReservation: r.reservation })
    expect(bucket.names).toEqual(['movement_submit'])      // redeemed: no second spend
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)    // every other check still ran
    await submitMovement(fd(), { audience: 'admin', quotaReservation: r.reservation })
    expect(bucket.names).toEqual(['movement_submit', 'movement_submit'])   // single use
  })

  it("is bound to the user who reserved it: another user's reservation gates normally", async () => {
    const r = await reserveMovementQuota('someone-else')
    if (!r.ok) throw new Error('unexpected')
    bucket.names = []
    expect(await gateMovementSubmit('u1', r.reservation)).toEqual({ ok: true })
    expect(bucket.names).toEqual(['movement_submit'])
  })

  it('a reservation does not bypass the section gate or auth', async () => {
    const r = await reserveMovementQuota('u1')
    if (!r.ok) throw new Error('unexpected')
    expect(await submitMovement(fd(), { audience: 'admin', quotaReservation: r.reservation })).toEqual(DENIED)
  })

  it('an exhausted bucket refuses the reservation itself, so nothing can be redeemed', async () => {
    bucket.used = bucket.limit
    expect(await reserveMovementQuota('u1')).toEqual({ ok: false, error: 'limited' })
  })

  it('reassignAfterUnassign hands its reservation to the real submitMovement: ONE token across pre-check and step (b), even on the last slot', async () => {
    bucket.used = bucket.limit - 1                         // 299 spent: ONE slot left
    const r = await reserveMovementQuota('u1')             // the pre-check takes slot 300
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { detachment_id: null }, error: null }) }) }) }) }
    const done = await reassignAfterUnassign(sb, { guardId: 'g-1', detachmentId: 'd-1', storeName: 'Mall', restoredStatus: 'on_duty', quotaReservation: r.reservation })
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)    // step (b) got past the quota to the next check
    expect(bucket.used).toBe(bucket.limit)                 // no 301st spend
    expect(done.outcome).toBe('store_less')                // (the stubbed section gate refuses; the QUOTA did not)
  })
})
