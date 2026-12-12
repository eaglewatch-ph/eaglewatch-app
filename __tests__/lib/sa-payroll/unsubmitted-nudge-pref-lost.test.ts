// sendUnsubmittedNudge reads the login's opt-out with a scalar read. A request that never reached the server resolves
// { data: null, error: null, status: 0 }: that must not read as "has not opted out" (the SA would get a reminder they turned off).
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async () => ({ ok: true }) }))

import { sendUnsubmittedNudge, type NudgePeriod } from '@/lib/sa-payroll/unsubmitted-nudge'

const PERIOD: NudgePeriod = { periodId: 'p1', periodCode: '1426', startDate: '2026-07-16', endDate: '2026-07-31', deadline: '2026-08-03', overdue: false }

function run(prefRes: unknown) {
  const inserted: unknown[] = []
  const sb = {
    from: (table: string) => table === 'notifications'
      ? { insert: async (row: unknown) => { inserted.push(row); return { error: null } } }
      : { select: () => ({ eq: () => ({ maybeSingle: async () => prefRes }) }) },
  }
  const out = sendUnsubmittedNudge(sb, { saId: 'sa-1', saName: 'SA One', saEmail: null, userIds: ['u1'], periods: [PERIOD], alreadyNudged: new Set() })
  return { out, inserted }
}

describe('sendUnsubmittedNudge — opt-out read', () => {
  it('a LOST opt-out read (status 0, no error) throws and sends nothing', async () => {
    const { out, inserted } = run({ data: null, error: null, status: 0 })
    await expect(out).rejects.toThrow('notification preference read failed')
    expect(inserted).toHaveLength(0)
  })
  it('a returned error throws too', async () => {
    const { out, inserted } = run({ data: null, error: { message: 'x' }, status: 500 })
    await expect(out).rejects.toThrow('notification preference read failed')
    expect(inserted).toHaveLength(0)
  })
  it('control: a healthy read with no preference row sends', async () => {
    const { out, inserted } = run({ data: null, error: null, status: 200 })
    expect(await out).toMatchObject({ notified: 1 })
    expect(inserted).toHaveLength(1)
  })
})
