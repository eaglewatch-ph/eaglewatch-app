// runSaOpenDutyNudge's per-target scalar reads (the SA's login ids, the login's opt-out) against a client that RESOLVES
// { data: null, error: null, status: 0 } for a lost request. Neither may read as "no row": a lost employee read would nudge
// nobody, a lost opt-out read would nudge somebody who opted out. Both go to the target's existing failure branch (errors++).
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async () => ({ ok: true }) }))

import { runSaOpenDutyNudge } from '@/lib/sa-payroll/open-duty-nudge'

const NOW = new Date('2026-07-02T16:00:00Z')
const SOUNDOFF = { id: 'r1', sa_id: 'sa-1', submitted_at: '2026-07-01T22:00:00Z', type: 'start', status: 'on_duty', shift: null }
const OK = { error: null, status: 200 }
const LOST = { data: null, error: null, status: 0 }

function fakeSb(over: { employees?: unknown; prefs?: unknown }) {
  const inserted: unknown[] = []
  const scalar = (res: unknown) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => res }) }) })
  const sb = {
    from: (table: string) => {
      if (table === 'app_settings') return scalar({ data: null, ...OK })
      if (table === 'employees') return scalar(over.employees ?? { data: { full_name: 'Ana', user_id: 'u1', linked_user_ids: [], email: null }, ...OK })
      if (table === 'user_notification_preferences') return scalar(over.prefs ?? { data: null, ...OK })
      if (table === 'sa_soundoffs') return { select: () => ({ gte: () => ({ is: () => ({ order: async () => ({ data: [SOUNDOFF], ...OK }) }) }) }) }
      if (table === 'notifications') {
        return {
          select: () => ({ eq: () => ({ gte: async () => ({ data: [], ...OK }) }) }),
          insert: async (row: unknown) => { inserted.push(row); return { error: null } },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }
  return { sb, inserted }
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('runSaOpenDutyNudge — scalar reads that never reached the server', () => {
  it('control: healthy reads nudge the SA once', async () => {
    const { sb, inserted } = fakeSb({})
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ targets: 1, notified: 1, errors: 0 })
    expect(inserted).toHaveLength(1)
  })

  it('a LOST employee read counts the target as an error and sends nothing (not "no login")', async () => {
    const { sb, inserted } = fakeSb({ employees: LOST })
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ targets: 1, notified: 0, errors: 1 })
    expect(inserted).toHaveLength(0)
  })

  it('a LOST opt-out read counts the target as an error and sends nothing (not "has not opted out")', async () => {
    const { sb, inserted } = fakeSb({ prefs: LOST })
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ targets: 1, notified: 0, errors: 1 })
    expect(inserted).toHaveLength(0)
  })

  it('a LOST nudge-hours read fails the whole run (the default threshold is not what is configured)', async () => {
    const { sb } = fakeSb({})
    const real = sb.from
    sb.from = (t: string) => (t === 'app_settings' ? { select: () => ({ eq: () => ({ maybeSingle: async () => LOST }) }) } : real(t)) as never
    await expect(runSaOpenDutyNudge(sb, { now: NOW })).rejects.toThrow('sa-payroll setting read failed')
  })
})
