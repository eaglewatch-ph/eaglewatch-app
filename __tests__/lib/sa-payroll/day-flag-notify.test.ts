import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  meta: { enabled: true } as { enabled: boolean },
  dispatch: { mode: 'legacy' } as { mode: string; recipientIds?: string[] },
  optOut: { known: true, ids: new Set<string>() } as { known: true; ids: Set<string> } | { known: false },
  readOptedOut: vi.fn(),
}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => h.meta }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => h.dispatch }))
vi.mock('@/lib/notifications/kind-opt-out', () => ({ readOptedOutUserIds: h.readOptedOut }))

import { DAY_FLAGGED_KIND, dayFlaggedCopy, dayFlaggedPayload, notifySaOfDayFlag } from '@/lib/sa-payroll/day-flag-notify'

const INPUT = {
  saId: 'sa-1', flagId: 'flag-1', dmcId: 'dmc-1', workDate: '2026-11-03',
  periodId: 'per-1', periodStart: '2026-11-01', periodEnd: '2026-11-15', note: 'End of duty looks wrong',
}

type Db = { emp: Record<string, unknown> | null; empError: unknown; status: number; inserts: Record<string, unknown>[]; insertError: unknown }
function fakeAdmin(db: Db) {
  return {
    from(table: string) {
      if (table === 'employees') {
        const b: Record<string, unknown> = {}
        b.select = () => b
        b.eq = () => b
        b.maybeSingle = async () => ({ data: db.emp, error: db.empError, status: db.status })
        return b
      }
      return { insert: async (rows: Record<string, unknown>[]) => { db.inserts.push(...rows); return { error: db.insertError } } }
    },
  } as never
}
const freshDb = (over: Partial<Db> = {}): Db => ({ emp: { user_id: 'u-1', linked_user_ids: ['u-2'] }, empError: null, status: 200, inserts: [], insertError: null, ...over })

beforeEach(() => {
  h.meta = { enabled: true }
  h.dispatch = { mode: 'legacy' }
  h.optOut = { known: true, ids: new Set() }
  h.readOptedOut.mockReset()
  h.readOptedOut.mockImplementation(async () => h.optOut)
})

describe('dayFlaggedCopy / dayFlaggedPayload', () => {
  it('names the day, the period and carries the note', () => {
    const c = dayFlaggedCopy(INPUT)
    expect(c.title).toBe('A day on your payroll was flagged')
    expect(c.body).toBe('An admin flagged Nov 3, 2026 on your Nov 1 – Nov 15, 2026 payroll: End of duty looks wrong')
  })
  it('payload keeps the ids the card link needs and the stored copy', () => {
    const p = dayFlaggedPayload(INPUT)
    expect(p).toMatchObject({ flag_id: 'flag-1', dmc_id: 'dmc-1', work_date: '2026-11-03', period_id: 'per-1', note: 'End of duty looks wrong' })
    expect(p.title).toBe('A day on your payroll was flagged')
    expect(String(p.body)).toContain('End of duty looks wrong')
  })
})

describe('notifySaOfDayFlag', () => {
  it('writes one in-app row per login (primary + linked alias)', async () => {
    const db = freshDb()
    const r = await notifySaOfDayFlag(fakeAdmin(db), INPUT)
    expect(r).toEqual({ notified: 2, skipped: null })
    expect(db.inserts.map((x) => x.recipient_id).sort()).toEqual(['u-1', 'u-2'])
    expect(db.inserts.every((x) => x.kind === DAY_FLAGGED_KIND && x.related_guard_id === 'sa-1')).toBe(true)
  })
  it('skips a login that switched the kind off, delivers to the rest', async () => {
    h.optOut = { known: true, ids: new Set(['u-2']) }
    const db = freshDb()
    expect(await notifySaOfDayFlag(fakeAdmin(db), INPUT)).toEqual({ notified: 1, skipped: null })
    expect(db.inserts.map((x) => x.recipient_id)).toEqual(['u-1'])
  })
  it('reports opted_out when every login switched it off', async () => {
    h.optOut = { known: true, ids: new Set(['u-1', 'u-2']) }
    const db = freshDb()
    expect(await notifySaOfDayFlag(fakeAdmin(db), INPUT)).toEqual({ notified: 0, skipped: 'opted_out' })
    expect(db.inserts).toEqual([])
  })
  it('an UNKNOWN opt-out state delivers (an informational notice must not vanish on a lost read)', async () => {
    h.optOut = { known: false }
    const db = freshDb()
    expect((await notifySaOfDayFlag(fakeAdmin(db), INPUT)).notified).toBe(2)
  })
  it('registry-disabled kind sends nothing', async () => {
    h.meta = { enabled: false }
    const db = freshDb()
    expect(await notifySaOfDayFlag(fakeAdmin(db), INPUT)).toEqual({ notified: 0, skipped: 'registry_disabled' })
    h.meta = { enabled: true }
    h.dispatch = { mode: 'skip' }
    expect(await notifySaOfDayFlag(fakeAdmin(db), INPUT)).toEqual({ notified: 0, skipped: 'registry_disabled' })
    expect(db.inserts).toEqual([])
  })
  it('registry routing uses the resolved recipients', async () => {
    h.dispatch = { mode: 'registry', recipientIds: ['u-9'] }
    const db = freshDb()
    await notifySaOfDayFlag(fakeAdmin(db), INPUT)
    expect(db.inserts.map((x) => x.recipient_id)).toEqual(['u-9'])
  })
  it('an SA with no login gets no_account', async () => {
    const db = freshDb({ emp: { user_id: null, linked_user_ids: [] } })
    expect(await notifySaOfDayFlag(fakeAdmin(db), INPUT)).toEqual({ notified: 0, skipped: 'no_account' })
  })
  it('registry mode with no resolved recipients gets no_account and sends nothing', async () => {
    h.dispatch = { mode: 'registry', recipientIds: [] }
    const db = freshDb()
    expect(await notifySaOfDayFlag(fakeAdmin(db), INPUT)).toEqual({ notified: 0, skipped: 'no_account' })
    expect(db.inserts).toEqual([])
    expect(h.readOptedOut).not.toHaveBeenCalled()
  })
  it('reads the opt-outs for every recipient id and the day-flag kind', async () => {
    const db = freshDb()
    const admin = fakeAdmin(db)
    await notifySaOfDayFlag(admin, INPUT)
    expect(h.readOptedOut).toHaveBeenCalledTimes(1)
    const [a, ids, kind] = h.readOptedOut.mock.calls[0]
    expect(a).toBe(admin)
    expect([...ids].sort()).toEqual(['u-1', 'u-2'])
    expect(kind).toBe('sa_payroll.day_flagged')
  })
  it('a lost employee read or a failed insert THROWS (the caller reports "flag saved, SA not notified")', async () => {
    await expect(notifySaOfDayFlag(fakeAdmin(freshDb({ status: 0 })), INPUT)).rejects.toBeTruthy()
    await expect(notifySaOfDayFlag(fakeAdmin(freshDb({ empError: { code: 'x' } })), INPUT)).rejects.toBeTruthy()
    await expect(notifySaOfDayFlag(fakeAdmin(freshDb({ insertError: { code: 'x' } })), INPUT)).rejects.toBeTruthy()
  })

  // The note is free text typed by an admin. PostgREST echoes the failing row in `details`, so a thrown raw error would carry it
  // into the caller's logs. The thrown error must be a constant one with no cause.
  describe('free-text note never leaks', () => {
    const NOTE = 'SECRET-NOTE-TEXT 4821'
    const withNote = { ...INPUT, note: NOTE }
    const echoing = { code: '23502', message: 'null value in column', details: `Failing row contains (${NOTE}).`, hint: null }
    const everywhere = (e: unknown) => JSON.stringify(e, Object.getOwnPropertyNames(e as object)) + String((e as Error).stack)

    it('a failed insert throws a constant error that carries neither the raw error nor the note', async () => {
      const err = await notifySaOfDayFlag(fakeAdmin(freshDb({ insertError: echoing })), withNote).catch((e) => e)
      expect(err).toBeInstanceOf(Error)
      expect(err).not.toBe(echoing)
      expect((err as Error).message).toBe('day flag notice insert failed')
      expect((err as Error).cause).toBeUndefined()
      expect(everywhere(err)).not.toContain(NOTE)
      expect((err as { details?: unknown }).details).toBeUndefined()
    })
    it('a failed employee read does not throw the raw error either', async () => {
      const err = await notifySaOfDayFlag(fakeAdmin(freshDb({ empError: echoing })), withNote).catch((e) => e)
      expect(err).toBeInstanceOf(Error)
      expect(err).not.toBe(echoing)
      expect((err as Error).cause).toBeUndefined()
      expect(everywhere(err)).not.toContain(NOTE)
    })
    it('never logs the note, on the success path or a throwing path', async () => {
      const spies = (['error', 'warn', 'log', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
      try {
        await notifySaOfDayFlag(fakeAdmin(freshDb()), withNote)
        await notifySaOfDayFlag(fakeAdmin(freshDb({ insertError: echoing })), withNote).catch(() => {})
        await notifySaOfDayFlag(fakeAdmin(freshDb({ empError: echoing })), withNote).catch(() => {})
        for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(NOTE)
      } finally {
        spies.forEach((spy) => spy.mockRestore())
      }
    })
  })
})
