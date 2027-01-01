import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  reg: { data: null as unknown, error: null as unknown },
  entries: { data: null as unknown[] | null, error: null as unknown },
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
        // idof_entries: applyWaitingOnAccounting chains filters and order, then fetchAllRows reads it by range.
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'is', 'not', 'lte', 'lt', 'eq', 'neq', 'or', 'in', 'gte', 'filter', 'order']) q[m] = () => q
        q.range = async (from: number, to: number) => ({ data: h.entries.data?.slice(from, to + 1) ?? null, error: h.entries.error })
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
  // Catches (#733): the Email toggle alone skipping the run, so the inbox reminder (still switched on) never arrives.
  it('email off, inbox on ⇒ the inbox reminder still goes out, with no email', async () => {
    h.reg = { data: { enabled: true, channels: ['in_app'] }, error: null }
    expect(await run()).toEqual({ fired: true, count: 1 })
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    // the legacy all-admin audience ignores the registry channels, so the restriction is what keeps email out
    expect(h.notifyAdmins.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
  })
  // Catches: a notifier still working from an older registry copy sends nothing, and the run reports the reminder as fired.
  it('email off and the notifier has no inbox channel ⇒ skipped, not fired', async () => {
    h.reg = { data: { enabled: true, channels: ['in_app'] }, error: null }
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    expect(await run()).toEqual({ skipped: true, reason: 'no_channel' })
  })
  it('no channel at all ⇒ skipped no_channel', async () => {
    h.reg = { data: { enabled: true, channels: [] }, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'no_channel' })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('registry read ERROR throws (a lost read is a failed run, not a "disabled" skip)', async () => {
    h.reg = { data: null, error: { message: 'connection reset', code: '08006' } }
    await expect(run()).rejects.toThrow(/notification_registry/)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('entries read error throws', async () => {
    h.entries = { data: null, error: { message: 'boom' } }
    await expect(run()).rejects.toThrow(/idof_entries fetch failed/)
  })
  it('nothing waiting ⇒ skipped none_waiting', async () => {
    h.entries = { data: [], error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'none_waiting' })
  })
  // Catches (#809): a line whose hours changed counted twice when its parts sit across or past the 200th row.
  it('counts a line stored in two parts once, also past 200 rows, and says why the tab shows more', async () => {
    const part = (id: string, detachment_id: string, start_date: string, end_date: string | null) => ({
      id, start_date, end_date, accounting_informed_at: '2026-10-20', detachment: { name: 'Inoza Tower' },
      detachment_id, created_at: '2026-10-01T00:00:00+00:00', request_type: 'increase',
      post_assignment: 'General', idof_number: null, import_row_ref: null, augmentation_report_id: null,
    })
    const split = (id: string) => [part(`${id}a`, id, '2026-10-01', '2026-10-04'), part(`${id}b`, id, '2026-10-05', null)]
    const singles = Array.from({ length: 199 }, (_, i) => part(`e${i}`, `d${i}`, '2026-10-01', null))
    // Rows 200 and 201 are one line; rows 202 and 203 are another.
    h.entries = { data: [...singles, ...split('across'), ...split('beyond')], error: null }
    expect(await run()).toEqual({ fired: true, count: 201 })
    const notice = h.notifyAdmins.mock.calls[0][0]
    expect(notice.payload).toEqual({ count: 201 })
    expect(notice.title).toBe('201 IDOF lines waiting on Accounting')
    expect(notice.body).toContain('+196 more.')
    expect(notice.body).toContain('The tab shows 203 rows because a line whose hours changed is listed once per part.')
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
