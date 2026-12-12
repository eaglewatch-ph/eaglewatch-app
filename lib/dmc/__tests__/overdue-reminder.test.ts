import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
const h = vi.hoisted(() => ({
  load: vi.fn(),
  resolve: vi.fn(),
  canView: vi.fn(),
}))
vi.mock('../unsigned-dmc', () => ({ loadUnsignedDmc: h.load }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: h.resolve }))
vi.mock('../signed-scan-notify', () => ({ recipientsWhoCanViewDmc: h.canView }))

import { runDmcSignedOverdue } from '../overdue-reminder'

type Note = { id: string; recipient_id: string; kind: string; payload: Record<string, unknown>; created_at: string }

/** A notifications table that remembers inserts (stamped with the test clock `at`), so a second run sees what the first one sent. */
function fakeDb(opts: { readError?: boolean; owns?: Record<string, string[]>; insertCode?: string; failFor?: { current: string | null }; status0?: boolean } = {}) {
  const notes: Note[] = []
  let n = 0
  const sb = {
    notes,
    at: '',
    // dmc_owner_detachment_ids(login, write): by default both logins of e1 own d1. `lookup` feeds the pre-filter read, `scopeAtInsert` the scope the
    // single-statement insert (dmc_insert_signed_overdue_notice) sees at that moment.
    lookup: async (a: { p_actor: string }): Promise<{ data: string[] | null; error: { message: string } | null }> => ({ data: (opts.owns ?? { u1: ['d1'], u1b: ['d1'] })[a.p_actor] ?? [], error: null }),
    scopeAtInsert: (login: string, det: string) => ((opts.owns ?? { u1: ['d1'], u1b: ['d1'] })[login] ?? []).includes(det),
    rpc: async (fn: string, a: { p_actor?: string; p_recipient?: string; p_detachment?: string; p_payload?: Record<string, unknown> }): Promise<{ data: unknown; error: { code?: string; message: string } | null; status?: number }> => {
      if (fn === 'dmc_owner_detachment_ids') return sb.lookup(a as { p_actor: string })
      if (opts.insertCode) return { data: null, error: { code: opts.insertCode, message: 'duplicate key' } }
      if (opts.status0) return { data: null, error: null, status: 0 }
      if (!sb.scopeAtInsert(a.p_recipient!, a.p_detachment!)) return { data: false, error: null, status: 200 }
      notes.push({ id: `n${++n}`, recipient_id: a.p_recipient!, kind: 'dmc.signed_overdue_sa', payload: a.p_payload!, created_at: sb.at })
      return { data: true, error: null, status: 200 }
    },
    from(table: string) {
      if (table === 'employees') {
        return { select: () => ({ in: () => ({ order: () => ({ range: async () => ({ data: [{ id: 'e1', user_id: 'u1', linked_user_ids: ['u1b'] }], error: null, status: 200 }) }) }) }) }
      }
      const q: any = { kind: '', since: '', asOf: '' }
      q.select = () => q
      q.eq = (c: string, v: string) => { if (c === 'kind') q.kind = v; else if (c === 'payload->>as_of') q.asOf = v; return q }
      q.gte = (_c: string, v: string) => { q.since = v; return q }
      q.order = () => q
      q.range = async (from: number, to: number) => opts.readError
        ? { data: null, error: { message: 'boom' }, status: 500 }
        : { data: notes.filter((x) => x.kind === q.kind && x.created_at >= q.since && (!q.asOf || x.payload.as_of === q.asOf)).slice(from, to + 1), error: null, status: 200 }
      q.insert = async (input: Omit<Note, 'id' | 'created_at'> | Array<Omit<Note, 'id' | 'created_at'>>) => {
        if (opts.insertCode) return { error: { code: opts.insertCode, message: 'duplicate key' } }
        if (opts.status0) return { error: null, status: 0 }
        if (opts.failFor?.current && (Array.isArray(input) ? input : [input]).some((r) => r.recipient_id === opts.failFor!.current)) return { error: { code: '08006', message: 'down' } }
        for (const r of Array.isArray(input) ? input : [input]) notes.push({ ...r, id: `n${++n}`, created_at: sb.at })
        return { error: null, status: 201 }
      }
      return q
    },
  }
  return sb
}

const row = (over: Record<string, unknown> = {}) => ({
  detachmentId: 'd1', detachmentName: 'Store One', clientId: 'c1', clientName: 'McDonalds', periodCode: '2426', periodStart: '2026-12-07', periodEnd: '2026-12-21',
  status: 'not_saved', dueDate: '2026-12-25', overdue: true, saName: 'SA One', ...over,
})
const NOW = new Date('2026-12-30T00:30:00Z') // 08:30 PHT, 2026-12-30
const run = (sb: ReturnType<typeof fakeDb>, now: Date) => { sb.at = now.toISOString(); return runDmcSignedOverdue(sb, { now }) }

beforeEach(() => {
  vi.clearAllMocks()
  h.load.mockResolvedValue({ rows: [row()], clients: [], saEmployeeIds: { d1: ['e1'] } })
  h.resolve.mockImplementation(async (_s: string, kind: string, ctx: { subjectGuardUserIds?: string[] }) =>
    kind === 'dmc.signed_overdue_sa' ? { mode: 'registry', recipientIds: ctx.subjectGuardUserIds ?? [] } : { mode: 'registry', recipientIds: ['adm1', 'adm2'] })
  h.canView.mockImplementation(async (_sb: unknown, ids: string[]) => ids.filter((i) => i !== 'adm2'))
})

describe('runDmcSignedOverdue', () => {
  it('sends the SA reminder once per store and period: the next day the same store-period sends nothing new (catches a daily repeat of the same reminder)', async () => {
    const sb = fakeDb()
    const first = await run(sb, NOW)
    expect(first).toMatchObject({ sent: 2, skipped: 0, errors: 0 }) // both logins of the SA
    const second = await run(sb, new Date('2026-12-31T00:30:00Z'))
    expect(second).toMatchObject({ sent: 0, skipped: 2, errors: 0 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_sa')).toHaveLength(2)
    expect(sb.notes.find((x) => x.kind === 'dmc.signed_overdue_sa')!.payload).toMatchObject({ detachment_id: 'd1', period_code: '2426', due_date: '2026-12-25', title: 'Signed DMC overdue · Store One' })
    expect(sb.notes.find((x) => x.kind === 'dmc.signed_overdue_sa')!.payload.body).toContain('was due Dec 25, 2026')
  })

  it('a new overdue period of the same store still reminds the SA (the key is per period, not per store)', async () => {
    const sb = fakeDb()
    await run(sb, NOW)
    h.load.mockResolvedValue({ rows: [row(), row({ periodCode: '2427', periodStart: '2026-12-22', periodEnd: '2027-01-06' })], clients: [], saEmployeeIds: { d1: ['e1'] } })
    const next = await run(sb, new Date('2027-01-12T00:30:00Z'))
    expect(next).toMatchObject({ sent: 2, skipped: 2 })
  })

  it('sends nothing for a period that is not overdue yet (catches a reminder before the due date)', async () => {
    h.load.mockResolvedValue({ rows: [row({ overdue: false })], clients: [], saEmployeeIds: { d1: ['e1'] } })
    const sb = fakeDb()
    expect(await run(sb, NOW)).toMatchObject({ sent: 0, adminNotified: 0 })
    expect(sb.notes).toHaveLength(0)
  })

  it('an overdue row of a still-open period sends no SA notice but still counts for the admins (the SA cannot attach a copy before the period closes)', async () => {
    h.load.mockResolvedValue({ rows: [row({ status: 'period_open' })], clients: [], saEmployeeIds: { d1: ['e1'] } })
    const sb = fakeDb()
    expect(await run(sb, NOW)).toMatchObject({ sent: 0, adminNotified: 1 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_sa')).toHaveLength(0)
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_admin_count')).toHaveLength(1)
  })

  it('a failed read of what was already sent fails the run and sends nothing (catches a duplicate flood after a read outage)', async () => {
    const sb = fakeDb({ readError: true })
    await expect(run(sb, NOW)).rejects.toThrow()
    expect(sb.notes).toHaveLength(0)
  })

  it('the admin count goes once per PHT day, only to recipients who can view the DMC section, and counts stores', async () => {
    h.load.mockResolvedValue({ rows: [row(), row({ periodCode: '2427' }), row({ detachmentId: 'd2', detachmentName: 'Store Two' })], clients: [], saEmployeeIds: {} })
    const sb = fakeDb()
    const first = await run(sb, NOW)
    expect(first.adminNotified).toBe(1)
    const adminRows = sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_admin_count')
    expect(adminRows.map((x) => x.recipient_id)).toEqual(['adm1']) // adm2 is filtered out by recipientsWhoCanViewDmc
    expect(adminRows[0].payload).toMatchObject({ count: 2, title: '2 stores are overdue for a signed DMC' })
    expect(h.canView).toHaveBeenCalledWith(sb, ['adm1', 'adm2'], { strict: true })
    // later the same PHT day (07:30 UTC = 15:30 PHT): no second notice
    const again = await run(sb, new Date('2026-12-30T07:30:00Z'))
    expect(again.adminNotified).toBe(0)
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_admin_count')).toHaveLength(1)
  })

  it('no admin count when nothing is overdue, and none when the kind is switched off (skip) or not routed (legacy)', async () => {
    const sb = fakeDb()
    h.load.mockResolvedValue({ rows: [], clients: [], saEmployeeIds: {} })
    expect((await run(sb, NOW)).adminNotified).toBe(0)
    h.load.mockResolvedValue({ rows: [row()], clients: [], saEmployeeIds: {} })
    for (const mode of ['skip', 'legacy']) {
      h.resolve.mockResolvedValue({ mode })
      expect((await run(sb, NOW)).adminNotified).toBe(0)
    }
    expect(sb.notes).toHaveLength(0)
  })

  it('a login that cannot attach a copy to the store (not in its DMC write scope) gets nothing, a failed ownership lookup counts as an error and sends that login nothing (catches a store name sent to a login that cannot open it)', async () => {
    const sb = fakeDb({ owns: { u1: ['d1'], u1b: ['d9'] } })
    expect(await run(sb, NOW)).toMatchObject({ sent: 1, errors: 0 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_sa').map((x) => x.recipient_id)).toEqual(['u1'])
    const broken = fakeDb()
    broken.lookup = async (a: { p_actor: string }) => (a.p_actor === 'u1b' ? { data: null, error: { message: 'x' } } : { data: ['d1'], error: null })
    expect(await run(broken, NOW)).toMatchObject({ sent: 1, errors: 1 })
    expect(broken.notes.filter((x) => x.kind === 'dmc.signed_overdue_sa').map((x) => x.recipient_id)).toEqual(['u1'])
  })

  it('a failed registry read, or an audience that is not routed, sends nothing and the run reports errors (catches a legacy fallback to unchecked logins and a healthy run that sent nothing)', async () => {
    const sb = fakeDb()
    h.resolve.mockRejectedValue(new Error('notification registry read failed'))
    const failed = await run(sb, NOW)
    expect(failed.sent).toBe(0)
    expect(failed.adminNotified).toBe(0)
    expect(failed.errors as number).toBeGreaterThan(0)
    expect(h.resolve.mock.calls.every((c) => c[4] === true)).toBe(true) // strict
    h.resolve.mockResolvedValue({ mode: 'legacy' })
    expect(await run(sb, NOW)).toMatchObject({ sent: 0, errors: 0 })
    expect(sb.notes).toHaveLength(0)
  })

  it('a failed admin access lookup is an error, not a healthy run with nothing sent', async () => {
    h.canView.mockRejectedValue(new Error('recipient access lookup failed'))
    const sb = fakeDb()
    expect(await run(sb, NOW)).toMatchObject({ adminNotified: 0, errors: 1 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_admin_count')).toHaveLength(0)
  })

  it('a unique-index violation (23505) from an overlapping run is tolerated: nothing counted as sent, no error', async () => {
    const sb = fakeDb({ insertCode: '23505' })
    expect(await run(sb, NOW)).toMatchObject({ sent: 0, adminNotified: 0, errors: 0 })
  })

  it('a same-day rerun after a partly failed admin count sends only to the admins still missing (catches an admin skipped for the day because another got the count first)', async () => {
    h.resolve.mockImplementation(async (_s: string, kind: string, ctx: { subjectGuardUserIds?: string[] }) =>
      kind === 'dmc.signed_overdue_sa' ? { mode: 'registry', recipientIds: ctx.subjectGuardUserIds ?? [] } : { mode: 'registry', recipientIds: ['admA', 'admB'] })
    h.canView.mockImplementation(async (_sb: unknown, ids: string[]) => ids)
    h.load.mockResolvedValue({ rows: [row()], clients: [], saEmployeeIds: {} })
    const failFor = { current: 'admB' as string | null }
    const sb = fakeDb({ failFor })
    expect(await run(sb, NOW)).toMatchObject({ adminNotified: 1, errors: 1 })
    failFor.current = null
    expect(await run(sb, new Date('2026-12-30T07:30:00Z'))).toMatchObject({ adminNotified: 1, errors: 0 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_admin_count').map((x) => x.recipient_id)).toEqual(['admA', 'admB'])
  })

  it('an insert answered with status 0 (request never reached the server, no error) is a failure, not a sent notice', async () => {
    const sb = fakeDb({ status0: true })
    const r = await run(sb, NOW)
    expect(r).toMatchObject({ sent: 0, adminNotified: 0 })
    expect(r.errors as number).toBeGreaterThan(0)
  })

  it('a count row stamped with yesterday\'s as_of but created after midnight does not suppress today\'s count (catches an admin missing a day after a run that straddled midnight)', async () => {
    const sb = fakeDb()
    sb.at = '2026-12-29T16:05:00Z' // 00:05 PHT Dec 30, inserted by a run that started on Dec 29
    sb.notes.push({ id: 'old', recipient_id: 'adm1', kind: 'dmc.signed_overdue_admin_count', payload: { as_of: '2026-12-29' }, created_at: sb.at })
    expect(await run(sb, NOW)).toMatchObject({ adminNotified: 1, errors: 0 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_admin_count' && x.payload.as_of === '2026-12-30').map((x) => x.recipient_id)).toEqual(['adm1'])
  })

  it('a store reassigned between the pre-filter lookup and the insert sends nothing and is not an error (catches a store name sent to its former SA; the check and the insert are one statement)', async () => {
    const sb = fakeDb()
    sb.scopeAtInsert = (login: string) => login !== 'u1' // the lookup still lists d1 for u1, the insert statement no longer finds it in scope
    expect(await run(sb, NOW)).toMatchObject({ sent: 1, errors: 0 })
    expect(sb.notes.filter((x) => x.kind === 'dmc.signed_overdue_sa').map((x) => x.recipient_id)).toEqual(['u1b'])
  })
})
