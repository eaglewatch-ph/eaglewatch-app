import { describe, it, expect, vi } from 'vitest'

// #2053: with no signed-in user, recordDeploymentSoundoff used to RETURN { error: 'Not signed in.' }, which the offline
// replay filed as a permanent failure. The offline Arrival form (and its replay) now ask for a THROWN signed-out Error
// (signedOutThrows) so the form stays mounted and the queue keeps the item; every other caller (the admin/supervisor
// modal) keeps the returned error it shows.

const adminFrom = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: adminFrom }) }))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => null }))
vi.mock('@/lib/dtr-scope', () => ({ getAccessibleDetachmentIds: async () => [], getAccessibleDetachmentScope: async () => ({ ids: [], readFailed: false }) }))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffEnabledForDetachment: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {}, AUDIT_ACTIONS: { arrival: { record: 'arrival.record', void: 'arrival.void' } } }))

import { recordDeploymentSoundoff } from '@/lib/deployment-soundoff/record'
import { SIGNED_OUT_DIGEST, isSignedOutRejection } from '@/lib/auth/signed-out'

describe('recordDeploymentSoundoff — signed out', () => {
  it('signedOutThrows: throws the signed-out Error (never a redirect), before touching the database', async () => {
    const err = await recordDeploymentSoundoff({ movementId: 'ao-1', signedOutThrows: true }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as { digest?: string }).digest).toBe(SIGNED_OUT_DIGEST)
    expect(isSignedOutRejection(err)).toBe(true)
    expect(adminFrom).not.toHaveBeenCalled()
  })

  it('default: still RETURNS { error: "Not signed in." } for the callers that show it', async () => {
    expect(await recordDeploymentSoundoff({ movementId: 'ao-1' })).toEqual({ error: 'Not signed in.' })
    expect(adminFrom).not.toHaveBeenCalled()
  })
})
