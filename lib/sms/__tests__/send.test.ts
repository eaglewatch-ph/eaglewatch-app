import { describe, it, expect, vi, beforeEach } from 'vitest'

const settings: Record<string, string> = {}
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        in: () => Promise.resolve({
          data: Object.entries(settings).map(([key, value]) => ({ key, value })), error: null,
        }),
      }),
    }),
  }),
}))

import { sendSms } from '@/lib/sms/send'

beforeEach(() => { for (const k of Object.keys(settings)) delete settings[k] })

describe('sendSms gating', () => {
  it('no-ops when sms_enabled is not true', async () => {
    settings.sms_enabled = ''
    settings.sms_api_key = 'k'
    const r = await sendSms({ to: '09171234567', body: 'hi' })
    expect(r.ok).toBe(false)
  })
  it('no-ops when api key is missing', async () => {
    settings.sms_enabled = 'true'
    settings.sms_api_key = ''
    const r = await sendSms({ to: '09171234567', body: 'hi' })
    expect(r.ok).toBe(false)
  })
})
