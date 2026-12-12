import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  reg: { data: null as unknown, error: null as unknown },
  cursor: { data: null as unknown, error: null as unknown },
  rpc: vi.fn(),
  upsert: vi.fn(),
  notifyAdmins: vi.fn(),
  gate: vi.fn(),
  release: vi.fn(),
  today: vi.fn(),
  // the forward-only cursor write (conditional UPDATE): rows it matched, and every value it was asked to write
  casRows: [{ key: 'k' }] as unknown[],
  casValues: [] as string[],
  casError: null as unknown,
  // optional one-shot cursor reads served before h.cursor (first read, then the re-read after the bootstrap seed)
  cursorQueue: [] as { data: unknown; error: unknown }[],
}))

vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      rpc: h.rpc,
      from: (table: string) => {
        if (table === 'notification_registry') {
          const q = { select: () => q, eq: () => q, maybeSingle: async () => h.reg }
          return q
        }
        const q = {
          select: () => q, eq: () => q, maybeSingle: async () => h.cursorQueue.shift() ?? h.cursor, upsert: h.upsert,
          update: (v: { value: string }) => { if (h.casRows.length > 0) h.casValues.push(v.value); const u = { eq: () => u, select: async () => ({ data: h.casRows, error: h.casError }) }; return u },
        }
        return q
      },
    }, req),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: h.notifyAdmins }))
// The REAL release rule (releaseCadenceWhenNoEmail) runs over a spied throttle release; only the gate is stubbed.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: h.release }))
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: h.gate }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: h.today }))

import { GET } from '../route'
// The cursor is written only by the forward-only conditional update (#3196); an EMPTY stored cursor is first moved to (yesterday - 1), which is not an
// advance to a work date, so that bootstrap write is left out. Only the emailed-occurrence marker may be written on a failed run (#2235).
const MARKER = 'dar.not_filed_digest.last_work_date.emailed_occurrence'
const cursorWrites = () => ((h.cursor.data as { value?: string } | null)?.value === '' ? h.casValues.slice(1) : h.casValues)
// a reset of the emailed marker (a single-row write of '' to the marker key). With the cursor row present the route writes NONE: a forward-only date
// cursor never repeats, so an older generation's marker is ignored by channelsForOccurrence, and an older run's reset could erase a NEWER run's marker.
const markerResets = () => h.upsert.mock.calls.filter((c) => !Array.isArray(c[0]) && (c[0] as { key: string; value: string }).key === MARKER && (c[0] as { value: string }).value === '')
const run = () => GET(new Request('http://x/api/cron/dar-not-filed-digest')) as unknown as Promise<Record<string, unknown>>

const R = (name: string, category: string, last: string | null = null, daysWithout: number | null = null) => ({
  detachment_id: 'id-' + name, detachment_name: name, category, deadline_at: '2026-10-13T02:00:00Z', last_filed_date: last,
  days_without: daysWithout, never_filed: last === null,
})

beforeEach(() => {
  vi.clearAllMocks()
  h.reg = { data: { enabled: true, channels: ['in_app'] }, error: null }
  h.cursor = { data: { value: '' }, error: null }
  h.today.mockReturnValue('2026-10-13')
  h.gate.mockResolvedValue({ send: true })
  h.upsert.mockResolvedValue({ error: null })
  h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  h.release.mockResolvedValue(undefined)
  h.casRows = [{ key: 'k' }]
  h.casValues = []
  h.casError = null
  h.cursorQueue = []
  h.rpc.mockResolvedValue({ data: [R('Inoza Tower', 'missed', '2026-10-01', 11), R('Ok', 'filed', '2026-10-12')], error: null })
})

describe('dar-not-filed-digest route', () => {
  it('registry row disabled ⇒ skipped, nothing read or written', async () => {
    h.reg = { data: { enabled: false, channels: ['in_app'] }, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'disabled' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('registry row missing ⇒ skipped (fails closed)', async () => {
    h.reg = { data: null, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'disabled' })
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('does not skip when the email channel is off (in-app first)', async () => {
    h.reg = { data: { enabled: true, channels: ['in_app'] }, error: null }
    expect(await run()).toMatchObject({ fired: true })
  })
  it('cursor already at the work date ⇒ already_sent', async () => {
    h.cursor = { data: { value: '2026-10-12' }, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'already_sent', workDate: '2026-10-12' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('cursor NEWER than this run\'s yesterday (an overlapping later run got ahead) ⇒ already_sent, no send, cursor never written backwards', async () => {
    h.cursor = { data: { value: '2026-10-13' }, error: null }
    expect(await run()).toEqual({ skipped: true, reason: 'already_sent', workDate: '2026-10-12' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.casValues).toHaveLength(0)
  })
  it('cursor row absent, then a newer run moves it before the bootstrap re-read ⇒ already_sent, no send, no cursor write', async () => {
    h.cursorQueue = [{ data: null, error: null }, { data: { value: '2026-10-13' }, error: null }]
    expect(await run()).toEqual({ skipped: true, reason: 'already_sent', workDate: '2026-10-12' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.casValues).toHaveLength(0)
  })
  it('fires: yesterday PHT is the work date, notifyAdmins gets kind/priority/payload, cursor advances', async () => {
    const res = await run()
    expect(h.rpc).toHaveBeenCalledWith('dar_not_filed_digest_v2', { p_work_date: '2026-10-12' })
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = h.notifyAdmins.mock.calls[0][0]
    expect(arg).toMatchObject({
      type: 'dar.not_filed_digest',
      priority: 'high',
      title: 'DAR not filed for Oct 12 — 1 site',
      body: 'Inoza Tower — 11 days without a DAR',
    })
    expect(arg.payload.dar_url).toBe('/dashboard/admin/manhour/dar?date=2026-10-12')
    expect(arg.restrictChannels).toBeUndefined()
    expect(cursorWrites()).toEqual(['2026-10-12'])
    expect(markerResets()).toHaveLength(0)
    expect(h.upsert.mock.calls.some((c) => Array.isArray(c[0]))).toBe(false)
    expect(res).toEqual({ fired: true, workDate: '2026-10-12', missed: 1, cannotFile: 0, notYetDue: 0 })
  })
  it('nothing to report ⇒ no notify, cursor still advances', async () => {
    h.rpc.mockResolvedValue({ data: [R('Ok', 'filed', '2026-10-12'), R('Late', 'not_yet_due')], error: null })
    const res = await run()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(h.gate).not.toHaveBeenCalled()
    expect(cursorWrites()).toEqual(['2026-10-12'])
    expect(markerResets()).toHaveLength(0)
    expect(h.upsert.mock.calls.some((c) => Array.isArray(c[0]))).toBe(false)
    expect(res).toEqual({ fired: false, workDate: '2026-10-12', missed: 0, cannotFile: 0, notYetDue: 1 })
  })
  it('rpc error ⇒ throws and the cursor is not advanced', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied for secret detail' } })
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('dar_not_filed_digest_v2 rpc failed (code 42501)')
    expect(err?.message).not.toContain('secret detail')
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('rpc error without a code ⇒ constant message with code unknown', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'x' } })
    await expect(run()).rejects.toThrow('dar_not_filed_digest_v2 rpc failed (code unknown)')
  })
  it('notifyAdmins rejects ⇒ throws and the cursor is not advanced', async () => {
    h.notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(run()).rejects.toThrow('boom')
    expect(cursorWrites()).toHaveLength(0)
  })
  it('notifyAdmins resolves but the in-app row was not written ⇒ throws, cursor not advanced', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null })
    await expect(run()).rejects.toThrow(/in-app/)
    expect(cursorWrites()).toHaveLength(0)
  })
  it('in-app channel not in effect (inAppExpected false) ⇒ not treated as a failure', async () => {
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null })
    expect(await run()).toMatchObject({ fired: true })
    expect(cursorWrites()).toHaveLength(1)
  })
  it('registry read error ⇒ throws (not a silent disabled skip), nothing read or sent', async () => {
    h.reg = { data: null, error: { code: '57P01', message: 'reg down secret' } }
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('notification_registry read failed (code 57P01)')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('cursor read error ⇒ throws, no rpc or notify', async () => {
    h.cursor = { data: null, error: { code: '57P02', message: 'cursor down secret' } }
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('app_settings cursor read failed (code 57P02)')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('cursor upsert error ⇒ throws', async () => {
    h.casError = { code: '23505', message: 'write down secret' }
    const err = await run().then(() => null, (e: Error) => e)
    expect(err?.message).toBe('app_settings cursor upsert failed (code 23505)')
  })
  it('registry/cursor errors without a code ⇒ constant message with code unknown', async () => {
    h.reg = { data: null, error: { message: 'x' } }
    await expect(run()).rejects.toThrow('notification_registry read failed (code unknown)')
    h.reg = { data: { enabled: true, channels: ['in_app'] }, error: null }
    h.cursor = { data: null, error: { message: 'x' } }
    await expect(run()).rejects.toThrow('app_settings cursor read failed (code unknown)')
    h.cursor = { data: { value: '' }, error: null }
    h.casError = { message: 'x' }
    await expect(run()).rejects.toThrow('app_settings cursor upsert failed (code unknown)')
  })
  it('email cadence gate closed ⇒ in-app only', async () => {
    h.gate.mockResolvedValue({ send: false, reason: 'held' })
    await run()
    expect(h.gate).toHaveBeenCalledWith('admin', 'dar.not_filed_digest')
    expect(h.notifyAdmins.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
  })

  describe('the email cadence slot (#1996) and provider key (#1995)', () => {
    const SLOT = 'cadence:admin:dar.not_filed_digest'
    it('an email went out: the granted slot is kept', async () => {
      await run()
      expect(h.release).not.toHaveBeenCalled()
    })
    it('the granted slot is given back when notifyAdmins emailed nobody, and the run still succeeds', async () => {
      h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
      expect(await run()).toMatchObject({ fired: true })
      expect(h.release).toHaveBeenCalledWith(SLOT)
    })
    it('zero emails AND the in-app row not written: the slot is released before the run fails', async () => {
      h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
      await expect(run()).rejects.toThrow(/in-app/)
      expect(h.release).toHaveBeenCalledWith(SLOT)
    })
    it('notifyAdmins throws: the slot is KEPT (an email may already have left)', async () => {
      h.notifyAdmins.mockRejectedValue(new Error('boom'))
      await expect(run()).rejects.toThrow('boom')
      expect(h.release).not.toHaveBeenCalled()
    })
    it('a held gate took no claim: nothing is released', async () => {
      h.gate.mockResolvedValue({ send: false, reason: 'held' })
      h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
      await run()
      expect(h.release).not.toHaveBeenCalled()
    })
    it('passes a provider key base stable per work date', async () => {
      await run()
      expect(h.notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('dar.not_filed_digest:2026-10-12')
    })
  })
})

// #3196: a failed run leaves the cursor on the last delivered date; the next scheduled run must work through the outstanding dates, not only "yesterday".
describe('dar-not-filed-digest route: catching up outstanding work dates', () => {
  const workDatesAsked = () => h.rpc.mock.calls.map((c) => c[1].p_work_date)
  it('cursor two days behind: processes each missed date oldest-first and advances the cursor after each', async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    expect(await run()).toMatchObject({ workDate: '2026-10-12' })
    expect(workDatesAsked()).toEqual(['2026-10-11', '2026-10-12'])
    expect(cursorWrites()).toEqual(['2026-10-11', '2026-10-12'])
    expect(markerResets()).toHaveLength(0)
  })
  it('the first missed date fails to deliver: throws, the later date is never attempted and the cursor stays', async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
    await expect(run()).rejects.toThrow(/email notification was not delivered/)
    expect(workDatesAsked()).toEqual(['2026-10-11'])
    expect(cursorWrites()).toHaveLength(0)
  })
  it('a cursor older than the lookback is caught up over the last 7 dates only', async () => {
    h.cursor = { data: { value: '2026-09-01' }, error: null }
    await run()
    expect(workDatesAsked()).toEqual(['2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12'])
  })
})

// #3196: a cadence-HELD run of an email-only kind sends nothing; the holder's send may still fail, so the cursor must not advance.
describe('dar-not-filed-digest route: held cadence slot, email-only kind', () => {
  const noChannel = { inAppExpected: false, inAppRowId: null, emailSent: false }
  it('held: skips without advancing the cursor', async () => {
    h.gate.mockResolvedValue({ send: false, reason: 'held' })
    h.notifyAdmins.mockResolvedValue(noChannel)
    expect(await run()).toEqual({ skipped: true, reason: 'cadence_held', workDate: '2026-10-12' })
    expect(cursorWrites()).toHaveLength(0)
  })
  it("'off' (the owner turned email off): the cursor still advances", async () => {
    h.gate.mockResolvedValue({ send: false, reason: 'off' })
    h.notifyAdmins.mockResolvedValue(noChannel)
    expect(await run()).toMatchObject({ fired: true })
    expect(cursorWrites()).toHaveLength(1)
  })
})

// #3196 round 2.
describe('dar-not-filed-digest route: catch-up with a cadence slot, forward-only cursor, first run', () => {
  const emailOnlySent = { inAppExpected: false, inAppRowId: null, emailSent: true }
  const advanced = () => cursorWrites()

  it("an email-only kind: the slot THIS run claimed for the first date is not 'held by another run' for the next date; both dates are delivered", async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    h.gate.mockResolvedValueOnce({ send: true }).mockResolvedValue({ send: false, reason: 'held' })
    h.notifyAdmins.mockResolvedValue(emailOnlySent)
    const res = await run()
    expect(advanced()).toEqual(['2026-10-11', '2026-10-12'])
    expect(h.gate).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[1][0].restrictChannels).toBeUndefined()
    expect(res).toMatchObject({ fired: true, workDate: '2026-10-12', datesProcessed: 2, firedDates: ['2026-10-11', '2026-10-12'] })
  })
  it("the run's own slot is not released when a later date emailed nobody", async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    h.gate.mockResolvedValueOnce({ send: true }).mockResolvedValue({ send: false, reason: 'held' })
    h.notifyAdmins.mockResolvedValueOnce(emailOnlySent).mockResolvedValueOnce({ inAppExpected: false, inAppRowId: null, emailSent: false })
    await run()
    expect(h.release).not.toHaveBeenCalled()
  })
  it("a slot held by ANOTHER run on the first date still skips without advancing, and reports nothing fired", async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    h.gate.mockResolvedValue({ send: false, reason: 'held' })
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    expect(await run()).toEqual({ skipped: true, reason: 'cadence_held', workDate: '2026-10-11' })
    expect(cursorWrites()).toHaveLength(0)
  })
  it('the result names the dates that fired even when the last date had nothing to report', async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    h.notifyAdmins.mockResolvedValue(emailOnlySent)
    h.rpc.mockResolvedValueOnce({ data: [R('Inoza Tower', 'missed', '2026-10-01', 10)], error: null }).mockResolvedValueOnce({ data: [R('Ok', 'filed', '2026-10-11')], error: null })
    const res = await run()
    expect(res).toMatchObject({ fired: true, workDate: '2026-10-12', datesProcessed: 2, firedDates: ['2026-10-11'] })
  })
  it('the cursor was moved by another run (conditional write matched nothing): stops, never writes the cursor backwards', async () => {
    h.cursor = { data: { value: '2026-10-10' }, error: null }
    h.casRows = []
    expect(await run()).toEqual({ skipped: true, reason: 'cursor_moved', workDate: '2026-10-11', firedDates: ['2026-10-11'] })
    expect(cursorWrites()).toHaveLength(0)
    expect(markerResets()).toHaveLength(0)
  })
  it('the cursor row ABSENT: it is created insert-if-absent one day before yesterday, so a failed first run is resumed by the next run (no overwriting pair upsert)', async () => {
    h.cursor = { data: null, error: null }
    h.upsert.mockImplementation(async (row: { value: string }) => { if (!Array.isArray(row)) h.cursor = { data: { value: row.value }, error: null }; return { error: null } })
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
    await expect(run()).rejects.toThrow(/email notification was not delivered/)
    expect(h.upsert).toHaveBeenCalledWith({ key: 'dar.not_filed_digest.last_work_date', value: '2026-10-11' }, { onConflict: 'key', ignoreDuplicates: true })
    expect(h.upsert.mock.calls.some((c) => Array.isArray(c[0]))).toBe(false)
    h.today.mockReturnValue('2026-10-14')
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    h.rpc.mockClear()
    await run()
    expect(h.rpc.mock.calls.map((c) => c[1].p_work_date)).toEqual(['2026-10-12', '2026-10-13'])
  })
  it('the seeded EMPTY cursor: a first run that fails leaves the cursor one day before yesterday, so the next run processes that date', async () => {
    h.cursor = { data: { value: '' }, error: null }
    h.notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
    await expect(run()).rejects.toThrow(/email notification was not delivered/)
    expect(h.casValues).toEqual(['2026-10-11'])
    expect(cursorWrites()).toHaveLength(0)
    // next day: the stored cursor is what the failed run left
    h.cursor = { data: { value: h.casValues[0] }, error: null }
    h.today.mockReturnValue('2026-10-14')
    h.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    h.rpc.mockClear()
    await run()
    expect(h.rpc.mock.calls.map((c) => c[1].p_work_date)).toEqual(['2026-10-12', '2026-10-13'])
  })
})
