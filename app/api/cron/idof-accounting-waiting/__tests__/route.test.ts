import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  reg: { data: null as unknown, error: null as unknown },
  entries: { data: null as unknown, error: null as unknown, count: 0 as number | null },
  notifyAdmins: vi.fn(),
  today: vi.fn(),
}))

vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      from: (table: string) => {
        if (table === 'notification_registry') {
          const q = { select: () => q, eq: () => q, maybeSingle: async () => h.reg }
          return q
        }
        // idof_entries: applyWaitingOnAccounting chains filters, then order/order/limit resolves.
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'is', 'not', 'lte', 'lt', 'eq', 'neq', 'or', 'in', 'gte', 'filter', 'order']) q[m] = () => q
        q.limit = async () => h.entries
        return q
      },
    }, req),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: h.today }))

import { GET } from '../route'
const run = () => GET(new Request('http://x/api/cron/idof-accounting-waiting')) as unknown as Promise<Record<string, unknown>>

beforeEach(() => {
  vi.clearAllMocks()
  h.reg = { data: { enabled: true, channels: ['in_app', 'email'] }, error: null }
  h.entries = {
    data: [{ id: 'e1', accounting_informed_at: '2026-10-20', detachment: { name: 'Inoza Tower' } }],
    error: null,
    count: 1,
  }
  h.today.mockReturnValue('2026-11-09')
  h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1' })
})

describe('idof-accounting-waiting route', () => {
  it('registry row disabled ⇒ skipped', async () => {
    h.reg = { data: { enabled: false, channels: ['email'] }, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'disabled' })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('email channel off ⇒ skipped', async () => {
    h.reg = { data: { enabled: true, channels: ['in_app'] }, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'email_channel_off' })
  })
  it('registry read ERROR throws (a lost read is a failed run, not a "disabled" skip)', async () => {
    h.reg = { data: null, error: { message: 'connection reset', code: '08006' } }
    await expect(run()).rejects.toThrow(/notification_registry/)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('entries read error throws', async () => {
    h.entries = { data: null, error: { message: 'boom' }, count: null }
    await expect(run()).rejects.toThrow(/idof_entries fetch failed/)
  })
  it('nothing waiting ⇒ skipped none_waiting', async () => {
    h.entries = { data: [], error: null, count: 0 }
    expect(await run()).toEqual({ skipped: true, reason: 'none_waiting' })
  })
  it('fires and reports the count', async () => {
    expect(await run()).toEqual({ fired: true, count: 1 })
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'idof.accounting_waiting', priority: 'low', payload: { count: 1 } })
  })
  it('in-app row not written (notifyAdmins swallowed the insert error) ⇒ throws, not fired', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null })
    await expect(run()).rejects.toThrow(/in-app notification was not written/)
  })
})
