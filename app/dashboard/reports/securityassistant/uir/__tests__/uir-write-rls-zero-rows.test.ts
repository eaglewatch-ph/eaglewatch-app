// #2170: a covered-site UIR filed by a guard whose home store is one of the viewer's own stores passes the app write gate
// (assertSaUirAccess admits on store_id) but the UPDATE policy admits it only through the detachment arm (or the store arm for a
// detachment-less row), so the UPDATE matches no row. That must surface as an error: never a silent success, never an audit row.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ updates: 0 }))

const sa: SaAccess = {
  userId: 'u-sa', roles: ['sa'], isAdmin: false, isSa: true, employeeId: 'e-sa', storeIds: ['store-own'], detachmentIds: ['det-own'],
  stores: [], headClientIds: [], ownStoreIds: ['store-own'], ownDetachmentIds: ['det-own'],
}
// Own home store, covered detachment: readable via the coverage window only.
const uirRow = { id: 'u1', store_id: 'store-own', detachment_id: 'det-covered', review_status: 'pending', narrative_rev: 2, deleted_at: null }

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn(), requireSectionEdit }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const c: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'in']) c[m] = () => c
    // The row is READABLE (coverage arm) ...
    c.maybeSingle = async () => ({ data: { ...uirRow }, error: null })
    // ... but every UPDATE returns no row (RLS: no update policy arm matches).
    c.update = () => {
      state.updates += 1
      const u: Record<string, unknown> = {}
      for (const m of ['eq', 'is']) u[m] = () => u
      u.select = async () => ({ data: [], error: null })
      return u
    }
    return { from: () => c }
  },
}))

import { setUirStatus, updateUir } from '../actions'
import type { SaAccess } from '@/lib/auth'

beforeEach(() => {
  vi.clearAllMocks()
  state.updates = 0
  requireSaOrAdmin.mockResolvedValue(sa)
  requireSectionEdit.mockResolvedValue({ ok: true })
  logAuditEvent.mockResolvedValue(undefined)
})

describe('an UPDATE the row policy refuses (zero rows) is an error', () => {
  // Own-scope viewer (det-covered is theirs here): the gate passes and the policy still refuses the write. A covered-site row is
  // refused by the gate itself since R1-F1 (uir-write-own-row-scope.test.ts).
  const ownCovered = () => requireSaOrAdmin.mockResolvedValue({ ...sa, detachmentIds: ['det-own', 'det-covered'], ownDetachmentIds: ['det-own', 'det-covered'] })

  it('setUirStatus: error, no audit row, no success', async () => {
    ownCovered()
    const r = await setUirStatus('u1', 'approved')
    expect(state.updates).toBeGreaterThan(0)
    expect(r.success).toBeUndefined()
    expect(r.error).toBeTruthy()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // A refusal for a row outside the viewer's own row scope is a permission answer, not "it changed while you were deciding".
  // MUTATION: return the conflict message for every miss -> this reads "changed while you were deciding", red.
  it('setUirStatus: a refused covered-site row says it is outside the viewer\'s sites, not that it changed', async () => {
    const r = await setUirStatus('u1', 'approved')
    expect(r).toEqual({ error: "You can't change this UIR: it's outside your sites." })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // MUTATION: scope message for every miss -> an own-scope row whose update keeps missing reads as a permission refusal, red.
  it('setUirStatus: a miss on a row inside the viewer\'s own scope keeps the "changed while you were deciding" message', async () => {
    requireSaOrAdmin.mockResolvedValue({ ...sa, detachmentIds: ['det-own', 'det-covered'], ownDetachmentIds: ['det-own', 'det-covered'] })
    const r = await setUirStatus('u1', 'approved')
    expect(r).toEqual({ error: 'This report changed while you were deciding. Reload it and try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('updateUir: error, never success', async () => {
    ownCovered()
    const fd = new FormData(); fd.set('reviewer_notes', 'n'); fd.set('__narrative_rev', '2')
    const r = await updateUir('u1', {}, fd)
    expect(state.updates).toBeGreaterThan(0)
    expect(r).toEqual({ error: expect.any(String) })
    expect(r.success).toBeUndefined()
  })
})
