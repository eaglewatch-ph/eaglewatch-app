import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { beyond12Caps } from '../read'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const DET = '11111111-1111-4111-8111-111111111111'
const row = (o: Record<string, unknown> = {}) =>
  ({ stage: 'final', filed_via: 'supervisor', detachment_id: DET, deployment_ack_at: null, manhour_ack_at: null, ...o }) as never
const admin = (o: Partial<AdminAccess> = {}): AdminAccess =>
  ({ userId: 'a', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true, classifications: [], managerClassifications: [], restrictions: new Set(), ...o }) as AdminAccess
const sup = (ids: string[], isAdmin = false) => ({ isAdmin, detachmentIds: ids })

describe('beyond12Caps', () => {
  it('a supervisor who covers the detachment edits, cannot acknowledge or reopen', () => {
    expect(beyond12Caps(row(), sup([DET]), null)).toEqual({ canEdit: true, canAck: [], canReopen: false })
  })
  it('a supervisor of another detachment cannot edit', () => {
    expect(beyond12Caps(row(), sup(['other']), null).canEdit).toBe(false)
  })
  it('only the departments the admin holds can acknowledge, and only a Final report', () => {
    expect(beyond12Caps(row(), null, admin({ classifications: ['deployment' as never] })).canAck).toEqual(['deployment'])
    expect(beyond12Caps(row(), null, admin()).canAck).toEqual([])
    expect(beyond12Caps(row({ stage: 'initial' }), null, admin({ isSuperAdmin: true })).canAck).toEqual([])
    expect(beyond12Caps(row(), null, admin({ managerClassifications: ['manhour' as never] })).canAck).toEqual(['manhour'])
    expect(beyond12Caps(row({ deployment_ack_at: 't' }), null, admin({ isDepartmentManager: true })).canAck).toEqual(['manhour'])
  })
  it('both acknowledged: locked for editing, an admin can reopen', () => {
    const closed = row({ deployment_ack_at: 't', manhour_ack_at: 't' })
    expect(beyond12Caps(closed, sup([DET]), admin({ isSuperAdmin: true }))).toEqual({ canEdit: false, canAck: [], canReopen: true })
    expect(beyond12Caps(closed, sup([DET]), null).canReopen).toBe(false)
  })
  it('old guard rows are read-only for everyone', () => {
    expect(beyond12Caps(row({ filed_via: 'guard' }), sup([DET], true), admin({ isSuperAdmin: true }))).toEqual({ canEdit: false, canAck: [], canReopen: false })
  })
  it('an admin edits any detachment', () => {
    expect(beyond12Caps(row(), sup([], true), admin({ isSuperAdmin: true })).canEdit).toBe(true)
  })
  // beyond12__writer: an admin-tier caller also needs the 'reports-supervisor' section write gate (beyond12__can_edit_section); acknowledge does not.
  it('an admin without the section write gate sees neither Edit nor Reopen, as the database refuses both', () => {
    const noWrite = admin({ classifications: ['deployment' as never], restrictions: new Set(['deployment:reports-supervisor:write']) })
    expect(beyond12Caps(row(), sup([], true), noWrite).canEdit).toBe(false)
    expect(beyond12Caps(row({ deployment_ack_at: 't', manhour_ack_at: 't' }), sup([], true), noWrite).canReopen).toBe(false)
    expect(beyond12Caps(row(), sup([], true), admin()).canEdit).toBe(false) // unclassified admin
  })
  it('an admin with an allowing classification, or a department manager, keeps Edit and Reopen', () => {
    const allowed = admin({ classifications: ['deployment' as never] })
    expect(beyond12Caps(row(), sup([], true), allowed).canEdit).toBe(true)
    expect(beyond12Caps(row({ deployment_ack_at: 't', manhour_ack_at: 't' }), sup([], true), admin({ isDepartmentManager: true })).canReopen).toBe(true)
  })
  it('acknowledgement stays department gated, not section gated', () => {
    const noWrite = admin({ classifications: ['deployment' as never], restrictions: new Set(['deployment:reports-supervisor:write']) })
    expect(beyond12Caps(row(), null, noWrite).canAck).toEqual(['deployment'])
  })
})

describe('listBeyond12 filters', () => {
  async function run(filters: Record<string, unknown>, opts?: { submittedBy?: string }, rows: unknown[] = []) {
    const calls: [string, unknown[]][] = []
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'order', 'limit', 'eq', 'is', 'or']) chain[m] = (...a: unknown[]) => { calls.push([m, a]); return chain }
    chain.then = (res: (v: unknown) => unknown) => res({ data: rows, error: null })
    const { createClient } = await import('@/lib/supabase/server')
    ;(createClient as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ from: () => chain })
    const { listBeyond12 } = await import('../read')
    const out = await listBeyond12(filters as never, opts)
    return { calls, out }
  }

  it('an unknown awaiting value never becomes a column name', async () => {
    const { calls } = await run({ status: 'all', type: 'all', stage: 'all', awaiting: 'reviewer_id; drop' })
    expect(calls.some(([m]) => m === 'is')).toBe(false)
  })
  it('awaiting deployment / manhour filter that department on Final supervisor reports', async () => {
    const { calls } = await run({ status: 'all', type: 'all', stage: 'all', awaiting: 'manhour' })
    expect(calls).toContainEqual(['is', ['manhour_ack_at', null]])
    expect(calls).toContainEqual(['eq', ['filed_via', 'supervisor']])
  })
  it('awaiting any lists Final supervisor reports still waiting on EITHER department', async () => {
    const { calls } = await run({ status: 'all', type: 'all', stage: 'all', awaiting: 'any' })
    expect(calls).toContainEqual(['or', ['deployment_ack_at.is.null,manhour_ack_at.is.null']])
    expect(calls).toContainEqual(['eq', ['filed_via', 'supervisor']])
    expect(calls).toContainEqual(['eq', ['stage', 'final']])
    expect(calls.some(([m]) => m === 'is')).toBe(false)
  })
  it('an unknown type or stage or status is ignored, a known one filters', async () => {
    const bad = await run({ status: 'x', type: 'weird', stage: 'nope', awaiting: 'none' })
    expect(bad.calls.some(([m, a]) => m === 'eq' && ['report_type', 'stage'].includes(a[0] as string))).toBe(false)
    expect(bad.calls).toContainEqual(['eq', ['review_status', 'pending']]) // an unknown status reads as the default, Pending
    const good = await run({ status: 'pending', type: 'unmanned_post', stage: 'final', awaiting: 'none' })
    expect(good.calls).toContainEqual(['eq', ['report_type', 'unmanned_post']])
    expect(good.calls).toContainEqual(['eq', ['stage', 'final']])
    expect(good.calls).toContainEqual(['eq', ['review_status', 'pending']])
  })
  it('narrows to the caller\'s own rows when asked, and says when the row limit cut the list', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, guard: null, detachment: null }))
    const { calls, out } = await run({ status: 'all', type: 'all', stage: 'all', awaiting: 'none' }, { submittedBy: 'u1' }, rows)
    expect(calls).toContainEqual(['eq', ['submitted_by', 'u1']])
    expect(out.rows).toHaveLength(200)
    expect(out.truncated).toBe(true)
    expect((await run({ status: 'all', type: 'all', stage: 'all', awaiting: 'none' }, undefined, rows.slice(0, 3))).out.truncated).toBe(false)
  })
})

// The guard and the recalled guard are both employees, so a bare embed is ambiguous (PGRST201): each select must name its FK, and
// the detail read must throw (not notFound) when the database errors, so a failure never looks like a missing report.
describe('getBeyond12ForView and the embed hints', () => {
  const ID = '33333333-3333-4333-8333-333333333333'
  async function load(result: { data: unknown; error: unknown }) {
    const selects: string[] = []
    const chain: Record<string, unknown> = {}
    chain.select = (s: string) => { selects.push(s); return chain }
    chain.eq = () => chain
    chain.in = () => chain
    chain.maybeSingle = async () => result
    chain.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })
    const { createClient } = await import('@/lib/supabase/server')
    ;(createClient as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ from: () => chain })
    const { requireSupervisorOrAdmin } = await import('@/lib/auth')
    ;(requireSupervisorOrAdmin as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ isAdmin: false, detachmentIds: [DET] })
    const { getAdminAccess } = await import('@/lib/admin-rbac/access')
    ;(getAdminAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    const { getBeyond12ForView } = await import('../read')
    return { selects, run: () => getBeyond12ForView(ID) }
  }

  it('the detail select names both employee FKs', async () => {
    const { selects, run } = await load({ data: null, error: null })
    await run()
    expect(selects[0]).toContain('employees!beyond_12_hours_guard_id_fkey')
    expect(selects[0]).toContain('employees!beyond_12_hours_recalled_guard_id_fkey')
  })
  it('the list select names the guard FK and the detachment FK', async () => {
    const calls: string[] = []
    const chain: Record<string, unknown> = {}
    for (const m of ['order', 'limit', 'eq', 'is']) chain[m] = () => chain
    chain.select = (s: string) => { calls.push(s); return chain }
    chain.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })
    const { createClient } = await import('@/lib/supabase/server')
    ;(createClient as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ from: () => chain })
    const { listBeyond12 } = await import('../read')
    await listBeyond12({ status: 'all', type: 'all', stage: 'all', awaiting: 'none' })
    expect(calls[0]).toContain('employees!beyond_12_hours_guard_id_fkey')
    expect(calls[0]).toContain('detachments!detachment_id')
  })
  it('a database error throws a fixed message instead of looking like a missing report', async () => {
    const { run } = await load({ data: null, error: { message: 'boom: secret detail' } })
    await expect(run()).rejects.toThrow('Could not load this report.')
  })
  it('a list database error throws its fixed message', async () => {
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'order', 'limit', 'eq', 'is']) chain[m] = () => chain
    chain.then = (res: (v: unknown) => unknown) => res({ data: null, error: { message: 'boom' } })
    const { createClient } = await import('@/lib/supabase/server')
    ;(createClient as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ from: () => chain })
    const { listBeyond12 } = await import('../read')
    await expect(listBeyond12({ status: 'all', type: 'all', stage: 'all', awaiting: 'none' })).rejects.toThrow('Could not load Beyond 12 Hours reports.')
  })
  it('an unknown id or a missing row is null; a visible row carries names, caps and the raw updated_at', async () => {
    const bad = await load({ data: null, error: null })
    expect(await bad.run()).toBeNull()
    const { run } = await load({
      data: { id: ID, stage: 'final', filed_via: 'supervisor', detachment_id: DET, deployment_ack_at: null, manhour_ack_at: null, deployment_ack_by: null, manhour_ack_by: null,
        updated_at: '2026-11-15T01:00:00.123456+00:00', guard: { full_name: 'Synthetic Cruz' }, recalled: null, detachment: { name: 'Synthetic Site' } },
      error: null,
    })
    const view = await run()
    expect(view).toMatchObject({ guardName: 'Synthetic Cruz', recalledGuardName: null, detachmentName: 'Synthetic Site', updatedAt: '2026-11-15T01:00:00.123456+00:00', canEdit: true, canAck: [], canReopen: false })
  })
})
