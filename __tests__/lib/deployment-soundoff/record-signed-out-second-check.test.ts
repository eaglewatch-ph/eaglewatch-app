import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2053 round 2: the gate authenticates, then recordOne asks getUser() AGAIN. If the session is gone by then (revoked,
// or an auth-service blip yields user:null) a signedOutThrows caller must still get the thrown signed-out Error, not the
// returned { error: 'Not signed in.' } the offline replay files as a permanent failure. The bulk/modal path is unchanged.

const adminFrom = vi.fn()
const getUser = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser } }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: adminFrom }) }))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => null }))
vi.mock('@/lib/dtr-scope', () => ({ getAccessibleDetachmentIds: async () => [], getAccessibleDetachmentScope: async () => ({ ids: [], readFailed: false }) }))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffEnabledForDetachment: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {}, AUDIT_ACTIONS: { arrival: { record: 'arrival.record', void: 'arrival.void' } } }))

import { recordDeploymentSoundoff } from '@/lib/deployment-soundoff/record'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

describe('recordDeploymentSoundoff — session gone between the gate and the write', () => {
  beforeEach(() => {
    adminFrom.mockReset()
    getUser.mockReset()
    // 1st call (the rate-limit gate) sees a user; 2nd call (recordOne) sees none.
    getUser.mockResolvedValueOnce({ data: { user: { id: 'u1' } } }).mockResolvedValue({ data: { user: null } })
  })

  it('signedOutThrows: the second check throws the signed-out Error too, before touching the database', async () => {
    const err = await recordDeploymentSoundoff({ movementId: 'ao-1', signedOutThrows: true }).catch((e) => e)
    expect(isSignedOutRejection(err)).toBe(true)
    expect(adminFrom).not.toHaveBeenCalled()
  })

  it('default (admin/supervisor modal): still RETURNS { error: "Not signed in." }', async () => {
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'Not signed in.' })
  })
})
