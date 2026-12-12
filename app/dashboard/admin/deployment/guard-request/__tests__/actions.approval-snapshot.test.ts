import { beforeEach, describe, expect, it, vi } from 'vitest'

// approveRequest requires the raw snapshot the admin saw (runtime-checked: the type does not hold across the server-action boundary) and
// forwards it to transitionStatus, which sends it as p_expected. A transfer's destination rides the same transitionStatus call (no
// separate UPDATE). bulkTransitionRequests maps the snapshot per id and fails an id that has none.

const m = vi.hoisted(() => ({
  transition: vi.fn(async (_args: { requestId: string; expected?: unknown }): Promise<{ ok: boolean; requestId?: string; error?: string }> => ({ ok: true, requestId: 'r' })),
  writes: [] as string[],
  req: { current: null as Record<string, unknown> | null },
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })) }))
vi.mock('@/lib/guard-requests/status-transitions', () => ({ transitionStatus: m.transition }))
vi.mock('@/lib/guard-requests/notifications', () => ({ fanOutNotifications: vi.fn(async () => undefined) }))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        update: () => { m.writes.push(`${table}.update`); return q },
        single: async () => ({ data: m.req.current, error: null }),
        maybeSingle: async () => ({ data: { status: 'on_duty' }, error: null }),
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(res),
      }
      return q
    },
  }),
}))

import { approveRequest, bulkTransitionRequests } from '../actions'

const SNAP = { start_date: '2030-01-01', end_date: '2030-01-05', reason: 'family' }
const row = (over: Record<string, unknown> = {}) => ({
  id: 'req-1', status: 'pending', request_type: 'vacation_leave', subject_guard_id: 'g1', filing_supervisor_id: 'sup-1',
  detachment_id: 'd1', start_date: '2030-01-01', end_date: '2030-01-05', admin_note: null, ...over,
})

beforeEach(() => {
  m.transition.mockClear()
  m.transition.mockResolvedValue({ ok: true, requestId: 'r' })
  m.writes = []
  m.req.current = row()
})

describe('approveRequest snapshot', () => {
  it.each([
    ['missing', undefined],
    ['null', null],
    ['an extra key', { ...SNAP, status: 'pending' }],
    ['a missing key', { start_date: '2030-01-01', end_date: null }],
    ['a malformed date', { ...SNAP, start_date: '01/01/2030' }],
    ['a non-string reason', { ...SNAP, reason: 7 }],
  ])('refuses a %s snapshot before any write', async (_n, expected) => {
    const r = await approveRequest({ request_id: 'req-1', expected: expected as never })
    expect(r.ok).toBe(false)
    expect(m.transition).not.toHaveBeenCalled()
    expect(m.writes).toEqual([])
  })

  it('forwards a valid snapshot to transitionStatus untouched (raw: empty reason and null end_date stay)', async () => {
    const raw = { start_date: '2030-01-01', end_date: null, reason: '' }
    const r = await approveRequest({ request_id: 'req-1', expected: raw })
    expect(r).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(m.transition).toHaveBeenCalledTimes(1)
    expect(m.transition).toHaveBeenCalledWith(expect.objectContaining({ fromStatus: 'pending', toStatus: 'approved', expected: raw }))
  })

  it('a refusal from the RPC (request_changed) is returned as the error', async () => {
    m.transition.mockResolvedValue({ ok: false, error: 'This request was changed after you opened it.' })
    expect(await approveRequest({ request_id: 'req-1', expected: SNAP })).toEqual({ ok: false, error: 'This request was changed after you opened it.' })
  })

  it('a transfer: the destination rides the same transitionStatus call and there is NO separate UPDATE', async () => {
    m.req.current = row({ request_type: 'transfer', end_date: null })
    const r = await approveRequest({ request_id: 'req-1', admin_assigned_detachment_id: 'd-dest', expected: { ...SNAP, end_date: null } })
    expect(r.ok).toBe(true)
    expect(m.writes).toEqual([])
    expect(m.transition).toHaveBeenCalledWith(expect.objectContaining({ adminAssignedDetachmentId: 'd-dest' }))
  })

  it('a non-transfer sends no destination', async () => {
    await approveRequest({ request_id: 'req-1', expected: SNAP })
    expect(m.transition.mock.calls[0][0]).not.toHaveProperty('adminAssignedDetachmentId')
  })

  it('a transfer without a destination is still refused', async () => {
    m.req.current = row({ request_type: 'transfer', end_date: null })
    const r = await approveRequest({ request_id: 'req-1', expected: { ...SNAP, end_date: null } })
    expect(r.ok).toBe(false)
    expect(m.transition).not.toHaveBeenCalled()
  })
})

describe('bulkTransitionRequests approve', () => {
  it('maps the snapshot per id: each row gets its own', async () => {
    const a = { start_date: '2030-01-01', end_date: null, reason: '' }
    const b = { start_date: '2030-02-02', end_date: '2030-02-03', reason: 'x' }
    const out = await bulkTransitionRequests({ ids: ['r1', 'r2'], toStatus: 'approved', expected: { r1: a, r2: b } })
    expect(out).toEqual({ ok: true, results: [{ id: 'r1', ok: true }, { id: 'r2', ok: true }] })
    expect(m.transition.mock.calls.map((c) => c[0].expected)).toEqual([a, b])
    expect(m.transition.mock.calls.map((c) => c[0].requestId)).toEqual(['r1', 'r2'])
  })

  it('an id without a snapshot fails ITS row ("Refresh and select again") and nothing is written for it', async () => {
    const out = await bulkTransitionRequests({ ids: ['r1', 'r2'], toStatus: 'approved', expected: { r1: SNAP } })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.results[0]).toEqual({ id: 'r1', ok: true })
    expect(out.results[1].ok).toBe(false)
    expect(out.results[1].error).toMatch(/^Refresh and select again/)
    expect(m.transition).toHaveBeenCalledTimes(1)
  })

  it('no expected map at all fails every row', async () => {
    const out = await bulkTransitionRequests({ ids: ['r1'], toStatus: 'approved' })
    expect(out.ok && out.results[0].ok).toBe(false)
    expect(m.transition).not.toHaveBeenCalled()
  })

  it('a prototype-key id never picks up an inherited value', async () => {
    const out = await bulkTransitionRequests({ ids: ['constructor'], toStatus: 'approved', expected: {} })
    expect(out.ok && out.results[0].ok).toBe(false)
    expect(m.transition).not.toHaveBeenCalled()
  })
})
