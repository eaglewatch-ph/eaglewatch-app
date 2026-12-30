// An auto-closed (terminated) store is still SERVED up to its last day (end_date, inclusive), outside any closed period of a
// reopened store. The SA / admin correction writers (createGuardSoundoffAsSA, updateGuardSoundoff) judge the target store on the
// work date (detachmentNotServedOn); the guard self-file path (today) keeps the hard block on any terminated store.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Result } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake
let adminFake: Fake
const requireSAScope = vi.hoisted(() => vi.fn())
const periodLockState = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd', soft_delete: 's' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState,
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds: async () => ['d1'],
}))

import { createGuardSoundoffAsSA, updateGuardSoundoff, submitGuardSoundoff } from '../actions'

const CLOSED_PERIOD = { error: 'Payroll period is closed. Ask an admin to reopen it.' }
const TERMINATED = { error: expect.stringContaining('has been terminated') } // the GUARD text (self-file)
// SA / admin refusals (owner decision): what they CAN do, with the store's last day
const SA_CLOSED = { error: 'This store closed on Oct 5, 2026. You can only file for days up to then.' }
// The served gate's fail-closed refusal (SERVED_CHECK_UNAVAILABLE), distinct from the period lock's "Couldn't check the payroll period".
const SERVED_UNAVAILABLE = { error: expect.stringContaining('in service on that date') }
const LOCK_UNKNOWN = { error: "Couldn't check the payroll period — try again." }

const END_DATE = '2026-10-05'
const closedStore = { status: 'terminated', end_date: END_DATE }
const sessionInserts = () => session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')
const sessionUpdates = () => adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')

beforeEach(() => {
  requireSAScope.mockReset()
  periodLockState.mockReset()
  periodLockState.mockResolvedValue('open')
  requireSAScope.mockImplementation(async () => ({ error: null, supabase: session.client, user: { id: 'sa-1' }, isAdmin: false }))
  adminFake = fakeSupabase({ tables: {
    guard_soundoffs: { select: { data: [], error: null } },
    dtr_entries: { select: { data: [], error: null } },
  } })
})

describe('createGuardSoundoffAsSA — backfill at an auto-closed store', () => {
  const input = (workDate: string) => ({
    guardId: 'g1', detachmentId: 'd1', workDate, type: 'start' as const,
    shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null,
  })
  const setup = (store: unknown, closures: unknown[] = []) => {
    session = fakeSupabase({ tables: {
      detachments: { select: { data: store } },
      detachment_closures: { select: { data: closures, error: null } },
      guard_soundoffs: { insert: { data: { id: 'n1' } } },
    } })
  }

  it('on end_date, in an open period -> filed', async () => {
    setup(closedStore)
    expect(await createGuardSoundoffAsSA(input(END_DATE), '/p')).toEqual({ ok: true })
    expect(sessionInserts()).toHaveLength(1)
  })

  it('on an earlier date -> filed', async () => {
    setup(closedStore)
    expect(await createGuardSoundoffAsSA(input('2026-10-01'), '/p')).toEqual({ ok: true })
  })

  it('on end_date + 1 -> refused with the existing message, nothing inserted', async () => {
    setup(closedStore)
    expect(await createGuardSoundoffAsSA(input('2026-10-06'), '/p')).toEqual(SA_CLOSED)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('inside a closed period of a reopened store -> refused', async () => {
    setup(closedStore, [{ detachment_id: 'd1', closed_from: '2026-10-02', closed_to: '2026-10-03' }])
    expect(await createGuardSoundoffAsSA(input('2026-10-02'), '/p')).toEqual(SA_CLOSED)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('a terminated store with no end_date (legacy) -> refused', async () => {
    setup({ status: 'terminated', end_date: null })
    expect(await createGuardSoundoffAsSA(input('2026-10-01'), '/p')).toEqual({ error: 'This store is closed and cannot receive sound-offs for that day.' })
  })

  it('a closed payroll period still wins: the lock message, nothing inserted', async () => {
    periodLockState.mockResolvedValue('closed')
    setup(closedStore)
    expect(await createGuardSoundoffAsSA(input(END_DATE), '/p')).toEqual(CLOSED_PERIOD)
    expect(sessionInserts()).toHaveLength(0)
  })

  // An End is judged on the work date it ANCHORS to (the Start it closes), not on the day it is filed, for admins and SAs alike.
  describe.each([{ label: 'admin', isAdmin: true }, { label: 'SA', isAdmin: false }])('an End anchored to an earlier Start ($label)', ({ isAdmin }) => {
    const endInput = (workDate: string) => ({ ...input(workDate), type: 'end' as const, hoursRendered: 8 })
    const startRow = (day: string) => ({ id: 's1', type: 'start', submitted_at: `${day}T04:00:00Z`, detachment_id: 'dx' })
    const withStart = (day: string | null, store: unknown, closures: unknown[] = []) => {
      requireSAScope.mockImplementation(async () => ({ error: null, supabase: session.client, user: { id: 'sa-1' }, isAdmin }))
      // an End first reads the guard's window + the two rows before it + the first rows after it (to pick its time), then the anchor lookup
      const none = { data: [], error: null }
      const window = { data: day === null ? [] : [startRow(day)], error: null }
      adminFake = fakeSupabase({ tables: {
        guard_soundoffs: { select: [window, none, none, none, ...(day === null ? [{ data: null, error: { message: 'boom' } }] : [window, none])] },
        dtr_entries: { select: { data: [], error: null } },
      } })
      setup(store, closures)
    }

    it('filed on a served day (before end_date) but anchored to a Start on a closed day -> refused', async () => {
      withStart('2026-10-03', closedStore, [{ detachment_id: 'd1', closed_from: '2026-10-01', closed_to: '2026-10-03' }])
      expect(await createGuardSoundoffAsSA(endInput('2026-10-04'), '/p')).toEqual(SA_CLOSED)
      expect(sessionInserts()).toHaveLength(0)
    })

    it('filed after end_date but closing a Start ON end_date -> filed', async () => {
      withStart(END_DATE, closedStore)
      expect(await createGuardSoundoffAsSA(endInput('2026-10-06'), '/p')).toEqual({ ok: true })
      expect(sessionInserts()).toHaveLength(1)
    })

    // An SA's anchor is resolved by the period lock first (an unreadable anchor = unknown lock state), so the lock refuses before the
    // served gate runs; an admin skips the lock and is refused by the served gate itself.
    it('anchor unreadable -> refused (admin: served check unavailable; SA: period lock unknown), nothing inserted', async () => {
      withStart(null, closedStore)
      expect(await createGuardSoundoffAsSA(endInput('2026-10-04'), '/p')).toEqual(isAdmin ? SERVED_UNAVAILABLE : LOCK_UNKNOWN)
      expect(sessionInserts()).toHaveLength(0)
    })
  })

  it('the detachment read failing refuses with try again, nothing inserted', async () => {
    session = fakeSupabase({ tables: {
      detachments: { select: { data: null, error: { message: 'boom' } } },
      detachment_closures: { select: { data: [], error: null } },
      guard_soundoffs: { insert: { data: { id: 'n1' } } },
    } })
    expect(await createGuardSoundoffAsSA(input(END_DATE), '/p')).toEqual(SERVED_UNAVAILABLE)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('an active store is unchanged (no closures read)', async () => {
    setup({ status: 'operational', end_date: null })
    expect(await createGuardSoundoffAsSA(input('2026-10-20'), '/p')).toEqual({ ok: true })
    expect(session.calls.some((c) => c.table === 'detachment_closures')).toBe(false)
  })
})

describe('updateGuardSoundoff — correction at an auto-closed store', () => {
  // A Start filed at noon PHT on `day` anchors to that day.
  const record = (day: string) => ({
    id: 'r1', submitted_by: 'u1', filed_on_behalf: false, type: 'start', guard_id: 'g1', detachment_id: 'd1', submitted_at: `${day}T04:00:00Z`,
  })
  const form = (detachmentId: string) => {
    const fd = new FormData()
    fd.set('id', 'r1'); fd.set('type', 'start'); fd.set('shift', 'DS'); fd.set('detachment_id', detachmentId)
    fd.set('expected_shift', ''); fd.set('expected_hours', ''); fd.set('expected_detachment_id', 'd1'); fd.set('expected_type', 'start')
    return fd
  }
  const setup = (day: string, store: unknown) => {
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: record(day) }, update: { data: [{ id: 'r1' }], error: null } },
      profiles: { select: { data: { roles: [], status: 'active' } } },
      detachments: { select: { data: store } },
      detachment_closures: { select: { data: [], error: null } },
    } })
  }
  const redirected = async (fd: FormData) => {
    try { return await updateGuardSoundoff({}, fd) } catch (e) { return (e as { digest?: string }).digest }
  }

  it('a record on end_date keeps its closed store -> saved', async () => {
    setup(END_DATE, closedStore)
    expect(await redirected(form('d1'))).toMatch(/^NEXT_REDIRECT/)
    expect(sessionUpdates()).toHaveLength(1)
  })

  it('a record after end_date cannot be pointed at the closed store -> refused', async () => {
    setup('2026-10-06', closedStore)
    expect(await redirected(form('d1'))).toEqual(SA_CLOSED)
    expect(sessionUpdates()).toHaveLength(0)
  })
  describe('an admin changing the type (the new type decides the date)', () => {
    const endRecord = { id: 'r1', submitted_by: 'u1', filed_on_behalf: false, type: 'end', guard_id: 'g1', detachment_id: 'd1', submitted_at: '2026-10-06T04:00:00Z' }
    const startRow = { id: 's1', type: 'start', submitted_at: `${END_DATE}T04:00:00Z`, detachment_id: 'd1' }
    const setupEnd = (anchorRead: unknown) => {
      session = fakeSupabase({ tables: {
        guard_soundoffs: { select: { data: endRecord }, update: { data: [{ id: 'r1' }], error: null } },
        profiles: { select: { data: { roles: ['admin'], status: 'active' } } },
        detachments: { select: { data: closedStore } },
        detachment_closures: { select: { data: [], error: null } },
      } })
      adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: anchorRead as never } } })
    }
    const formAs = (type: string) => { const fd = form('d1'); fd.set('type', type); fd.set('expected_type', 'end'); /* the record is an End */ if (type === 'end') fd.set('hours_rendered', '8'); fd.set('edit_reason_code', 'other'); fd.set('edit_reason_detail', 'x') /* an admin's End change carries a reason (#3342); this file's dtr-scope mock lists only forgot / other */; return fd }

    it('End anchored on end_date edited into a Start on end_date + 1 -> refused', async () => {
      setupEnd([{ data: [startRow], error: null }, { data: [], error: null }])
      expect(await redirected(formAs('start'))).toEqual(SA_CLOSED)
      expect(sessionUpdates()).toHaveLength(0)
    })

    it('the same End kept as an End (anchor on end_date) -> saved', async () => {
      setupEnd([{ data: [startRow], error: null }, { data: [], error: null }])
      expect(await redirected(formAs('end'))).toMatch(/^NEXT_REDIRECT/)
      expect(sessionUpdates()).toHaveLength(1)
    })

    // R2-F1: the candidate store is judged BEFORE the neighbours it would re-anchor, so the refusal names the store the admin just picked.
    it('End edited into a Start at a CLOSED store, with a later End it would re-anchor there -> closed-store wording, not the neighbour wording', async () => {
      const lateEnd = { id: 'L', type: 'end', submitted_at: '2026-10-07T04:00:00Z', detachment_id: 'd1' }
      session = fakeSupabase({ tables: {
        guard_soundoffs: { select: { data: endRecord }, update: { data: [{ id: 'r1' }], error: null } },
        profiles: { select: { data: { roles: ['admin'], status: 'active' } } },
        detachments: { select: (filters) => ({
          data: filters.some((f) => f[0] === 'eq' && f[2] === 'C') ? closedStore : { status: 'operational', end_date: null },
        }) },
        detachment_closures: { select: { data: [], error: null } },
      } })
      adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: { data: [startRow, endRecord, lateEnd], error: null } } } })
      const fd = formAs('start'); fd.set('detachment_id', 'C')
      expect(await redirected(fd)).toEqual(SA_CLOSED)
      expect(sessionUpdates()).toHaveLength(0)
    })

    it('anchor unreadable -> refused (served check unavailable), not guessed from the row date', async () => {
      setupEnd({ data: null, error: { message: 'boom' } })
      expect(await redirected(formAs('end'))).toEqual(SERVED_UNAVAILABLE)
      expect(sessionUpdates()).toHaveLength(0)
    })
  })

  it('the detachment read failing refuses with try again, nothing saved', async () => {
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: record(END_DATE) }, update: { data: [{ id: 'r1' }], error: null } },
      profiles: { select: { data: { roles: [], status: 'active' } } },
      detachments: { select: { data: null, error: { message: 'boom' } } },
    } })
    expect(await redirected(form('d1'))).toEqual(SERVED_UNAVAILABLE)
    expect(sessionUpdates()).toHaveLength(0)
  })
})

describe('submitGuardSoundoff — the guard self-file keeps the hard block', () => {
  it('a terminated store is refused even on a date it was still served', async () => {
    session = fakeSupabase({ tables: {
      employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
      detachments: { select: { data: closedStore } },
    } })
    const fd = new FormData()
    fd.set('type', 'start'); fd.set('shift', 'DS'); fd.set('detachment_id', 'd1')
    expect(await submitGuardSoundoff({}, fd)).toEqual(TERMINATED)
    expect(sessionInserts()).toHaveLength(0)
    expect(session.calls.some((c) => c.table === 'detachment_closures')).toBe(false)
  })
})

// A store can be closed (with a back-dated last day) while a guard is on duty there. The End of THAT duty must still go through at that store:
// an End elsewhere is refused by the one-store-per-day rule and a new Start by the open one, so a refusal here leaves the guard stuck.
describe('submitGuardSoundoff — ending the duty started at a store that has since closed', () => {
  const openStart = { id: 's1', submitted_at: '2026-10-06T05:00:00Z', shift: 'DS', detachment_id: 'd1' }
  const setup = (opts: { store?: unknown; open?: Result } = {}) => {
    session = fakeSupabase({
      tables: {
        employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
        detachments: { select: opts.store ?? { data: closedStore } },
        guard_soundoffs: { select: { data: null }, insert: { data: { id: 'n1' } } },
      },
      rpc: { my_open_start: (opts.open ?? { data: [openStart], error: null }) as Result },
    })
  }
  const form = (type: 'start' | 'end', detachmentId: string) => {
    const fd = new FormData()
    fd.set('type', type); fd.set('shift', 'DS'); fd.set('detachment_id', detachmentId); fd.set('photo_url', 'https://x/p.jpg')
    if (type === 'end') { fd.set('hours_rendered', '8'); fd.set('expected_start_id', 's1') }
    return fd
  }

  it('accepts the End at the store of the open Start, with one open-Start read', async () => {
    setup()
    expect(await submitGuardSoundoff({}, form('end', 'd1'))).toEqual({ ok: true })
    expect(sessionInserts().map((c) => (c.payload as { detachment_id: string }).detachment_id)).toEqual(['d1'])
    expect(session.rpcCalls.filter((c) => c.fn === 'my_open_start')).toHaveLength(1)
  })

  it('still refuses an End at a DIFFERENT closed store', async () => {
    setup()
    expect(await submitGuardSoundoff({}, form('end', 'd2'))).toEqual(TERMINATED)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('still refuses an End at a closed store when there is no open Start', async () => {
    setup({ open: { data: [], error: null } })
    expect(await submitGuardSoundoff({}, form('end', 'd1'))).toEqual(TERMINATED)
    expect(sessionInserts()).toHaveLength(0)
  })

  it('answers "try again" when the open Start cannot be read, never a permanent refusal', async () => {
    setup({ open: { data: null, error: { message: 'boom' } } })
    expect(await submitGuardSoundoff({}, form('end', 'd1'))).toMatchObject({ retryAfter: 30 })
    expect(sessionInserts()).toHaveLength(0)
  })

  it('answers "try again" when the store cannot be read', async () => {
    setup({ store: { data: null, error: { message: 'boom' } } })
    expect(await submitGuardSoundoff({}, form('end', 'd1'))).toMatchObject({ retryAfter: 30 })
    expect(sessionInserts()).toHaveLength(0)
  })
})

// The guard fixing their own End inside its 30 minutes, at a store closed with a last day before the duty.
describe('updateGuardSoundoff — correcting the End of a duty at a store that has since closed', () => {
  const startRow = { id: 's1', type: 'start', submitted_at: '2026-10-06T01:00:00Z', detachment_id: 'd1' }
  const endRecord = {
    id: 'r1', submitted_by: 'u1', filed_on_behalf: false, type: 'end', guard_id: 'g1', detachment_id: 'd1',
    submitted_at: '2026-10-06T09:00:00Z', shift: 'DS', hours_rendered: 8,
  }
  const form = (detachmentId: string) => {
    const fd = new FormData()
    fd.set('id', 'r1'); fd.set('type', 'end'); fd.set('shift', 'DS'); fd.set('hours_rendered', '8'); fd.set('detachment_id', detachmentId)
    fd.set('expected_shift', 'DS'); fd.set('expected_hours', '8'); fd.set('expected_detachment_id', 'd1'); fd.set('expected_type', 'end')
    return fd
  }
  const setup = (rows: unknown[]) => {
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: endRecord }, update: { data: [{ id: 'r1' }], error: null } },
      profiles: { select: { data: { roles: ['guard'], status: 'active' } } },
      detachments: { select: { data: closedStore } },
      detachment_closures: { select: { data: [], error: null } },
    } })
    adminFake = fakeSupabase({ tables: {
      guard_soundoffs: { select: [{ data: rows }, { data: [] }], update: { data: [{ id: 'r1' }], error: null } },
      dtr_entries: { select: { data: [], error: null } },
    } })
  }
  const redirected = async (fd: FormData) => {
    try { return await updateGuardSoundoff({}, fd) } catch (e) { return (e as { digest?: string }).digest }
  }

  it('a save that keeps the store of the Start it closes goes through', async () => {
    setup([startRow, endRecord])
    expect(await redirected(form('d1'))).toMatch(/^NEXT_REDIRECT/)
    expect(sessionUpdates()).toHaveLength(1)
  })

  it('moving it to another closed store is refused', async () => {
    setup([startRow, endRecord])
    expect(await redirected(form('d2'))).toEqual(TERMINATED)
    expect(sessionUpdates()).toHaveLength(0)
  })

  it('an End whose Start was at another store is still refused there', async () => {
    setup([{ ...startRow, detachment_id: 'd2' }, endRecord])
    expect(await redirected(form('d1'))).toEqual(TERMINATED)
    expect(sessionUpdates()).toHaveLength(0)
  })

  it('an End that closes no Start is still refused', async () => {
    setup([endRecord])
    expect(await redirected(form('d1'))).toEqual(TERMINATED)
    expect(sessionUpdates()).toHaveLength(0)
  })
})
