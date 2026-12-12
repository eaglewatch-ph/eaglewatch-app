import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  reg: { data: null as unknown, error: null as unknown },
  cursor: { data: null as unknown, error: null as unknown },
  read: vi.fn(),
  upsert: vi.fn(),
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
        let key = ''
        // The emailed-marker read (quiet runs) finds no marker; only the cursor key returns the cursor row.
        const q = { select: () => q, eq: (_c: string, k: string) => { key = k; return q }, maybeSingle: async () => (key.endsWith('.emailed_occurrence') ? { data: null, error: null } : h.cursor), upsert: h.upsert }
        return q
      },
    }, req),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))
vi.mock('@/app/dashboard/admin/deployment/expiring-files/import/unfinished', () => ({ readAllUnfinishedDoc201Imports: h.read }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: h.today }))

import { GET } from '../route'
const run = () => GET(new Request('http://x/api/cron/doc201-unfinished-import')) as unknown as Promise<Record<string, unknown>>

const NOW = Date.parse('2026-10-30T06:00:00Z')
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()
const batch = (id: string, state: string, mins: number, sourceFilename = 'list.xlsx') => ({
  importId: id, state, unfinishedSince: minsAgo(mins), sourceFilename,
})
const CURSOR_KEY = 'doc201.unfinished_import.notified'

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  h.reg = { data: { enabled: true }, error: null }
  h.cursor = { data: { value: '{}' }, error: null }
  h.today.mockReturnValue('2026-10-30')
  h.upsert.mockResolvedValue({ error: null })
  h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1' })
  h.read.mockResolvedValue([batch('a', 'stopped', 120)])
})

describe('doc201-unfinished-import route', () => {
  it('nothing unfinished: ok, not degraded, nothing sent or written', async () => {
    h.read.mockResolvedValue([])
    const res = await run()
    expect(res).toEqual({ unfinished: 0, overdue: 0, notified: 0 })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('an overdue stopped batch: one notification, cursor stamped today, degraded', async () => {
    const res = await run()
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = h.notifyAdmins.mock.calls[0][0]
    expect(arg).toMatchObject({ type: 'doc201_import.unfinished', priority: 'medium', title: '201 import left unfinished' })
    expect(arg.payload).toEqual({ importIds: ['a'], stopped: 1, superseded: 0 })
    expect(h.upsert).toHaveBeenCalledWith([{ key: CURSOR_KEY, value: '{"a":"2026-10-30"}' }, { key: `${CURSOR_KEY}.emailed_occurrence`, value: '' }], { onConflict: 'key' })
    expect(res).toEqual({ unfinished: 1, overdue: 1, notified: 1, degraded: true, degraded_detail: '1 201 import unfinished for over an hour' })
  })
  it('under an hour: not overdue, no notification', async () => {
    h.read.mockResolvedValue([batch('a', 'stopped', 59)])
    expect(await run()).toEqual({ unfinished: 1, overdue: 0, notified: 0 })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('same-day dedupe: no second notification but still degraded', async () => {
    h.cursor = { data: { value: '{"a":"2026-10-30"}' }, error: null }
    const res = await run()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
    expect(res).toMatchObject({ overdue: 1, notified: 0, degraded: true })
  })
  it('next PHT day: nudged again and restamped', async () => {
    h.cursor = { data: { value: '{"a":"2026-10-29"}' }, error: null }
    await run()
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.upsert).toHaveBeenCalledWith([{ key: CURSOR_KEY, value: '{"a":"2026-10-30"}' }, { key: `${CURSOR_KEY}.emailed_occurrence`, value: '' }], { onConflict: 'key' })
  })
  it('pruning is written even when nothing is due', async () => {
    h.read.mockResolvedValue([])
    h.cursor = { data: { value: '{"gone":"2026-10-29"}' }, error: null }
    await run()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).toHaveBeenCalledWith([{ key: CURSOR_KEY, value: '{}' }, { key: `${CURSOR_KEY}.emailed_occurrence`, value: '' }], { onConflict: 'key' })
  })
  it('malformed cursor reads as empty', async () => {
    h.cursor = { data: { value: '{oops' }, error: null }
    await run()
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
  })
  it('registry row disabled: no notify, no cursor write, degraded still set', async () => {
    h.reg = { data: { enabled: false }, error: null }
    const res = await run()
    expect(res).toEqual({ unfinished: 1, overdue: 1, notified: 0, disabled: true, degraded: true, degraded_detail: '1 201 import unfinished for over an hour' })
    expect(res.skipped).toBeUndefined()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('registry row missing fails closed the same way', async () => {
    h.reg = { data: null, error: null }
    const res = await run()
    expect(res).toMatchObject({ disabled: true, notified: 0, degraded: true })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('registry read error throws a constant message', async () => {
    h.reg = { data: null, error: { code: '57P01', message: 'secret' } }
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('notification_registry read failed (code 57P01)')
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('unfinished read failure throws and sends nothing', async () => {
    h.read.mockRejectedValue(new Error('read down'))
    await expect(run()).rejects.toThrow('read down')
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('in-app row not written: throws and leaves the cursor', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null })
    await expect(run()).rejects.toThrow(/in-app/)
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('notifyAdmins rejection throws and leaves the cursor', async () => {
    h.notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(run()).rejects.toThrow('boom')
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('in-app channel not in effect is not a failure', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null })
    expect(await run()).toMatchObject({ notified: 1 })
    expect(h.upsert).toHaveBeenCalledTimes(1)
  })
  it('cursor read error throws (constant message), nothing sent', async () => {
    h.cursor = { data: null, error: { code: '57P02', message: 'secret' } }
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('app_settings cursor read failed (code 57P02)')
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
  it('cursor write error throws (constant message)', async () => {
    h.upsert.mockResolvedValue({ error: { message: 'secret' } })
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('app_settings cursor upsert failed (code unknown)')
  })
  it('never puts an uploaded filename into the title, body or payload', async () => {
    h.read.mockResolvedValue([batch('a', 'stopped', 120, 'Juan Dela Cruz 201.xlsx'), batch('b', 'superseded', 300, 'Maria Santos.xlsx')])
    await run()
    const arg = h.notifyAdmins.mock.calls[0][0]
    const all = JSON.stringify(arg)
    expect(all).not.toMatch(/Juan|Dela Cruz|Maria|Santos|xlsx/)
    expect(arg.payload).toEqual({ importIds: ['a', 'b'], stopped: 1, superseded: 1 })
  })
  it('21+ batches are all announced in one notification', async () => {
    h.read.mockResolvedValue(Array.from({ length: 25 }, (_, i) => batch(`id-${i}`, 'stopped', 120)))
    const res = await run()
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[0][0].payload.importIds).toHaveLength(25)
    expect(res).toMatchObject({ unfinished: 25, overdue: 25, notified: 25 })
  })
})
