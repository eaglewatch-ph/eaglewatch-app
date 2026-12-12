import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSendEmail = vi.fn(async (..._: unknown[]) => ({ ok: true as const }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (...a: unknown[]) => mockSendEmail(...a) }))

const mockGetMeta = vi.fn()
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: (...a: unknown[]) => mockGetMeta(...a) }))

// notifySupervisors makes real DB calls; stub it so the supervisor branch is
// inert and only the guard-email path is exercised.
vi.mock('@/lib/notifications/supervisor-notify', () => ({
  notifySupervisors: vi.fn(async () => {}),
}))

import { notifyAwolFlip } from '@/lib/movements/awol-notify'

// Guard with an email address and NO user_id → triggers the email-fallback path.
const input = {
  guard: {
    id: 'guard-1',
    user_id: null,
    email: 'g@x.ph',
    full_name: 'Guard X',
    guard_code: 'GX001',
  },
  leave: 'on_emergency_leave',
  start: '2026-06-01',
  end: '2026-06-03',
  detachmentId: 'det-1',
} as any

beforeEach(() => {
  mockSendEmail.mockClear()
  mockGetMeta.mockClear()
  process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
})

describe('notifyAwolFlip registry guard', () => {
  it('does NOT email when channels exclude email', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
    await notifyAwolFlip(input)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('DOES email the no-login guard when channels include email', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    await notifyAwolFlip(input)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('does NOT email when the kind is disabled', async () => {
    mockGetMeta.mockResolvedValue({ enabled: false, channels: ['in_app', 'email'] })
    await notifyAwolFlip(input)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })
})
