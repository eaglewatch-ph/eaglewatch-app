// mergeSplitSaDuty goes through the guarded RPC (PR 4a-2, Task 16). The RPC is faked at the supabase boundary; the
// canonical readers, the real periods/windows maths, the real fingerprint and the real own-record gate all run.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeWith, so, SA, PERIOD_1, PERIOD_2, twins, uid, type Req } from '@/__tests__/lib/sa-payroll/corrections/fake-admin'
import { soundoffFingerprint } from '@/lib/sa-payroll/corrections/fingerprint'
import { affectedWindows } from '@/lib/sa-payroll/corrections/windows'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'

const H = vi.hoisted(() => ({
  admin: null as unknown,
  adminAvailable: true,
  rpc: null as unknown as ReturnType<typeof import('vitest').vi.fn>,
}))
const audit = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const softDelete = vi.hoisted(() => vi.fn())
const adminGate = vi.hoisted(() => vi.fn())
const revalidatePath = vi.hoisted(() => vi.fn())
const userClient = vi.hoisted(() => vi.fn(async () => { throw new Error('the user client must not be used by the merge') }))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: userClient }))
vi.mock('@/lib/auth', () => ({ requireUser: async () => ({ id: 'u1' }), findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => 'sa1' }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: audit,
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b' }, sa_soundoff: { merge_split_duty: 'm' } },
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: softDelete }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: adminGate }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => H.adminAvailable, createAdminClient: () => H.admin }))

import { mergeSplitSaDuty } from '@/app/dashboard/reports/securityassistant/soundoff/actions'

const ACTOR = 'admin1'
type Row = Record<string, unknown>
const at = (r: Row) => r.submitted_at as string

// The 10-07 shape in a seeded period: Start, End, Start 25 s later, End.
const S1 = () => so(1, 'start', '2026-05-05T21:58:43Z')
const E1 = () => so(2, 'end', '2026-05-06T07:09:06Z')
const S2 = () => so(3, 'start', '2026-05-06T07:09:31Z')
const E2 = () => so(4, 'end', '2026-05-06T10:24:03Z')
const SPLIT = () => [S1(), E1(), S2(), E2()]

const PERIODS = twins(PERIOD_1, PERIOD_2)
const fingerprintOver = (rows: Row[], ts: string[]) => {
  const wins = affectedWindows(PERIODS, ts)
  const inWin = rows.filter((r) => r.sa_id === SA && wins.some((w) => {
    const b = saFetchBounds(w.startDate, w.endDate)
    const ms = Date.parse(at(r))
    return ms >= b.startMs && ms < b.endMs
  }))
  return soundoffFingerprint(inWin as never)
}

type RpcCall = { fn: string; args: Record<string, unknown> }
const rpcCalls = (): RpcCall[] => H.rpc.mock.calls.map(([fn, args]) => ({ fn, args }))

/** Builds the fake service-role client. `rpcImpl` plays the guarded RPC; the default plays migration C faithfully:
 *  the instant set is p_ts UNION the target rows' instants, the fingerprint is taken over the SA's rows in those windows,
 *  a mismatch is `conflict`, else the rows are trashed (the fake table is mutated, so later reads see the commit). */
function setup(rows: Row[], o: { rpcImpl?: (fn: string, args: Record<string, unknown>) => unknown; failWhen?: (q: Req) => boolean; intercept?: (q: Req) => Row[] | undefined; tables?: Record<string, Row[]> } = {}) {
  const fake = fakeWith(rows, { failWhen: o.failWhen, intercept: o.intercept, tables: { employees: [], ...o.tables } })
  const faithful = (_fn: string, a: Record<string, unknown>) => {
    const ids = a.p_ids as string[]
    const ts = [...(a.p_ts as string[]), ...rows.filter((r) => ids.includes(r.id as string)).map(at)]
    if (a.p_expected_fingerprint !== fingerprintOver(rows, ts)) return { data: { status: 'conflict', detail: 'sound-offs changed' }, error: null }
    for (const r of rows) if (ids.includes(r.id as string)) { r.deleted_at = new Date().toISOString(); r.deleted_by = ACTOR }
    return { data: { status: 'trashed', count: ids.length, windows: affectedWindows(PERIODS, ts).map((w) => ({ start: w.startDate, end: w.endDate })) }, error: null }
  }
  H.rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => (o.rpcImpl ?? faithful)(fn, args)) as never
  H.admin = { ...(fake.client as object), rpc: H.rpc }
  return { fake, rows }
}

// merge / RPC / reconcile failures log by design: keep the run quiet and assert where it matters
let errSpy: ReturnType<typeof vi.spyOn>
afterEach(() => { errSpy.mockRestore() })
beforeEach(() => {
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  audit.mockClear()
  softDelete.mockReset()
  revalidatePath.mockClear()
  userClient.mockClear()
  H.adminAvailable = true
  adminGate.mockReset().mockResolvedValue({ ok: true, access: { userId: ACTOR, isAdmin: true } })
})

describe('mergeSplitSaDuty — gate', () => {
  it('a denied gate reads nothing and writes nothing', async () => {
    const { fake } = setup(SPLIT())
    adminGate.mockResolvedValue({ ok: false, error: 'Only admins can merge duties' })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: 'Only admins can merge duties' })
    expect(fake.requests).toHaveLength(0)
    expect(H.rpc).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
  })

  it("refuses the admin's own record (alias-aware gate) and never calls the RPC", async () => {
    const { fake } = setup(SPLIT(), { tables: { employees: [{ id: SA, user_id: null, linked_user_ids: [ACTOR] }] } }) // the fake honours .or(aliasMatchOr(ACTOR)): the acting admin is a LINKED login of this SA record
    const res = await mergeSplitSaDuty(uid(3))
    expect(res).toEqual({ error: "You can't correct your own sound-offs — another admin has to." })
    expect(fake.requests.some((r) => r.table === 'employees')).toBe(true)
    expect(H.rpc).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
  })

  it('fails closed when the own-record lookup fails', async () => {
    setup(SPLIT(), { failWhen: (q) => q.table === 'employees' })
    const res = await mergeSplitSaDuty(uid(3))
    expect(res).toEqual({ error: expect.stringMatching(/Could not confirm this isn't your own payroll/) })
    expect(H.rpc).not.toHaveBeenCalled()
  })

  it('says so when the service-role client is not configured', async () => {
    setup(SPLIT())
    H.adminAvailable = false
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: expect.stringMatching(/unavailable right now/) })
    expect(H.rpc).not.toHaveBeenCalled()
  })
})

describe('mergeSplitSaDuty — the guarded commit', () => {
  it('happy path: one RPC call with the plan ids, the canonical fingerprint and p_ts = T; audit carries windows + fingerprint', async () => {
    const { rows } = setup(SPLIT())
    const res = await mergeSplitSaDuty(uid(3))
    expect(res).toEqual({ ok: true, merged: 2 })
    expect(rpcCalls()).toHaveLength(1)
    const { fn, args } = rpcCalls()[0]
    expect(fn).toBe('trash_sa_soundoffs_guarded')
    expect(args.p_actor).toBe(ACTOR)
    expect(args.p_sa_id).toBe(SA)
    expect(args.p_ids).toEqual([uid(2), uid(3)])
    // T = deleted E1 + deleted S2 (the current Start!) + previous Start + merged End, oldest first
    expect(args.p_ts).toEqual([at(S1()), at(E1()), at(S2()), at(E2())])
    expect(args.p_expected_fingerprint).toBe(fingerprintOver(rows.map((r) => ({ ...r, deleted_at: null })), args.p_ts as string[]))
    expect(args.p_reason).toBe('merge split duty')
    expect(softDelete).not.toHaveBeenCalled() // the admin bypass is gone for this path
    expect(userClient).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0][0]).toMatchObject({
      action: 'm', resourceId: uid(3),
      metadata: {
        sa_id: SA, trashed_ids: [uid(2), uid(3)], trashed: 2, previous_start_id: uid(1), merged_end_id: uid(4), verified: true,
        windows: [{ start: '2026-05-01', end: '2026-05-15' }], fingerprint: args.p_expected_fingerprint,
      },
    })
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/soundoff')
  })

  it('boundary: the deleted Start sits in the next window; T carries its instant, the fingerprint covers 18 May, no spurious conflict', async () => {
    const rows = [
      so(1, 'start', '2026-05-14T23:30:00Z'), // previous Start, kept (only May 1-15's padded window)
      so(2, 'start', '2026-05-15T00:10:00Z'), // current Start, deleted (May 1-15 AND May 16-31)
      so(5, 'start', '2026-05-18T02:00:00Z'), // another sound-off: outside window 1, inside window 2 (not an End, so it is NOT in T by itself)
    ]
    setup(rows)
    const res = await mergeSplitSaDuty(uid(2))
    expect(res).toEqual({ ok: true, merged: 1 })
    const { args } = rpcCalls()[0]
    expect(args.p_ts).toContain('2026-05-15T00:10:00Z')
    const wins = affectedWindows(PERIODS, args.p_ts as string[])
    expect(wins.map((w) => w.startDate)).toEqual(['2026-05-01', '2026-05-16'])
    expect(audit.mock.calls[0][0].metadata.windows).toEqual([{ start: '2026-05-01', end: '2026-05-15' }, { start: '2026-05-16', end: '2026-05-31' }])
  })

  it('a T without the deleted Start would pick one window and mismatch (the failure this guards against)', () => {
    const rows = [so(1, 'start', '2026-05-14T23:30:00Z'), so(2, 'start', '2026-05-15T00:10:00Z'), so(5, 'start', '2026-05-18T02:00:00Z')]
    const wrongT = ['2026-05-14T23:30:00Z']
    const rightT = ['2026-05-14T23:30:00Z', '2026-05-15T00:10:00Z']
    expect(affectedWindows(PERIODS, wrongT)).toHaveLength(1)
    expect(fingerprintOver(rows, wrongT)).not.toBe(fingerprintOver(rows, rightT))
  })

  it('refuses a merge in a settled period end to end: the RPC says submitted_window, the user sees the period code, Trash is never called', async () => {
    setup(SPLIT(), { rpcImpl: () => ({ data: { status: 'submitted_window', periods: ['1526'] }, error: null }) })
    const res = await mergeSplitSaDuty(uid(3))
    expect(res).toEqual({ error: 'This duty is in payroll period 1526, which is already submitted — send the period back first, then merge.' })
    expect(softDelete).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it.each([
    ['conflict', { status: 'conflict', detail: 'sound-offs changed' }, 'Sound-offs changed — reload and try again.'],
    ['own_record', { status: 'own_record' }, "You can't correct your own sound-offs — another admin has to."],
    ['forbidden', { status: 'forbidden' }, 'Only an active admin can merge duties.'],
    ['invalid', { status: 'invalid', detail: 'ids' }, 'Those sound-offs can no longer be merged — reload and check the duty.'],
  ])('%s -> the matching message, no audit', async (_n, reply, message) => {
    setup(SPLIT(), { rpcImpl: () => ({ data: reply, error: null }) })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: message })
    expect(audit).not.toHaveBeenCalled()
  })

  it('a deadlock is retried exactly once', async () => {
    let n = 0
    const { rows } = setup(SPLIT(), { rpcImpl: (_f, a) => {
      n++
      if (n === 1) return { data: null, error: { code: '40P01', message: 'deadlock detected' } }
      for (const r of rows) if ((a.p_ids as string[]).includes(r.id as string)) { r.deleted_at = new Date().toISOString(); r.deleted_by = ACTOR }
      return { data: { status: 'trashed', count: (a.p_ids as string[]).length, windows: [] }, error: null }
    } })
    expect(await mergeSplitSaDuty(uid(3))).toMatchObject({ ok: true })
    expect(H.rpc).toHaveBeenCalledTimes(2)
  })

  it('a successful reply that does not pair the planned End (a concurrent change) is not reported as success', async () => {
    const { rows } = setup(SPLIT(), { rpcImpl: (_f, a) => {
      const ids = a.p_ids as string[]
      for (const r of rows) if (ids.includes(r.id as string)) { r.deleted_at = 'x'; r.deleted_by = ACTOR }
      rows.find((r) => r.id === uid(1))!.deleted_at = 'y' // someone trashed the earlier Start meanwhile
      return { data: { status: 'trashed', count: ids.length, windows: [] }, error: null }
    } })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: expect.stringMatching(/changed at the same time/) })
    expect(audit.mock.calls[0][0].metadata.verified).toBe(false)
  })

  it('an unknown reply is unavailable (fail closed): nothing confirmed, the user is told to reload', async () => {
    setup(SPLIT(), { rpcImpl: () => ({ data: { status: 'applied', windows: [] }, error: null }) })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: "Couldn't confirm the merge — reload and check the duty before trying again." })
    expect(audit).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalled()
  })
})

describe('mergeSplitSaDuty — a lost reply (ambiguous outcome)', () => {
  it('rpc rejects and the rows are still live: "couldn\'t confirm", revalidated, no audit', async () => {
    setup(SPLIT(), { rpcImpl: () => { throw new Error('socket hang up') } })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: "Couldn't confirm the merge — reload and check the duty before trying again." })
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] commit rpc threw', expect.objectContaining({ kind: 'trash_sa_soundoffs_guarded' }))
    expect(audit).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/soundoff')
  })

  it('rpc rejects AFTER committing (all rows trashed by this actor): runs the success tail', async () => {
    const { rows } = setup(SPLIT(), { rpcImpl: (_f, a) => {
      for (const r of rows) if ((a.p_ids as string[]).includes(r.id as string)) { r.deleted_at = new Date().toISOString(); r.deleted_by = ACTOR }
      throw new Error('socket hang up')
    } })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ ok: true, merged: 2 })
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0][0].metadata).toMatchObject({ trashed_ids: [uid(2), uid(3)], reconciled: true })
  })

  it('rows trashed by SOMEONE ELSE do not count as ours', async () => {
    const { rows } = setup(SPLIT(), { rpcImpl: (_f, a) => {
      for (const r of rows) if ((a.p_ids as string[]).includes(r.id as string)) { r.deleted_at = new Date().toISOString(); r.deleted_by = 'someone-else' }
      throw new Error('socket hang up')
    } })
    expect(await mergeSplitSaDuty(uid(3))).toMatchObject({ error: expect.stringMatching(/Couldn't confirm/) })
    expect(audit).not.toHaveBeenCalled()
  })

  it('a trash by the same admin BEFORE this attempt is not re-audited as this attempt', async () => {
    const { rows } = setup(SPLIT(), { rpcImpl: (_f, a) => {
      for (const r of rows) if ((a.p_ids as string[]).includes(r.id as string)) { r.deleted_at = '2026-01-01T00:00:00Z'; r.deleted_by = ACTOR }
      throw new Error('socket hang up')
    } })
    expect(await mergeSplitSaDuty(uid(3))).toMatchObject({ error: expect.stringMatching(/Couldn't confirm/) })
    expect(audit).not.toHaveBeenCalled()
  })

  it('a failing re-read is unknown, never success', async () => {
    const { rows } = setup(SPLIT(), {
      rpcImpl: (_f, a) => {
        for (const r of rows) if ((a.p_ids as string[]).includes(r.id as string)) { r.deleted_at = new Date().toISOString(); r.deleted_by = ACTOR }
        throw new Error('socket hang up')
      },
      failWhen: (q) => q.table === 'sa_soundoffs' && q.filters.some(([op]) => op === 'in'),
    })
    expect(await mergeSplitSaDuty(uid(3))).toMatchObject({ error: expect.stringMatching(/Couldn't confirm/) })
    expect(audit).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll/corrections] trash reconcile failed', expect.objectContaining({ code: 'XX000' }))
  })
})

describe('mergeSplitSaDuty — the plan and the strict reads', () => {
  it('stage 2 re-plan differs (a row appeared between the reads): "changed — reload", the RPC is never called', async () => {
    // The canonical read (no deleted_at filter) sees a Start that the stage-1 timeline did not.
    const extra = so(9, 'start', '2026-05-06T07:09:20Z')
    setup(SPLIT(), { intercept: (q) => (q.kind === 'canonical' ? [...SPLIT(), extra] : undefined) })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: "This SA's sound-offs changed — reload and try again." })
    expect(H.rpc).not.toHaveBeenCalled()
  })

  it('the merged End changing between the reads is also a mismatch', async () => {
    const laterEnd = so(9, 'end', '2026-05-06T09:00:00Z') // closes the merged duty earlier than E2
    setup(SPLIT(), { intercept: (q) => (q.kind === 'canonical' ? [...SPLIT(), laterEnd] : undefined) })
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: "This SA's sound-offs changed — reload and try again." })
    expect(H.rpc).not.toHaveBeenCalled()
  })

  it('refuses when the plan does not allow it (gap too long) and calls nothing', async () => {
    const rows = [S1(), E1(), so(3, 'start', '2026-05-06T09:30:00Z'), E2()]
    setup(rows)
    expect(await mergeSplitSaDuty(uid(3))).toMatchObject({ error: expect.stringMatching(/more than 60 minutes/) })
    expect(H.rpc).not.toHaveBeenCalled()
  })

  it('a Start that is not found or not a Start is refused', async () => {
    setup(SPLIT())
    expect(await mergeSplitSaDuty('nope')).toEqual({ error: 'That Start of Duty no longer exists.' })
    expect(await mergeSplitSaDuty(uid(2))).toEqual({ error: 'That Start of Duty no longer exists.' })
  })

  it('a duty outside every seeded payroll period still merges: one RPC call with the empty-set fingerprint, no canonical read', async () => {
    const rows = [so(1, 'start', '2027-01-05T01:00:00Z'), so(2, 'start', '2027-01-05T02:00:00Z')]
    const { fake } = setup(rows)
    expect(await mergeSplitSaDuty(uid(2))).toEqual({ ok: true, merged: 1 })
    expect(rpcCalls()).toHaveLength(1)
    const { args } = rpcCalls()[0]
    expect(args.p_expected_fingerprint).toBe(soundoffFingerprint([]))
    expect(args.p_ts).toEqual(['2027-01-05T01:00:00Z', '2027-01-05T02:00:00Z'])
    expect(args.p_ids).toEqual([uid(2)])
    expect(fake.requests.some((r) => r.kind === 'canonical')).toBe(false)
    expect(audit.mock.calls[0][0].metadata).toMatchObject({ verified: true, fingerprint: soundoffFingerprint([]) })
  })

  it('outside every period, the read-back still catches a different pairing', async () => {
    const rows = [so(1, 'start', '2027-01-05T01:00:00Z'), so(2, 'start', '2027-01-05T02:00:00Z')]
    setup(rows, { rpcImpl: (_f, a) => {
      for (const r of rows) if ((a.p_ids as string[]).includes(r.id as string)) { r.deleted_at = new Date().toISOString(); r.deleted_by = ACTOR }
      rows.find((r) => r.id === uid(1))!.deleted_at = 'y'
      return { data: { status: 'trashed', count: 1, windows: [] }, error: null }
    } })
    expect(await mergeSplitSaDuty(uid(2))).toMatchObject({ error: expect.stringMatching(/changed at the same time/) })
  })

  // every strict read failing writes nothing
  const START_READ = (q: Req) => q.table === 'sa_soundoffs' && q.filters.some(([op, a]) => op === 'eq' && a[0] === 'id')
  const TIMELINE_READ = (q: Req) => q.table === 'sa_soundoffs' && q.filters.some(([op]) => op === 'lte')
  const PERIODS_READ = (q: Req) => q.table === 'payroll_periods'
  const CANONICAL_READ = (q: Req) => q.kind === 'canonical'
  it.each([
    ['the Start row', START_READ],
    ['the timeline', TIMELINE_READ],
    ['the payroll periods', PERIODS_READ],
    ['the canonical window rows', CANONICAL_READ],
  ])('a failing read of %s is an error and nothing is written', async (_n, failWhen) => {
    setup(SPLIT(), { failWhen })
    const res = await mergeSplitSaDuty(uid(3))
    expect(res).toMatchObject({ error: expect.any(String) })
    expect(H.rpc).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })
})
