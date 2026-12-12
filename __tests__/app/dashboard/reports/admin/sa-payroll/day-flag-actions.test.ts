import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  gate: vi.fn(),
  audit: vi.fn(async (..._a: unknown[]) => {}),
  notify: vi.fn(),
  revalidate: vi.fn(),
  rateGate: vi.fn(),
  rate: { allowed: true } as { allowed: boolean; retryAfter?: number },
  own: { ok: true, ids: new Set<string>() } as { ok: true; ids: Set<string> } | { ok: false },
  hasAdmin: true,
  client: null as unknown,
  admin: null as unknown,
}))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({}))
// one fake state serves the caller's SESSION client and the service-role writer; each logs its calls under its own tag
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => h.hasAdmin, createAdminClient: () => h.admin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => h.gate(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: (...a: unknown[]) => { h.rateGate(...a); return Promise.resolve(h.rate) }, rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: async () => h.own,
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: (...a: unknown[]) => h.audit(...a) }))
vi.mock('@/lib/sa-payroll/day-flag-notify', () => ({ notifySaOfDayFlag: (...a: unknown[]) => h.notify(...a) }))

import { flagSaPayrollDay, clearSaPayrollDayFlag } from '@/app/dashboard/reports/admin/sa-payroll/[id]/day-flag-actions'
import { OWN_DMC_ERROR } from '@/lib/sa-payroll/review-authority'
import { FLAG_ALREADY_CLEARED, FLAG_ALREADY_OPEN, FLAG_NOT_PENDING, FLAG_OUT_OF_PERIOD, isDayFlagStaleRefusal } from '@/lib/sa-payroll/day-flag-copy'

const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DMC = '11111111-1111-4111-8111-111111111111'
const FLAG = '22222222-2222-4222-8222-222222222222'
const SA = '33333333-3333-4333-8333-333333333333'
const PERIOD_ID = '44444444-4444-4444-8444-444444444444'
const NOTE = 'SECRET-NOTE the End of duty looks wrong'

type Row = Record<string, unknown>
type S = { dmc: Row | null; dmcError: unknown; periodError: unknown; flags: Row[]; insertError: { code: string } | null; insertStatus0: boolean; updateError: unknown; inserted: Row[]; raceClear: boolean; log: string[] }
type Q = { op: 'select' | 'insert' | 'update'; cols?: string; payload?: Row; eq: Record<string, unknown>; isNull: string[] }

const dmcRow = (over: Row = {}): Row => ({
  id: DMC, sa_id: SA, review_status: 'pending', submitted_at: '2026-11-04T01:00:00Z', payroll_period_id: PERIOD_ID,
  payroll_periods: { period_code: 'P1', start_date: '2026-11-01', end_date: '2026-11-15' }, ...over,
})
const freshState = (): S => ({ dmc: dmcRow(), dmcError: null, periodError: null, flags: [], insertError: null, insertStatus0: false, updateError: null, inserted: [], raceClear: false, log: [] })

function run(table: string, q: Q, s: S) {
  if (table === 'sa_payroll_dmcs') {
    // the period read (the action's own, after the gate) is the only one that selects payroll_period_id
    if (q.cols?.includes('payroll_period_id') && s.periodError) return { data: null, error: s.periodError, status: 500 }
    return { data: s.dmc, error: s.dmcError, status: 200 }
  }
  if (table !== 'sa_payroll_day_flags') throw new Error(`unexpected table ${table}`)
  if (q.op === 'insert') {
    if (s.insertError) return { data: null, error: s.insertError, status: 409 }
    if (s.insertStatus0) return { data: null, error: null, status: 0 }
    const row = { id: FLAG, cleared_at: null, cleared_by: null, ...q.payload }
    s.flags.push(row); s.inserted.push(row)
    return { data: { id: FLAG }, error: null, status: 201 }
  }
  // a concurrent admin clears the flag between our read and our conditional update
  if (q.op === 'update' && s.raceClear) for (const f of s.flags) f.cleared_at = f.cleared_at ?? 'raced'
  const match = s.flags.filter((f) => Object.entries(q.eq).every(([k, v]) => f[k] === v) && q.isNull.every((k) => f[k] == null))
  if (q.op === 'update') {
    for (const f of match) Object.assign(f, q.payload)
    return { data: match.map((f) => ({ id: f.id })), error: s.updateError, status: 200 }
  }
  return { data: match[0] ?? null, error: null, status: 200 }
}
function fakeClient(s: S, tag: 'session' | 'writer') {
  return {
    from(table: string) {
      s.log.push(`${tag}:${table}`)
      const q: Q = { op: 'select', eq: {}, isNull: [] }
      const b: Record<string, unknown> = {}
      b.select = (cols?: string) => { q.cols = cols; return b }
      b.insert = (p: Row) => { q.op = 'insert'; q.payload = p; return b }
      b.update = (p: Row) => { q.op = 'update'; q.payload = p; return b }
      b.eq = (k: string, v: unknown) => { q.eq[k] = v; return b }
      b.is = (k: string) => { q.isNull.push(k); return b }
      b.single = () => b
      b.maybeSingle = () => b
      b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run(table, q, s)).then(res, rej)
      return b
    },
  }
}

let s: S
beforeEach(() => {
  vi.clearAllMocks()
  s = freshState()
  h.client = fakeClient(s, 'session')
  h.admin = fakeClient(s, 'writer')
  h.hasAdmin = true
  h.rate = { allowed: true }
  h.own = { ok: true, ids: new Set() }
  h.gate.mockResolvedValue({ ok: true, access: { userId: ADMIN } })
  h.notify.mockResolvedValue({ notified: 1, skipped: null })
})

/** A gate refusal must stop everything: the rate bucket is not touched and the service-role writer is never used. */
function expectNothingPastTheGate() {
  expect(h.rateGate).not.toHaveBeenCalled()
  expect(s.log.filter((l) => l.startsWith('writer:'))).toEqual([])
}

describe('flagSaPayrollDay', () => {
  it('flags a day of a pending DMC, audits ids only, notifies the SA, calls no revalidatePath (h21: the SA page is request-rendered)', async () => {
    const out = await flagSaPayrollDay(DMC, '2026-11-03', `  ${NOTE}  `)
    expect(out).toEqual({ ok: true, data: { flagId: FLAG, notified: true } })
    expect(s.inserted).toHaveLength(1)
    expect(s.inserted[0]).toMatchObject({ dmc_id: DMC, work_date: '2026-11-03', note: NOTE, flagged_by: ADMIN })
    expect(h.gate).toHaveBeenCalledWith('reports-admin', expect.any(String))
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify.mock.calls[0][1]).toMatchObject({ saId: SA, flagId: FLAG, dmcId: DMC, workDate: '2026-11-03', periodId: PERIOD_ID, periodStart: '2026-11-01', periodEnd: '2026-11-15', note: NOTE })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit.mock.calls[0][0]).toMatchObject({ action: 'sa_payroll.day_flagged', resourceType: 'sa_payroll_dmcs', resourceId: DMC, metadata: { flagId: FLAG, workDate: '2026-11-03', saId: SA } })
    // the admin client refreshes once (hard rule h21); the SA payroll page is cookie-rendered per request, so nothing is revalidated here
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('the note text never reaches the audit log', async () => {
    await flagSaPayrollDay(DMC, '2026-11-03', NOTE)
    expect(JSON.stringify(h.audit.mock.calls)).not.toContain('SECRET-NOTE')
  })

  it('is refused for a caller without reports-admin edit access: nothing is read or written', async () => {
    h.gate.mockResolvedValue({ ok: false, error: 'Only admins can review SA payroll.' })
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'Only admins can review SA payroll.' })
    expect(s.inserted).toEqual([])
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expectNothingPastTheGate()
  })

  it('refuses the caller\'s OWN DMC (any of their employee records)', async () => {
    h.own = { ok: true, ids: new Set([SA]) }
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: OWN_DMC_ERROR })
    expect(s.inserted).toEqual([])
    expect(h.notify).not.toHaveBeenCalled()
    expectNothingPastTheGate()
  })

  it('fails closed when the own-record lookup fails', async () => {
    h.own = { ok: false }
    const out = await flagSaPayrollDay(DMC, '2026-11-03', NOTE)
    expect('error' in out && out.error).toMatch(/isn't your own payroll/)
    expect(s.inserted).toEqual([])
    expectNothingPastTheGate()
  })

  it('refuses a DMC that is not pending (approved, denied) or was never submitted', async () => {
    for (const over of [{ review_status: 'approved' }, { review_status: 'denied' }, { submitted_at: null }]) {
      s.dmc = dmcRow(over)
      expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'This payroll is no longer pending.' })
    }
    expect(s.inserted).toEqual([])
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('uses the day-review rate bucket (the tick actions\' bucket), keyed on the admin', async () => {
    await flagSaPayrollDay(DMC, '2026-11-03', NOTE)
    expect(h.rateGate.mock.calls[0].slice(0, 2)).toEqual(['sa_payroll_day_tick', ADMIN])
  })

  it('is rate limited with the same gate as the tick actions', async () => {
    h.rate = { allowed: false, retryAfter: 5 }
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'slow down' })
    expect(s.inserted).toEqual([])
  })

  it('refuses a day outside the DMC period and malformed input', async () => {
    expect(await flagSaPayrollDay(DMC, '2026-11-16', NOTE)).toEqual({ error: 'That day is outside this payroll period.' })
    expect(await flagSaPayrollDay(DMC, '2026-10-31', NOTE)).toEqual({ error: 'That day is outside this payroll period.' })
    expect('error' in (await flagSaPayrollDay('not-a-uuid', '2026-11-03', NOTE))).toBe(true)
    expect('error' in (await flagSaPayrollDay(DMC, '2026-02-30', NOTE))).toBe(true)
    expect(s.inserted).toEqual([])
  })

  it('refuses an empty or oversized note before reading anything', async () => {
    expect(await flagSaPayrollDay(DMC, '2026-11-03', '   ')).toEqual({ error: 'Write a note of 1 to 500 characters.' })
    expect(await flagSaPayrollDay(DMC, '2026-11-03', 'x'.repeat(501))).toEqual({ error: 'Write a note of 1 to 500 characters.' })
    // the table also refuses any all-whitespace note (note ~ '\S'): same rule here, before anything is written
    expect(await flagSaPayrollDay(DMC, '2026-11-03', '\n\t ')).toEqual({ error: 'Write a note of 1 to 500 characters.' })
    expect(h.gate).not.toHaveBeenCalled()
  })

  it('a day that already has an open flag is refused with a clear-it-first message; nothing is sent', async () => {
    s.insertError = { code: '23505' }
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'This day already has an open flag — clear it first.' })
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('any other insert failure shows fixed copy, not database text', async () => {
    s.insertError = { code: 'XX000', message: 'relation exploded' } as never
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'Could not flag this day — try again.' })
  })

  it('a failed period read reports "Could not load this DMC" and writes nothing', async () => {
    s.periodError = { code: 'XX000', message: 'boom' }
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'Could not load this DMC — try again.' })
    expect(s.inserted).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('an insert that resolves with status 0 (network failure) shows the fixed copy: no audit, no notice', async () => {
    s.insertStatus0 = true
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ error: 'Could not flag this day — try again.' })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('a missing DMC is reported, not guessed', async () => {
    s.dmc = null
    expect('error' in (await flagSaPayrollDay(DMC, '2026-11-03', NOTE))).toBe(true)
    expect(s.inserted).toEqual([])
  })

  it('no result string, audit row or notice error ever carries the note', async () => {
    const outs = [await flagSaPayrollDay(DMC, '2026-11-03', NOTE)]
    s.insertError = { code: 'XX000', message: NOTE } as never
    outs.push(await flagSaPayrollDay(DMC, '2026-11-04', NOTE))
    expect(JSON.stringify(outs)).not.toContain('SECRET-NOTE')
    expect(JSON.stringify(h.audit.mock.calls)).not.toContain('SECRET-NOTE')
  })

  it('a failed SA notice does not undo the flag, and the log line carries ids only (never the note)', async () => {
    h.notify.mockRejectedValue(new Error('notifications down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await flagSaPayrollDay(DMC, '2026-11-03', NOTE)
    expect(out).toEqual({ ok: true, data: { flagId: FLAG, notified: false } })
    expect(s.inserted).toHaveLength(1)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe('[sa-payroll/day-flags] SA notice failed')
    expect(JSON.stringify(spy.mock.calls)).not.toContain('SECRET-NOTE')
    spy.mockRestore()
  })

  it('an SA with no login or who muted the kind is reported as not notified', async () => {
    h.notify.mockResolvedValue({ notified: 0, skipped: 'opted_out' })
    expect(await flagSaPayrollDay(DMC, '2026-11-03', NOTE)).toEqual({ ok: true, data: { flagId: FLAG, notified: false } })
  })

  it('without the service role the action is unavailable', async () => {
    h.hasAdmin = false
    expect('error' in (await flagSaPayrollDay(DMC, '2026-11-03', NOTE))).toBe(true)
    expect(s.inserted).toEqual([])
  })
})

describe('stale refusals are the exported client constants (the panel refreshes on them)', () => {
  it('flag: not pending and already open return exactly the constants, and both count as stale', async () => {
    s.dmc = dmcRow({ review_status: 'approved' })
    const notPending = await flagSaPayrollDay(DMC, '2026-11-03', NOTE)
    expect(notPending).toEqual({ error: FLAG_NOT_PENDING })
    s.dmc = dmcRow()
    s.insertError = { code: '23505' }
    const open = await flagSaPayrollDay(DMC, '2026-11-03', NOTE)
    expect(open).toEqual({ error: FLAG_ALREADY_OPEN })
    for (const r of [notPending, open]) expect(isDayFlagStaleRefusal((r as { error: string }).error)).toBe(true)
  })
  it('flag: an out-of-period day is NOT stale', async () => {
    const r = await flagSaPayrollDay(DMC, '2026-11-16', NOTE)
    expect(r).toEqual({ error: FLAG_OUT_OF_PERIOD })
    expect(isDayFlagStaleRefusal(FLAG_OUT_OF_PERIOD)).toBe(false)
  })
  it('clear: an already-cleared flag (read or lost race) returns exactly the constant, and it is stale', async () => {
    const row = (over: Row = {}): Row => ({ id: FLAG, dmc_id: DMC, work_date: '2026-11-03', cleared_at: null, cleared_by: null, ...over })
    s.flags.push(row({ cleared_at: '2026-11-04T00:00:00Z', cleared_by: ADMIN }))
    const read = await clearSaPayrollDayFlag(FLAG)
    expect(read).toEqual({ error: FLAG_ALREADY_CLEARED })
    s.flags.length = 0
    s.flags.push(row())
    s.raceClear = true
    const race = await clearSaPayrollDayFlag(FLAG)
    expect(race).toEqual({ error: FLAG_ALREADY_CLEARED })
    for (const r of [read, race]) expect(isDayFlagStaleRefusal((r as { error: string }).error)).toBe(true)
  })
})

describe('clearSaPayrollDayFlag', () => {
  const openFlag = (over: Row = {}): Row => ({ id: FLAG, dmc_id: DMC, work_date: '2026-11-03', cleared_at: null, cleared_by: null, ...over })

  it('clears an open flag, audits ids only, sends no notice', async () => {
    s.flags.push(openFlag())
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ ok: true, data: { flagId: FLAG } })
    expect(s.flags[0].cleared_by).toBe(ADMIN)
    expect(typeof s.flags[0].cleared_at).toBe('string')
    expect(h.audit.mock.calls[0][0]).toMatchObject({ action: 'sa_payroll.day_flag_cleared', resourceType: 'sa_payroll_dmcs', resourceId: DMC, metadata: { flagId: FLAG, workDate: '2026-11-03' } })
    expect(h.notify).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('still clears on a DMC that is no longer pending (a stale flag must not be stuck on the SA grid)', async () => {
    s.flags.push(openFlag())
    s.dmc = dmcRow({ review_status: 'approved' })
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ ok: true, data: { flagId: FLAG } })
  })

  it('is refused without edit access and on the caller\'s own DMC', async () => {
    s.flags.push(openFlag())
    h.gate.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'nope' })
    h.gate.mockResolvedValue({ ok: true, access: { userId: ADMIN } })
    h.own = { ok: true, ids: new Set([SA]) }
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: OWN_DMC_ERROR })
    expect(s.flags[0].cleared_at).toBeNull()
    expectNothingPastTheGate()
  })

  it('a gate refusal never reaches the rate bucket or the service-role writer', async () => {
    s.flags.push(openFlag())
    h.gate.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'nope' })
    expectNothingPastTheGate()
  })

  it('a refused update (database error) shows fixed copy and is not audited or revalidated', async () => {
    s.flags.push(openFlag())
    s.updateError = { code: 'XX000', message: 'relation exploded' }
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'Could not clear this flag — try again.' })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('uses the day-review rate bucket', async () => {
    s.flags.push(openFlag())
    await clearSaPayrollDayFlag(FLAG)
    expect(h.rateGate.mock.calls[0].slice(0, 2)).toEqual(['sa_payroll_day_tick', ADMIN])
  })

  it('is rate limited', async () => {
    s.flags.push(openFlag())
    h.rate = { allowed: false, retryAfter: 5 }
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'slow down' })
    expect(s.flags[0].cleared_at).toBeNull()
  })

  it('an already-cleared flag and an unknown flag are reported', async () => {
    s.flags.push(openFlag({ cleared_at: '2026-11-04T00:00:00Z', cleared_by: ADMIN }))
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'This flag was already cleared.' })
    s.flags.length = 0
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'Flag not found.' })
    expect('error' in (await clearSaPayrollDayFlag('not-a-uuid'))).toBe(true)
  })

  it('a lost race (another admin cleared it between our read and our update) is reported and not audited', async () => {
    s.flags.push(openFlag())
    s.raceClear = true
    expect(await clearSaPayrollDayFlag(FLAG)).toEqual({ error: 'This flag was already cleared.' })
    expect(h.audit).not.toHaveBeenCalled()
  })
})
