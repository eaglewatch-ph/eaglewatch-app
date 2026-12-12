// app/dashboard/reports/securityassistant/uir/__tests__/set-uir-status-bulk.deleted.test.ts
//
// setUirStatusBulk re-reads the selected rows (soft-deleted ones filtered out), then writes them in chunks. A row
// soft-deleted between that read and the write must NOT take the decision, and must not be counted or audited as updated:
// the write is conditional on deleted_at IS NULL and the counts come from the rows the UPDATE actually returned.
// Fake supabase holds real mutable rows so the filter is a match condition (a write without it would hit the deleted row).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())

type Row = { id: string; store_id: string | null; detachment_id: string | null; review_status: string; deleted_at: string | null }
const db = vi.hoisted(() => ({
  rows: [] as Row[],
  updates: [] as { patch: Record<string, unknown>; ids: string[]; isNulls: string[] }[],
  /** Runs once, right before the first UPDATE: a soft-delete landing between the read and the write. */
  beforeUpdate: null as null | (() => void),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, assertSaUirAccess: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn(), requireSectionEdit }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => {
        let ids: string[] = []
        let filtersDeleted = false
        const c = {
          in: (_col: string, v: string[]) => { ids = v; return c },
          is: (col: string, v: unknown) => { if (col === 'deleted_at' && v === null) filtersDeleted = true; return c },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
            Promise.resolve({
              data: db.rows.filter((r) => ids.includes(r.id) && (!filtersDeleted || r.deleted_at === null)).map((r) => ({ ...r })),
              error: null,
            }).then(res, rej),
        }
        return c
      },
      update: (patch: Record<string, unknown>) => {
        const call = { patch, ids: [] as string[], isNulls: [] as string[] }
        db.updates.push(call)
        const run = () => {
          db.beforeUpdate?.()
          db.beforeUpdate = null
          const hit = db.rows.filter((r) => call.ids.includes(r.id) && (!call.isNulls.includes('deleted_at') || r.deleted_at === null))
          for (const r of hit) Object.assign(r, patch)
          return hit.map((r) => ({ id: r.id }))
        }
        const c = {
          in: (_col: string, v: string[]) => { call.ids = v; return c },
          eq: (_col: string, v: string) => { call.ids = [v]; return c },
          is: (col: string, v: unknown) => { if (v === null) call.isNulls.push(col); return c },
          select: async () => ({ data: run(), error: null }),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve({ error: null }).then(() => { run() }).then(() => res({ error: null }), rej),
        }
        return c
      },
    }),
  }),
}))

import { setUirStatusBulk } from '../actions'

const row = (id: string): Row => ({ id, store_id: 's1', detachment_id: 'd1', review_status: 'pending', deleted_at: null })

beforeEach(() => {
  vi.clearAllMocks()
  db.updates = []
  db.beforeUpdate = null
  db.rows = [row('u1'), row('u2')]
  requireSaOrAdmin.mockResolvedValue({ userId: 'a1', isAdmin: true })
  requireSectionEdit.mockResolvedValue({ ok: true })
})

// MUTATION (3d-2): drop .is('deleted_at', null) from the bulk UPDATE -> the deleted row takes the decision and is counted, red.
describe('setUirStatusBulk — soft-deleted rows', () => {
  it('a row soft-deleted after the read is not written, not counted and not audited', async () => {
    db.beforeUpdate = () => { db.rows[1].deleted_at = '2026-11-03T00:00:00Z' }
    const r = await setUirStatusBulk(['u1', 'u2'], 'approved')
    expect(r).toMatchObject({ updated: 1, skipped: 1, updatedIds: ['u1'] })
    expect(db.updates[0].isNulls).toContain('deleted_at')
    expect(db.rows[0].review_status).toBe('approved')
    expect(db.rows[1].review_status).toBe('pending') // the deleted row took no decision
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0].metadata).toMatchObject({ count: 1, ids: ['u1'] })
  })
  it('writes ONE id per statement, ascending (McDo lock order, R-h(2))', async () => {
    db.rows = [row('u3'), row('u1'), row('u2')]
    await setUirStatusBulk(['u3', 'u1', 'u2'], 'approved')
    expect(db.updates.map((u) => u.ids)).toEqual([['u1'], ['u2'], ['u3']])
  })
  it('happy path: both rows approved, both counted', async () => {
    expect(await setUirStatusBulk(['u1', 'u2'], 'approved')).toMatchObject({ updated: 2, skipped: 0, updatedIds: ['u1', 'u2'] })
  })
})
