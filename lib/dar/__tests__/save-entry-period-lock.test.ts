import { describe, it, expect, vi, beforeEach } from 'vitest'

// saveDarEntry: the closed-period lock is fail-closed for non-admins; an admin bypasses it.
const h = vi.hoisted(() => ({
  role: 'supervisor' as string,
  lock: 'open' as string,
  from: vi.fn(),
  rpc: vi.fn(),
  periodLockState: vi.fn(),
  own: { ids: new Set<string>() } as { ids: Set<string> } | { error: string },
  ownCalls: 0,
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: h.from, rpc: h.rpc }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { dar: { amend: 'dar.amend', entry_saved: 'dar.entry_saved' } } }))
// the own-record lookup (service-role employees read) is scripted per test
vi.mock('@/lib/dtr/own-record', async (orig) => ({
  ...(await orig<typeof import('@/lib/dtr/own-record')>()),
  ownDtrGuardIds: async () => { h.ownCalls++; return h.own },
}))
vi.mock('@/lib/dar-scope', () => ({
  requireSupervisorCoverageOrAdmin: async () => ({ userId: 'u1', employeeId: 'e1', role: h.role }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'slow down' }),
}))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  periodLockMessage: (await orig<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  periodLockState: h.periodLockState,
}))

import { saveDarEntry } from '../save-entry'

const input = {
  detachmentId: 'd1', workDate: '2026-10-06', postId: 'p1', shift: 'DS',
  clientUpdatedAt: null,
} as unknown as Parameters<typeof saveDarEntry>[0]

beforeEach(() => {
  vi.clearAllMocks()
  h.role = 'supervisor'
  h.own = { ids: new Set() }; h.ownCalls = 0
  h.rpc.mockResolvedValue({ data: [{ conflict: false, updated_at: '2026-10-09T00:00:00Z', is_late: false }], error: null })
  h.periodLockState.mockImplementation(async () => h.lock)
  h.from.mockImplementation(() => { throw new Error('past the period lock') })
})

describe('saveDarEntry — an amendment whose time out is over 999 hours after the time in', () => {
  // Every read answers: the row is already submitted, so the save is an amendment that would reach dtr_entries.
  const chain = (table: string) => {
    const data = table === 'dar_entries' ? { draft_or_submitted: 'submitted', guard_id: 'g1', status_code: 'present', signed_at: null } : null
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'neq', 'is', 'order', 'limit']) b[m] = () => b
    b.maybeSingle = async () => ({ data, error: null })
    return b
  }
  it('is refused by name before the RPC (a 999.99 h credit would otherwise land on one date)', async () => {
    h.from.mockImplementation(chain)
    const out = await saveDarEntry({
      ...input, guardId: '11111111-1111-4111-8111-111111111111', statusCode: 'present',
      timeIn: '2026-10-06T07:00:00+08:00', timeOut: '2026-12-10T07:00:00+08:00',
    } as unknown as Parameters<typeof saveDarEntry>[0])
    expect(out).toMatchObject({ error: expect.stringContaining('more than 999 hours') })
  })
  it("'Jan 2 60 00:00 GMT' (a 2-digit year PostgreSQL reads as 2060) is refused as not valid", async () => {
    h.from.mockImplementation(chain)
    const out = await saveDarEntry({
      ...input, guardId: '11111111-1111-4111-8111-111111111111', statusCode: 'present',
      timeIn: '1960-01-01T00:00:00Z', timeOut: 'Jan 2 60 00:00 GMT',
    } as unknown as Parameters<typeof saveDarEntry>[0])
    expect(out).toMatchObject({ error: expect.stringContaining('not a valid') })
  })
  it('an unparseable time out is refused too', async () => {
    h.from.mockImplementation(chain)
    const out = await saveDarEntry({
      ...input, guardId: '11111111-1111-4111-8111-111111111111', statusCode: 'present',
      timeIn: '2026-10-06T07:00:00+08:00', timeOut: 'not-a-time',
    } as unknown as Parameters<typeof saveDarEntry>[0])
    expect(out).toMatchObject({ error: expect.stringContaining('not a valid') })
  })
})

describe('saveDarEntry — period lock', () => {
  it('closed → the closed wording, nothing read after the lock', async () => {
    h.lock = 'closed'
    expect(await saveDarEntry(input)).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(h.from).not.toHaveBeenCalled()
  })
  it('unknown (lookup failed) → refused with the try-again wording, nothing read after the lock', async () => {
    h.lock = 'unknown'
    expect(await saveDarEntry(input)).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(h.from).not.toHaveBeenCalled()
  })
  it('open → proceeds past the lock', async () => {
    h.lock = 'open'
    await expect(saveDarEntry(input)).rejects.toThrow('past the period lock')
  })
  it('admin bypasses the lock entirely (never even looked up)', async () => {
    h.role = 'admin'; h.lock = 'unknown'
    await expect(saveDarEntry(input)).rejects.toThrow('past the period lock')
    expect(h.periodLockState).not.toHaveBeenCalled()
  })
})

// EW #3259 follow-up (owner 2026-12-09): the supervisor makes the DAR, so a supervisor MAY put themselves on a line and enter its times (the own-line refusal of 2026-12-08 is lifted).
describe('saveDarEntry — own DAR line', () => {
  const OWN = 'abcdef01-0000-4000-8000-00000000000a'
  const OTHER = 'abcdef01-0000-4000-8000-00000000000b'
  beforeEach(() => { h.lock = 'open' })
  const chainWith = (prior: unknown) => (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'neq', 'is', 'order', 'limit']) b[m] = () => b
    b.maybeSingle = async () => ({ data: table === 'dar_entries' ? prior : null, error: null })
    return b
  }
  const save = (guardId: string | null) => saveDarEntry({
    ...input, guardId, statusCode: 'present', timeIn: '2026-10-06T07:00:00+08:00', timeOut: '2026-10-06T19:00:00+08:00',
  } as unknown as Parameters<typeof saveDarEntry>[0])

  // FAILS IF the save path refuses a non-admin supervisor whose own employee record is the line's guard (a supervisor could not put themselves on their own post and so could not submit the day's DAR),
  // or hands the RPC a guard id in the caller's spelling (the database answers in lowercase, so a refused cross-site claim would never be recorded for the office):
  // the line reaches the save RPC, a new line and an amendment of a filed own line alike, in any uuid spelling, with no own-record lookup.
  it('lets a non-admin supervisor save, move onto and amend a line on their own record: it reaches the RPC', async () => {
    h.own = { ids: new Set([OWN]) }
    h.from.mockImplementation(chainWith(null))
    expect(await save(OWN)).toMatchObject({ ok: true })
    expect(await save(OWN.toUpperCase())).toMatchObject({ ok: true })
    expect(h.rpc.mock.calls[1][1]).toMatchObject({ p_guard_id: OWN })
    h.from.mockImplementation(chainWith({ draft_or_submitted: 'submitted', guard_id: OWN, status_code: 'present', signed_at: null }))
    expect(await save(OWN)).toMatchObject({ ok: true })
    expect(await save(OTHER)).toMatchObject({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(4)
    expect(h.ownCalls).toBe(0)
  })

  // FAILS IF the database's own-line refusal (the closed-period trigger, 20270126100100; resolve_dtr_conflict raises the same message) reaches the card as the generic permission sentence.
  it('maps the database refusal (dar_own_line_refused) to its own sentence', async () => {
    h.from.mockImplementation(chainWith(null))
    h.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'dar_own_line_refused' } })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await save(OTHER)).toEqual({
      error: "The payroll period for this date is closed, so you can't add or change your own line on this DAR. Ask an admin to do it.",
    })
  })
})
