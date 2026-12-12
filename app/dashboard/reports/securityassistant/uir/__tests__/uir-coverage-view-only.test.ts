// A covering SA READS a covered-site UIR (the coverage arm of "guard_uirs: read scoped", 20261201100200) but never decides or edits it
// (owner decision 2026-11-14). Every write action gates on assertSaUirAccess, which has no coverage arm: this drives the REAL
// assertSaUirAccess through the action entry points with a viewer who holds a live coverage window on the UIR's detachment.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const updates = vi.hoisted(() => ({ count: 0 }))

// The viewer's own scope is det-own only; the UIR sits at det-covered, which the viewer covers today.
const coverer: SaAccess = {
  userId: 'cov-user', roles: ['sa'], isAdmin: false, isSa: true, employeeId: 'e-cov', storeIds: ['store-own'], detachmentIds: ['det-own'],
  stores: [], headClientIds: [], ownStoreIds: ['store-own'], ownDetachmentIds: ['det-own'],
}
const uirRow = { id: 'u1', store_id: null, detachment_id: 'det-covered', review_status: 'pending', narrative_rev: 0, deleted_at: null }

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn(), requireSectionEdit }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const c: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'in']) c[m] = () => c
    c.maybeSingle = async () => ({ data: { ...uirRow }, error: null })
    // chunked reads (setUirStatusBulk) await the builder itself
    c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [{ ...uirRow }], error: null }).then(res)
    c.update = () => { updates.count += 1; return c }
    // Not `c` itself: an async fn returning a thenable would unwrap it.
    return { from: () => c }
  },
}))

import { setUirStatus, setUirStatusBulk, updateUir } from '../actions'
import { assertSaUirAccess, type SaAccess } from '@/lib/auth'

beforeEach(() => {
  vi.clearAllMocks()
  updates.count = 0
  requireSaOrAdmin.mockResolvedValue(coverer)
  requireSectionEdit.mockResolvedValue({ ok: true })
  logAuditEvent.mockResolvedValue(undefined)
})

describe('a covering SA never decides or edits a covered-site UIR', () => {
  it('assertSaUirAccess (the write gate) has no coverage arm', () => {
    expect(assertSaUirAccess(coverer, null, 'det-covered')).toBe(false)
    expect(assertSaUirAccess(coverer, null, 'det-own')).toBe(true)
  })

  it('approve / revise / reject / return (setUirStatus) is refused: no write, no audit', async () => {
    for (const status of ['approved', 'for_revision', 'rejected', 'pending'] as const) {
      const fd = new FormData(); fd.set('rejection_reason', 'x')
      expect(await setUirStatus('u1', status, fd)).toEqual({ error: 'Access denied for this UIR.' })
    }
    expect(updates.count).toBe(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('bulk decisions skip the row: nothing updated', async () => {
    const r = await setUirStatusBulk(['u1'], 'approved')
    expect(r.updated).toBe(0)
    expect(r.updatedIds).toEqual([])
    expect(updates.count).toBe(0)
  })

  it('edit (updateUir) is refused', async () => {
    const r = await updateUir('u1', {} as never, new FormData())
    expect(r).toEqual({ error: 'Access denied for this UIR.' })
    expect(updates.count).toBe(0)
  })
})
