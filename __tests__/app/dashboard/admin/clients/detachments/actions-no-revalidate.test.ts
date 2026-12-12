import { beforeEach, describe, expect, it, vi } from 'vitest'

// Detachment list actions must NOT revalidatePath: every caller router.refresh()es
// on success, and a revalidatePath in an action makes its response carry a second
// full render of the route. Each test drives the SUCCESS path and asserts the ok
// result, so a never-reached success can't pass vacuously.

const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))

const BATCH = '1b4e28ba-2fa1-11d2-883f-0016d3cca427'

// Chainable, thenable builder resolving to a row for every id.
function makeClient() {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'update', 'delete', 'eq', 'in', 'is', 'order', 'limit']) q[m] = () => q
  q.maybeSingle = async () => ({ data: { name: 'Site A', status: 'operational', min_years_experience: 1 }, error: null })
  q.then = (resolve: (v: unknown) => unknown) =>
    resolve({ data: [{ id: 'a', min_years_experience: 1 }], error: null })
  return {
    from: () => q,
    rpc: async (fn: string) => ({
      data: fn === 'undo_detachment_status_batch'
        ? [{ restored: 1, skipped: 0, details: [] }]
        : [{ batch_id: BATCH, changed: 1, unchanged: 0, stale: 0 }],
      error: null,
    }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: [], error: null }) }),
}))

import { deleteDetachment, updateDetachmentStatus } from '@/app/dashboard/admin/clients/detachments/actions'
import {
  bulkUpdateDetachmentStatus,
  undoDetachmentStatusChange,
  bulkSetDetachmentMinYears,
  undoBulkSetDetachmentMinYears,
} from '@/app/dashboard/admin/clients/detachments/bulk-actions'

const SEL = { mode: 'ids' as const, ids: ['a'] }

beforeEach(() => mocks.revalidatePath.mockClear())

describe('detachment actions — no revalidatePath (callers router.refresh)', () => {
  const cases: Array<[string, () => Promise<unknown>, (r: unknown) => void]> = [
    ['deleteDetachment', () => deleteDetachment('a'), (r) => expect(r).toEqual({ ok: true })],
    ['updateDetachmentStatus', () => updateDetachmentStatus('a', 'terminated', { endDate: '2000-01-01' }), (r) => expect(r).toMatchObject({ ok: true, undoToken: expect.any(String) })],
    ['bulkUpdateDetachmentStatus', () => bulkUpdateDetachmentStatus('terminated', SEL, { endDate: '2000-01-01' }), (r) => expect(r).toMatchObject({ ok: true, applied: 1 })],
    ['undoDetachmentStatusChange', () => undoDetachmentStatusChange(JSON.stringify({ __kind: 'status', batchId: BATCH })), (r) => expect(r).toMatchObject({ ok: true, restored: 1, skipped: 0 })],
    ['bulkSetDetachmentMinYears', () => bulkSetDetachmentMinYears(3, SEL), (r) => expect(r).toMatchObject({ ok: true, applied: 1 })],
    ['undoBulkSetDetachmentMinYears', () => undoBulkSetDetachmentMinYears(JSON.stringify({ __kind: 'min_years', before: { a: 1 } })), (r) => expect(r).toEqual({ ok: true })],
  ]
  it.each(cases)('%s', async (_name, run, check) => {
    check(await run())
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
