import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  consume: vi.fn(async (_t: string): Promise<string> => 'linked'),
  redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }),
}))
vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { verifyOtp: async () => ({ error: null }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/training/invite-consume', () => ({ consumeTrainingInvite: m.consume }))

import { submitTrainingCode } from './actions'
import { INVITE_ACCOUNT_EXISTS_TEXT } from '@/lib/training/invite-landing'

function form(): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries({ email: 'guard@example.invalid', code: '123456', invite: 'tok' })) fd.set(k, v)
  return fd
}

beforeEach(() => { vi.clearAllMocks(); m.consume.mockResolvedValue('linked') })

// Catches (R5-B1): a self sign-up login typing a valid code, being refused by the redemption, and still walking into the training portal
// with no word why.
describe('submitTrainingCode invite redemption', () => {
  it('answers the fixed account-exists text for a refused self sign-up and does not redirect', async () => {
    m.consume.mockResolvedValue('account_exists')
    expect(await submitTrainingCode({}, form())).toEqual({ error: INVITE_ACCOUNT_EXISTS_TEXT })
    expect(m.redirect).not.toHaveBeenCalled()
  })
  it('still redirects to the training portal after a linked redemption', async () => {
    await expect(submitTrainingCode({}, form())).rejects.toThrow('REDIRECT:/dashboard/training')
  })
})
