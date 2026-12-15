// Owner decisions on the closed-store sound-off writers: #1950 (the guard self-file terminated check fails closed) and
// #1951 (an admin's type change or delete is also judged on the guard's neighbouring Ends it re-anchors). SA wording is covered in
// closed-store-corrections.test.ts. Faked clients as in that file.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake
let adminFake: Fake
const requireSAScope = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ error: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd', soft_delete: 's' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState: async () => 'open',
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds: async () => ['d1'],
}))

import { deleteGuardSoundoff, deleteGuardSoundoffSilent, submitGuardSoundoff } from '../actions'

beforeEach(() => {
  requireSAScope.mockReset()
})

describe('#1950 submitGuardSoundoff: the terminated check fails closed', () => {
  it('a failed detachments read refuses with the retry text and writes nothing', async () => {
    session = fakeSupabase({
      user: { id: 'u1' },
      tables: {
        employees: { select: { data: [{ id: 'g1', detachment_id: 'd1' }] } },
        detachments: { select: { data: null, error: { message: 'boom', code: 'XX000' } } },
      },
    })
    const fd = new FormData()
    fd.set('type', 'start'); fd.set('detachment_id', 'd1')
    const r = await submitGuardSoundoff({}, fd).catch((e) => ({ thrown: String(e) }))
    expect(r).toEqual({ error: "Couldn't check the store right now. Please try again.", retryAfter: 30 })
    expect(session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')).toHaveLength(0)
  })
})

describe('#1951 deleteGuardSoundoffSilent: the neighbouring Ends the delete re-anchors are judged', () => {
  const S = { id: 'S', guard_id: 'g1', type: 'start', detachment_id: 'D', submitted_at: '2026-10-05T04:00:00Z', submitted_by: 'u1', filed_on_behalf: false }
  const N = { id: 'N', type: 'end', detachment_id: 'D', submitted_at: '2026-10-06T04:00:00Z' }
  const setup = (neighbours: unknown[]) => {
    requireSAScope.mockResolvedValue({ error: null, supabase: undefined, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: S }, update: { data: [{ id: 'S' }], error: null } },
      detachments: { select: { data: { status: 'terminated', end_date: '2026-10-05' } } },
      detachment_closures: { select: { data: [], error: null } },
    } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
    // the service role reads the target row by id, and the guard's neighbouring Starts / Ends otherwise
    adminFake = fakeSupabase({ tables: { guard_soundoffs: {
      select: (filters) => (filters.some((f) => f[0] === 'eq' && f[1] === 'id') ? { data: S, error: null } : { data: neighbours, error: null }),
      update: { data: [{ id: 'S' }], error: null },
    }, dtr_entries: { select: { data: [], error: null } } } })
  }

  it('deleting the Start would orphan an End on E+1 at the closed store -> refused, nothing trashed', async () => {
    setup([S, N])
    const r = await deleteGuardSoundoffSilent('S', '/p')
    expect(r.error).toMatch(/move another sound-off/)
    expect(adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')).toHaveLength(0)
  })

  it('each re-anchored neighbour is judged against ITS OWN store: the Start is at an ACTIVE store, the End it anchors was filed at a CLOSED one -> refused', async () => {
    setup([S, { ...N, detachment_id: 'CLOSED' }])
    // store 'D' (the record's own) is active; only 'CLOSED' is a closed store (last day 2026-10-05)
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: S }, update: { data: [{ id: 'S' }], error: null } },
      detachments: { select: (filters) => ({
        data: filters.some((f) => f[0] === 'eq' && f[2] === 'CLOSED') ? { status: 'terminated', end_date: '2026-10-05' } : { status: 'operational', end_date: null },
      }) },
      detachment_closures: { select: { data: [], error: null } },
    } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
    const r = await deleteGuardSoundoffSilent('S', '/p')
    expect(r.error).toMatch(/move another sound-off/)
    expect(adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')).toHaveLength(0)
  })

  it('a neighbour at an ACTIVE store is not refused even when the record sits at a closed one', async () => {
    setup([S, { ...N, detachment_id: 'OPEN' }])
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: S }, update: { data: [{ id: 'S' }], error: null } },
      detachments: { select: (filters) => ({
        data: filters.some((f) => f[0] === 'eq' && f[2] === 'D') ? { status: 'terminated', end_date: '2026-10-05' } : { status: 'operational', end_date: null },
      }) },
      detachment_closures: { select: { data: [], error: null } },
    } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
    const r = await deleteGuardSoundoffSilent('S', '/p')
    expect(r.error).toBeUndefined()
  })

  it('a failed read of the neighbour\'s store fails closed (retry text), nothing trashed', async () => {
    setup([S, { ...N, detachment_id: 'CLOSED' }])
    session = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: S }, update: { data: [{ id: 'S' }], error: null } },
      detachments: { select: (filters) => (filters.some((f) => f[0] === 'eq' && f[2] === 'CLOSED') ? { data: null, error: { message: 'boom', code: 'XX000' } } : { data: { status: 'operational', end_date: null } }) },
    } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
    const r = await deleteGuardSoundoffSilent('S', '/p')
    expect(r.error).toMatch(/in service on that date/)
    expect(adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')).toHaveLength(0)
  })
})

// R1-F1: the guard-facing delete REDIRECTS with a FlashToast key (a thrown server-action error is redacted in production).
describe('#1951 deleteGuardSoundoff: the neighbour refusal is a flash redirect, not a thrown error', () => {
  const S = { id: 'S', guard_id: 'g1', type: 'start', detachment_id: 'D', submitted_at: '2026-10-05T04:00:00Z', submitted_by: 'u1', filed_on_behalf: false }
  const N = { id: 'N', type: 'end', detachment_id: 'D', submitted_at: '2026-10-06T04:00:00Z' }
  const setup = (detachments: unknown) => {
    session = fakeSupabase({
      user: { id: 'admin-1' },
      tables: {
        profiles: { select: { data: { roles: ['admin'], status: 'active' } } },
        detachments: { select: detachments as never },
        detachment_closures: { select: { data: [], error: null } },
      },
    })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: {
      select: (filters) => (filters.some((f) => f[0] === 'eq' && f[1] === 'id') ? { data: S, error: null } : { data: [S, N], error: null }),
      update: { data: [{ id: 'S' }], error: null },
    } } })
  }
  const trashed = () => adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')

  it('a delete that would strand an End on a closed day redirects with soundoff_neighbour_not_served (back to redirectTo), nothing trashed', async () => {
    setup({ data: { status: 'terminated', end_date: '2026-10-05' } })
    await expect(deleteGuardSoundoff('S', '/dashboard/reports/guard/soundoff/new')).rejects.toMatchObject({
      digest: 'NEXT_REDIRECT;/dashboard/reports/guard/soundoff/new?flash=soundoff_neighbour_not_served',
    })
    expect(trashed()).toHaveLength(0)
  })

  it('an unreadable store redirects with soundoff_served_check_unavailable (list by default), nothing trashed', async () => {
    setup({ data: null, error: { message: 'boom', code: 'XX000' } })
    await expect(deleteGuardSoundoff('S')).rejects.toMatchObject({
      digest: 'NEXT_REDIRECT;/dashboard/reports/guard/soundoff?flash=soundoff_served_check_unavailable',
    })
    expect(trashed()).toHaveLength(0)
  })
})
