// Item 31 app side: the SA backfill checks its detachment against the DB helper viewer_scope_detachment_ids() (the same set the
// guard_soundoffs INSERT policy uses, incl. the sa_store_assignments arm), and the DB trigger refusals map to fixed copy.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })
let adminFake = fakeSupabase({ tables: {} })
const requireSAScope = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ error: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState: async () => 'open',
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))

import { logAuditEvent } from '@/lib/audit-log'
import { createGuardSoundoffAsSA, updateGuardSoundoff } from '../actions'

const input = {
  guardId: 'g1', detachmentId: 'd-store-assigned', workDate: '2026-10-12', type: 'start' as 'start' | 'end',
  shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null,
}
const inserts = () => fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')
const loader = [{ data: [] }, { data: [] }, { data: [] }, { data: [] }]

function signInAs(opts: { scope: unknown; isAdmin?: boolean; insert?: { data?: unknown; error?: unknown } }) {
  fake = fakeSupabase({
    user: { id: 'sa-1' },
    tables: {
      detachments: { select: { data: { status: 'active' } } },
      guard_soundoffs: { insert: opts.insert ?? { data: { id: 'n1' } } },
    },
    rpc: { viewer_scope_detachment_ids: opts.scope as never },
  })
  // The period-lock reads (service role): an empty neighbourhood, no DTR cells → open.
  adminFake = fakeSupabase({ tables: {
    guard_soundoffs: { select: [{ data: [], error: null }, { data: [], error: null }] },
    dtr_entries: { select: { data: [], error: null } },
  } })
  requireSAScope.mockReset()
  requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'sa-1' }, isAdmin: opts.isAdmin ?? false })
}

describe('createGuardSoundoffAsSA — own-site set from viewer_scope_detachment_ids', () => {
  it('refuses a detachment outside the rpc set', async () => {
    signInAs({ scope: { data: ['d-other'], error: null } })
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toBe('Detachment is outside your scope.')
    expect(inserts()).toHaveLength(0)
  })

  it('refuses everything when the rpc fails (fail closed)', async () => {
    signInAs({ scope: { data: null, error: { message: 'boom' } } })
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toBe('Detachment is outside your scope.')
    expect(inserts()).toHaveLength(0)
  })

  it('accepts a detachment only the rpc returns (the sa_store_assignments arm)', async () => {
    signInAs({ scope: { data: ['d-store-assigned'], error: null } })
    expect(await createGuardSoundoffAsSA(input, '/x')).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
  })

  it('an admin needs no rpc', async () => {
    signInAs({ scope: { data: [], error: null }, isAdmin: true })
    expect(await createGuardSoundoffAsSA(input, '/x')).toEqual({ ok: true })
    expect(fake.rpcCalls.filter((c) => c.fn === 'viewer_scope_detachment_ids')).toHaveLength(0)
  })

  it('maps the DB backstop soundoff_period_closed to the standard lock copy, never the raw text', async () => {
    signInAs({
      scope: { data: ['d-store-assigned'], error: null },
      insert: { data: null, error: { code: 'P0001', message: 'soundoff_period_closed' } },
    })
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toBe('Payroll period is closed. Ask an admin to reopen it.')
  })
})

describe('updateGuardSoundoff — a refused re-point shows fixed copy', () => {
  it('maps soundoff_guard_change_refused (42501) to "You can only file sound-offs for yourself."', async () => {
    const record = { id: 'so-a', submitted_by: 'u1', filed_on_behalf: false, type: 'start', guard_id: 'g1', submitted_at: '2026-10-12T10:00:00.000Z' }
    fake = fakeSupabase({
      user: { id: 'u1' },
      tables: {
        guard_soundoffs: {
          select: [{ data: record }, ...loader] as never,
          update: { data: null, error: { code: '42501', message: 'soundoff_guard_change_refused' } },
        },
        profiles: { select: { data: { roles: [], status: 'active' } } },
        detachments: { select: [{ data: { status: 'active' } }, { data: [{ id: 'dA', name: 'A' }] }] },
      },
    })
    // #2355: the write is edit_guard_soundoff_locked on the service role, so the refusal arrives as the RPC's error.
    adminFake = fakeSupabase({ tables: { guard_soundoffs: {
      select: { data: [], error: null },
      update: { data: null, error: { code: '42501', message: 'soundoff_guard_change_refused' } },
    } } })
    const fd = new FormData()
    fd.set('id', 'so-a'); fd.set('type', 'start'); fd.set('shift', 'NS'); fd.set('detachment_id', 'dA')
    fd.set('expected_shift', ''); fd.set('expected_hours', ''); fd.set('expected_detachment_id', ''); fd.set('expected_type', 'start')
    const res = await updateGuardSoundoff({}, fd)
    expect(res.error).toBe('You can only file sound-offs for yourself.')
  })
})

// File End for ONE Start: the End is stamped from the Start the button named, and refused unless it would close exactly that Start.
type Row = Record<string, unknown>
const pht = (local: string) => `${local}:00+08:00`
const start = (id: string, at: string, over: Row = {}): Row =>
  ({ id, guard_id: 'g1', detachment_id: 'd-store-assigned', type: 'start', submitted_at: pht(at), deleted_at: null, ...over })
const end = (id: string, at: string, over: Row = {}): Row => ({ ...start(id, at, over), type: 'end' })

// A guard_soundoffs table that applies the filters the action sends, so a wrong guard / store / id / time really returns nothing.
const answer = (rows: Row[]) => (filters: [string, ...unknown[]][]) => {
  const hit = rows.filter((r) => filters.every(([fn, col, v]) => {
    const x = r[col as string]
    const at = () => Date.parse(String(x))
    if (fn === 'eq') return x === v
    if (fn === 'is') return (x ?? null) === v
    if (fn === 'in') return (v as unknown[]).includes(x)
    if (fn === 'gt') return at() > Date.parse(String(v))
    if (fn === 'gte') return at() >= Date.parse(String(v))
    if (fn === 'lt') return at() < Date.parse(String(v))
    if (fn === 'lte') return at() <= Date.parse(String(v))
    return true
  }))
  return { data: filters.some(([fn, col]) => fn === 'eq' && col === 'id') ? hit[0] ?? null : hit, error: null }
}

describe('createGuardSoundoffAsSA — closesStartId', () => {
  const endInput = { ...input, type: 'end' as const, hoursRendered: 12, closesStartId: 's1' as string | undefined }
  async function file(rows: Row[], over: Partial<typeof endInput> = {}) {
    signInAs({ scope: { data: [], error: null }, isAdmin: true })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: answer(rows) } } })
    const res = await createGuardSoundoffAsSA({ ...endInput, ...over }, '/x')
    return { res, at: (inserts()[0]?.payload as { submitted_at?: string } | undefined)?.submitted_at }
  }
  const at = (local: string) => new Date(pht(local)).toISOString().replace('.000Z', '.000000Z')

  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(pht('2026-10-14T09:00'))) })
  afterEach(() => vi.useRealTimers())

  it.each([
    ['a 12:40 PM day Start: Start + hours, not noon (noon is before it and closes nothing)', '2026-10-12T12:40', '2026-10-13T00:40'],
    ['a morning day Start', '2026-10-12T07:00', '2026-10-12T19:00'],
    ['a night Start', '2026-10-12T19:00', '2026-10-13T07:00'],
    ['never later than now', '2026-10-14T06:00', '2026-10-14T09:00'],
  ])('%s', async (_n, startAt, endAt) => {
    const out = await file([start('s1', startAt)])
    expect(out.res).toEqual({ ok: true })
    expect(out.at).toBe(at(endAt))
  })

  it('a staff Start at the noon stamp keeps the noon behaviour: no recorded time, so no hours are added', async () => {
    const out = await file([start('s1', '2026-10-12T12:00', { filed_on_behalf: true })])
    expect(out.at).toBe(at('2026-10-12T12:01'))
  })

  it.each([
    ['an unknown id', [start('s1', '2026-10-12T07:00')], { closesStartId: 'nope' }],
    ["another guard's Start", [start('s1', '2026-10-12T07:00', { guard_id: 'g2' })], {}],
    ["a Start at another store", [start('s1', '2026-10-12T07:00', { detachment_id: 'd-other' })], {}],
    ['a removed Start', [start('s1', '2026-10-12T07:00', { deleted_at: pht('2026-10-12T08:00') })], {}],
    ["an End's id", [end('s1', '2026-10-12T07:00')], {}],
    ['a Start that is already closed', [start('s1', '2026-10-12T07:00'), end('e1', '2026-10-12T19:00')], {}],
    ['a guard who started again since', [start('s1', '2026-10-12T07:00'), start('s2', '2026-10-13T07:00')], {}],
    ['a later start days after, past the noon path window', [start('s1', '2026-10-01T07:00'), start('s2', '2026-10-13T07:00')], {}],
    ['a noon Start and End tied at one instant (already a finished duty)', [start('s1', '2026-10-12T12:00'), end('e1', '2026-10-12T12:00')], {}],
    ['a Start that is still in the future', [start('s1', '2026-10-14T12:00')], {}],
  ])('refuses %s, and writes nothing', async (_n, rows, over) => {
    const out = await file(rows, over)
    expect(out.res.error).toMatch(/Reload the page/)
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF the database cannot tell which Start the End was judged against (a second End lands), or a plain backfill starts carrying one.
  it('names the Start on the insert only when one was clicked', async () => {
    await file([start('s1', '2026-10-12T07:00')])
    expect(inserts()[0].headers).toEqual({ 'x-ew-expected-start': 's1' })
    await file([start('s1', '2026-10-12T07:00')], { closesStartId: undefined })
    expect(inserts()[0].headers).toBeUndefined()
  })

  it('answers the database refusal of a changed Start with the File End sentence', async () => {
    signInAs({ scope: { data: [], error: null }, isAdmin: true, insert: { data: null, error: { code: 'EWS03', message: 'open_start_changed' } } })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: answer([start('s1', '2026-10-12T07:00')]) } } })
    const res = await createGuardSoundoffAsSA(endInput, '/x')
    expect(res.error).toMatch(/cannot be filed for that Start/)
  })

  // FAILS IF the Start is removed between the two reads and the empty second read passes as "nothing after it".
  it('refuses when the second read no longer holds the Start itself', async () => {
    signInAs({ scope: { data: [], error: null }, isAdmin: true })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: [{ data: start('s1', '2026-10-12T07:00'), error: null }, { data: [], error: null }] } } })
    const res = await createGuardSoundoffAsSA(endInput, '/x')
    expect(res.error).toMatch(/Reload the page/)
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF a posted work date that is not the Start's own is written into the audit trail.
  it('records the Start\'s own Manila date in the audit entry, not the posted one', async () => {
    vi.mocked(logAuditEvent).mockClear()
    await file([start('s1', '2026-10-12T07:00')], { workDate: '2026-10-15' })
    expect(vi.mocked(logAuditEvent).mock.calls[0][0]).toMatchObject({ metadata: { work_date: '2026-10-12' } })
  })

  it('a failed re-read is "try again", never the noon path', async () => {
    signInAs({ scope: { data: [], error: null }, isAdmin: true })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: { data: null, error: { message: 'boom' } } } } })
    const res = await createGuardSoundoffAsSA(endInput, '/x')
    expect(res.error).toBeTruthy()
    expect(inserts()).toHaveLength(0)
  })

  it('without the id it is the noon stamp, as before', async () => {
    const out = await file([start('s1', '2026-10-12T07:00')], { closesStartId: undefined })
    expect(out.at).toBe('2026-10-12T12:00:00+08:00')
  })
})

// #821: a staff Start is stamped noon of its date, so it can land on top of a Start the guard (or another staff member) already has.
describe('createGuardSoundoffAsSA — a guard who already has a Start', () => {
  const own = (id: string, at: string, shift: 'DS' | 'NS', over: Row = {}) => start(id, at, { shift, filed_on_behalf: false, ...over })
  const staff = (id: string, at: string, shift: 'DS' | 'NS', over: Row = {}) => own(id, at, shift, { filed_on_behalf: true, ...over })

  async function file(rows: Row[], shift: 'DS' | 'NS') {
    signInAs({ scope: { data: [], error: null }, isAdmin: true })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: answer(rows) } } })
    return createGuardSoundoffAsSA({ ...input, shift: shift as 'DS' }, '/x')
  }
  const SAME_SHIFT = 'This guard already has a Start of Duty for this shift on October 12, 2026. Refresh the page to see it.'
  const STILL_OPEN = 'This guard has an open Start of Duty on October 12, 2026. File its End first.'

  // FAILS IF a second Start of the same shift lands (the guard's own End is then refused until staff delete it).
  it.each([
    ["the guard's own", [own('s1', '2026-10-12T06:50', 'DS')]],
    ['a staff-filed', [staff('s1', '2026-10-12T12:00', 'DS')]],
    ['an already ended', [own('s1', '2026-10-12T06:50', 'DS'), end('e1', '2026-10-12T11:00')]],
    ['one stamped after noon,', [own('s1', '2026-10-12T13:00', 'DS')]],
    ['one just after PHT midnight (the UTC day before),', [own('s1', '2026-10-12T00:10', 'DS')]],
  ])('refuses when %s Start of that shift and date exists', async (_n, rows) => {
    expect(await file(rows, 'DS')).toEqual({ error: SAME_SHIFT })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF a staff Start is stacked on the guard's own open Start because the form carried the other shift.
  it.each([
    ['nothing ended it', []],
    ['the only End is before it', [end('e0', '2026-10-12T05:00')]],
    ['the only End after it was removed', [end('e1', '2026-10-12T11:00', { deleted_at: pht('2026-10-12T11:30') })]],
    ["the only End after it is another guard's", [end('e1', '2026-10-12T11:00', { guard_id: 'g2' })]],
  ])("refuses the other shift while the guard's own Start is open: %s", async (_n, ends) => {
    expect(await file([own('s1', '2026-10-12T06:50', 'DS'), ...ends], 'NS')).toEqual({ error: STILL_OPEN })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF a legitimate backfill is blocked, leaving staff unable to record a duty that was worked.
  it.each([
    ['an older date while a newer Start is open', [own('s1', '2026-10-13T07:00', 'DS')], 'DS'],
    ['a date while an older Start is still open', [own('s1', '2026-10-11T23:50', 'DS')], 'DS'],
    ['a night Start after a finished day shift', [own('s1', '2026-10-12T06:50', 'DS'), end('e1', '2026-10-12T19:00')], 'NS'],
    ['a night Start after an open staff-filed day Start', [staff('s1', '2026-10-12T12:00', 'DS')], 'NS'],
    ["a day Start while the guard's own night Start (after noon) is open", [own('s1', '2026-10-12T18:50', 'NS')], 'DS'],
    ['a Start whose earlier one was removed', [own('s1', '2026-10-12T06:50', 'DS', { deleted_at: pht('2026-10-12T08:00') })], 'DS'],
    ["a Start while only another guard has one", [own('s1', '2026-10-12T06:50', 'DS', { guard_id: 'g2' })], 'DS'],
  ] as const)('allows %s', async (_n, rows, shift) => {
    expect(await file([...rows], shift)).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
  })

  // FAILS IF a read that did not answer passes as "no Start" (or "ended") and the second Start lands.
  it.each([
    ['the Starts read errors', 'start', { data: null, error: { message: 'boom' } }],
    ['the Starts read returns no list', 'start', { data: null, error: null }],
    ['the End read errors', 'end', { data: null, error: { message: 'boom' } }],
    ['the End read returns no list', 'end', { data: null, error: null }],
  ])('refuses with the retry text when %s', async (_n, type, broken) => {
    const ok = answer([own('s1', '2026-10-12T06:50', 'DS')])
    // Only this check's two reads break: the day's Starts (bounded above) and an End after one (bounded below). The
    // one-store reads before them use `lt`.
    const bound = type === 'start' ? 'lte' : 'gt'
    const isThisRead = (filters: [string, ...unknown[]][]) =>
      filters.some(([fn, col, v]) => fn === 'eq' && col === 'type' && v === type) && filters.some(([fn]) => fn === bound)
    signInAs({ scope: { data: [], error: null }, isAdmin: true })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: {
      select: (filters) => (isThisRead(filters) ? broken : ok(filters)),
    } } })
    const res = await createGuardSoundoffAsSA({ ...input, shift: 'NS' as 'DS' }, '/x')
    expect(res).toEqual({ error: 'The system was busy and your sound-off was not saved. Please try again.' })
    expect(inserts()).toHaveLength(0)
  })
})
