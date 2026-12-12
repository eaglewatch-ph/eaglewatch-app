import { beforeEach, describe, expect, it, vi } from 'vitest'

// deleteDetachment's pre-flight: detachment_dependents counts EVERY single-hop FK child, ON DELETE CASCADE ledgers
// included. The two "not a pair / not a duplicate" ledgers cascade away with the row, so they must not block a delete.
const mocks = vi.hoisted(() => ({
  deps: [] as { referencing_table: string; row_count: number }[],
  deleted: [{ id: 'd1' }] as { id: string }[],
  audit: vi.fn(async () => undefined),
  deleteCalls: 0,
}))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { delete: 'detachment.delete' } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: mocks.deps, error: null }) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.maybeSingle = async () => ({ data: { name: 'Gateway', status: 'operational' }, error: null })
      q.delete = () => { mocks.deleteCalls++; return q }
      q.then = (res: (v: unknown) => unknown) => res({ data: mocks.deleted, error: null })
      return q
    },
  }),
}))

import { deleteDetachment } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.deps = []
  mocks.deleted = [{ id: 'd1' }]
  mocks.deleteCalls = 0
})

describe('deleteDetachment — cascade ledgers do not block', () => {
  it('a detachment whose only dependents are the two dismissal ledgers is deleted and audited', async () => {
    mocks.deps = [
      { referencing_table: 'detachment_grouping_dismissals', row_count: 2 },
      { referencing_table: 'detachment_duplicate_dismissals', row_count: 1 },
    ]
    expect(await deleteDetachment('d1')).toEqual({ ok: true })
    expect(mocks.deleteCalls).toBe(1)
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })
  it('a real dependent still blocks, and the ledgers are not listed among the blockers', async () => {
    mocks.deps = [
      { referencing_table: 'detachment_grouping_dismissals', row_count: 1 },
      { referencing_table: 'employees', row_count: 3 },
    ]
    const r = await deleteDetachment('d1')
    expect(r).toMatchObject({ ok: false, blockers: [{ table: 'employees', count: 3 }] })
    expect(mocks.deleteCalls).toBe(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('no dependents at all still deletes', async () => {
    expect(await deleteDetachment('d1')).toEqual({ ok: true })
  })
})
