// The bulk invite send writes a typed-in address to the profile after the invite has gone out.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { saved, onFile } = vi.hoisted(() => ({ saved: vi.fn(), onFile: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: onFile }) }) }),
  createAdminClientAs: () => ({ from: () => ({ update: () => ({ eq: saved }) }) }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/training/invite-send', () => ({ sendTrainingInviteEmail: async () => ({ ok: true }) }))
vi.mock('@/lib/training/bulk-invite-candidates', () => ({ getBulkInviteCandidates: vi.fn() }))

import { sendBulkTrainingInvites } from '../bulk-invite-actions'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  saved.mockReset()
  onFile.mockResolvedValue({ data: [{ id: 'g1', email: 'old@example.test' }], error: null })
})
afterEach(() => { vi.restoreAllMocks() })

describe('sendBulkTrainingInvites: the profile address', () => {
  // The failure caught: the typed address is lost without a word while the row reads as a clean "sent".
  it('still counts the invite as sent and says the new address was not saved', async () => {
    saved.mockResolvedValue({ error: { message: 'denied' } })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email: 'new@example.test', guardName: 'Sample Guard' }])
    expect(r).toEqual({
      ok: true,
      results: [{ employeeId: 'g1', email: 'new@example.test', ok: true, note: 'The new address was not saved on the profile.' }],
    })
  })

  // The failure caught: the on-file read fails, no profile is written, and the row still reads as a clean "sent".
  it('says a typed address was not saved when the on-file addresses did not load', async () => {
    onFile.mockResolvedValue({ data: null, error: { message: 'timeout' } })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email: 'new@example.test', guardName: 'Sample Guard' }])
    expect(r).toEqual({
      ok: true,
      results: [{ employeeId: 'g1', email: 'new@example.test', ok: true, note: 'If you typed a new address, it was not saved on the profile.' }],
    })
    expect(saved).not.toHaveBeenCalled()
  })
})
