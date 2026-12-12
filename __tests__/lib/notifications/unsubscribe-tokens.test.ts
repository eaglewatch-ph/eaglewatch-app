import { describe, expect, it } from 'vitest'
import { signUnsubscribeToken, verifyUnsubscribeToken } from '@/lib/notifications/unsubscribe-tokens'
import { OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'

describe('unsubscribe tokens for SA payroll kinds', () => {
  const kinds = [
    'sa_payroll.open_duty_nudge',
    'sa_payroll.unsubmitted_nudge',
    'sa_payroll.correction_decided',
    'sa_payroll.period_digest',
  ] as const satisfies readonly NotificationKind[]

  it.each(kinds)('verifies a signed %s token and the kind is opt-out-able', (kind) => {
    const v = verifyUnsubscribeToken(signUnsubscribeToken('user-1', kind))
    expect(v).not.toBeNull()
    expect(v?.userId).toBe('user-1')
    expect(v?.kind).toBe(kind)
    expect(OPTIONAL_NOTIFICATIONS.has(kind)).toBe(true)
  })

  it('still rejects an unknown kind', () => {
    const t = signUnsubscribeToken('user-1', 'sa_payroll.nope' as NotificationKind)
    expect(verifyUnsubscribeToken(t)).toBeNull()
  })
})
