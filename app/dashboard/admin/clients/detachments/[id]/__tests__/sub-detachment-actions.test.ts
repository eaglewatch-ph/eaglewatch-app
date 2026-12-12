import { beforeEach, describe, expect, it, vi } from 'vitest'
import { POOL_COPY } from '@/lib/detachments/pool-copy'

type Call = { table?: string; op: string; args: unknown[] }
const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  gate: vi.fn(),
  rate: vi.fn(),
  audit: vi.fn(async () => undefined),
  calls: [] as Call[],
  // what the sub row currently holds (unlink reads it to log the main it leaves)
  current: { data: { parent_detachment_id: null as string | null }, error: null as { message: string } | null },
  updateResult: { data: [{ id: 'x' }] as unknown[], error: null as { code?: string; message: string } | null },
  // per-call update answers for the batch action, consumed in order before falling back to updateResult
  updateQueue: [] as Array<{ data: unknown[] | null; error: { code?: string; message: string } | null }>,
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: mocks.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.gate }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: mocks.rate, rateLimitError: vi.fn(() => new Error('Too many requests')) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { pool_link: 'detachment.pool_link', pool_unlink: 'detachment.pool_unlink' } },
}))
vi.mock('next/cache', () => ({ revalidatePath: () => { throw new Error('revalidatePath must not be used here') } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      let isUpdate = false
      const q: Record<string, unknown> = {}
      const rec = (op: string) => (...args: unknown[]) => { mocks.calls.push({ table, op, args }); if (op === 'update') isUpdate = true; return q }
      for (const m of ['select', 'eq', 'is', 'update']) q[m] = rec(m)
      q.maybeSingle = async () => { mocks.calls.push({ table, op: 'maybeSingle', args: [] }); return mocks.current }
      q.then = (resolve: (v: unknown) => unknown) => resolve(isUpdate ? (mocks.updateQueue.shift() ?? mocks.updateResult) : { data: [], error: null })
      return q
    },
  }),
}))

import { linkSubDetachment, linkSubDetachments, searchSubSites, unlinkSubDetachment } from '../sub-detachment-actions'
import { MAX_LINK_BATCH } from '../sub-detachment-limits'

const MAIN = '00000000-0000-4000-8000-0000000000aa'
const SUB = '00000000-0000-4000-8000-0000000000bb'
const SUB2 = '00000000-0000-4000-8000-0000000000dd'
const writes = () => mocks.calls.filter((c) => c.op === 'update')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.calls = []
  mocks.updateQueue = []
  mocks.current = { data: { parent_detachment_id: MAIN }, error: null }
  mocks.updateResult = { data: [{ id: SUB }], error: null }
  mocks.requireAdmin.mockResolvedValue(undefined)
  mocks.gate.mockResolvedValue({ ok: true, access: { isAdmin: true, userId: 'admin-1' } })
  mocks.rate.mockResolvedValue({ allowed: true })
})

describe('linkSubDetachment', () => {
  it('refuses before any DB call when the clients-edit gate says no', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.calls).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('does not reach the gate or the DB when requireAdmin rejects (non-admin)', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('NEXT_REDIRECT'))
    await expect(linkSubDetachment(MAIN, SUB)).rejects.toThrow('NEXT_REDIRECT')
    expect(mocks.gate).not.toHaveBeenCalled()
    expect(mocks.calls).toHaveLength(0)
  })

  it('refuses when rate-limited, with no DB read or write', async () => {
    mocks.rate.mockResolvedValueOnce({ allowed: false })
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: false, error: 'Too many requests' })
    expect(mocks.rate).toHaveBeenCalledWith('default_server_action', 'user:admin-1', { userId: 'admin-1', resourceType: 'detachment' })
    expect(mocks.calls).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it.each([['not-a-uuid', SUB], [MAIN, 'nope'], ['', ''], [MAIN, `${SUB}; drop`]])('rejects a malformed id (%s, %s) with no DB call', async (m, s) => {
    expect(await linkSubDetachment(m, s)).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(mocks.calls).toHaveLength(0)
  })

  it('refuses the main as its own sub with no DB call', async () => {
    expect(await linkSubDetachment(MAIN, MAIN)).toEqual({ ok: false, error: POOL_COPY.selfParent })
    expect(mocks.calls).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('writes parent_detachment_id on the SUB row only and logs pool_link', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: true })
    expect(writes()).toEqual([{ table: 'detachments', op: 'update', args: [{ parent_detachment_id: MAIN }] }])
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'detachment.pool_link', resourceType: 'detachment', resourceId: SUB, metadata: { mainId: MAIN, subId: SUB },
    })
  })

  it('the link write is conditional on the parent it read (NULL -> .is, same main -> .eq), so a concurrent re-link is never overwritten', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: true })
    const guard = (cs: Call[]) => cs.filter((c) => c.op === 'eq' || c.op === 'is').slice(-2)
    expect(guard(mocks.calls)).toEqual([
      { table: 'detachments', op: 'eq', args: ['id', SUB] },
      { table: 'detachments', op: 'is', args: ['parent_detachment_id', null] },
    ])
    mocks.calls = []
    mocks.current = { data: { parent_detachment_id: MAIN }, error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: true })
    expect(guard(mocks.calls)).toEqual([
      { table: 'detachments', op: 'eq', args: ['id', SUB] },
      { table: 'detachments', op: 'eq', args: ['parent_detachment_id', MAIN] },
    ])
  })

  it('zero rows matched because another admin linked it elsewhere meanwhile -> ALREADY_SUB, no audit', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    mocks.updateResult = { data: [], error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({
      ok: false, error: 'This detachment is already a sub-detachment of another main detachment — unlink it first.',
    })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('refuses a sub that already has a DIFFERENT main (no write, no audit); re-linking to the same main is allowed', async () => {
    mocks.current = { data: { parent_detachment_id: '00000000-0000-4000-8000-0000000000cc' }, error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({
      ok: false, error: 'This detachment is already a sub-detachment of another main detachment — unlink it first.',
    })
    expect(writes()).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
    mocks.current = { data: { parent_detachment_id: MAIN }, error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: true })
  })

  it('a failed read of the current link returns generic copy and writes nothing', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: { message: 'boom (secret)' } }
    const res = await linkSubDetachment(MAIN, SUB)
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain('secret')
    expect(writes()).toHaveLength(0)
  })

  it('returns allowlisted trigger copy and logs nothing when the trigger refuses', async () => {
    mocks.updateResult = { data: [], error: { code: 'P0001', message: POOL_COPY.clientArea } }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: false, error: POOL_COPY.clientArea })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('never leaks raw database text', async () => {
    mocks.updateResult = { data: [], error: { code: '42501', message: 'permission denied for table detachments (secret detail)' } }
    const res = await linkSubDetachment(MAIN, SUB)
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain('secret detail')
  })

  it('a sub that no longer exists (read returns no row) is Invalid detachment, with no write', async () => {
    mocks.current = { data: null as never, error: null }
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(writes()).toHaveLength(0)
  })

  it('a failing audit write does not fail the link', async () => {
    mocks.audit.mockRejectedValueOnce(new Error('audit down'))
    expect(await linkSubDetachment(MAIN, SUB)).toEqual({ ok: true })
  })
})

describe('linkSubDetachments', () => {
  it('runs the gates ONCE for the whole batch (one rate-limit token)', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    const res = await linkSubDetachments(MAIN, [SUB, SUB2])
    expect(res).toEqual({ ok: true, results: [{ id: SUB, ok: true }, { id: SUB2, ok: true }] })
    expect(mocks.requireAdmin).toHaveBeenCalledTimes(1)
    expect(mocks.gate).toHaveBeenCalledTimes(1)
    expect(mocks.rate).toHaveBeenCalledTimes(1)
    expect(mocks.audit).toHaveBeenCalledTimes(2)
  })

  it('reports each item on its own: one trigger refusal does not undo or block the others', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    mocks.updateQueue = [
      { data: null, error: { code: 'P0001', message: POOL_COPY.clientArea } },
      { data: [{ id: SUB2 }], error: null },
    ]
    const res = await linkSubDetachments(MAIN, [SUB, SUB2])
    expect(res).toEqual({ ok: true, results: [{ id: SUB, ok: false, error: POOL_COPY.clientArea }, { id: SUB2, ok: true }] })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: SUB2 }))
  })

  it('a sub linked elsewhere meanwhile fails alone; the rest are still added', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    mocks.updateQueue = [{ data: [], error: null }, { data: [{ id: SUB2 }], error: null }]
    expect(await linkSubDetachments(MAIN, [SUB, SUB2])).toEqual({
      ok: true,
      results: [
        { id: SUB, ok: false, error: 'This detachment is already a sub-detachment of another main detachment — unlink it first.' },
        { id: SUB2, ok: true },
      ],
    })
  })

  it('drops duplicate ids and refuses the main as its own sub per item', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    const res = await linkSubDetachments(MAIN, [SUB, SUB, MAIN])
    expect(res).toEqual({ ok: true, results: [{ id: SUB, ok: true }, { id: MAIN, ok: false, error: POOL_COPY.selfParent }] })
  })

  it.each([[[]], [Array.from({ length: MAX_LINK_BATCH + 1 }, () => SUB)], [[SUB, 'nope']], [SUB]])(
    'refuses an empty, oversized, malformed or non-array batch with no DB call', async (ids) => {
      expect(await linkSubDetachments(MAIN, ids as string[])).toEqual({ ok: false, error: 'Invalid detachment.' })
      expect(mocks.calls).toHaveLength(0)
    },
  )

  it('refuses before any DB call when the clients-edit gate says no', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await linkSubDetachments(MAIN, [SUB])).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.calls).toHaveLength(0)
  })
})

describe('unlinkSubDetachment', () => {
  it('refuses when rate-limited, with no DB read or write', async () => {
    mocks.rate.mockResolvedValueOnce({ allowed: false })
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: false, error: 'Too many requests' })
    expect(mocks.rate).toHaveBeenCalledWith('default_server_action', 'user:admin-1', { userId: 'admin-1', resourceType: 'detachment' })
    expect(mocks.calls).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('refuses before any DB call when the gate says no', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.calls).toHaveLength(0)
  })

  it('rejects a malformed id with no DB call', async () => {
    expect(await unlinkSubDetachment('nope')).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(mocks.calls).toHaveLength(0)
  })

  it('sets parent_detachment_id to NULL on the sub and logs pool_unlink with the main it left', async () => {
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: true })
    expect(writes()).toEqual([{ table: 'detachments', op: 'update', args: [{ parent_detachment_id: null }] }])
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'detachment.pool_unlink', resourceType: 'detachment', resourceId: SUB, metadata: { mainId: MAIN, subId: SUB },
    })
  })

  it('the unlink write is conditional on the main it read (a concurrent re-link is never unlinked or mis-audited)', async () => {
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: true })
    expect(mocks.calls.filter((c) => c.op === 'eq').slice(-2)).toEqual([
      { table: 'detachments', op: 'eq', args: ['id', SUB] },
      { table: 'detachments', op: 'eq', args: ['parent_detachment_id', MAIN] },
    ])
    mocks.audit.mockClear()
    mocks.updateResult = { data: [], error: null } // zero rows matched: someone re-linked it meanwhile
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('an already-unlinked sub is a no-op success (no write, no audit)', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: null }
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: true })
    expect(writes()).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('returns generic copy when the read of the current link fails', async () => {
    mocks.current = { data: { parent_detachment_id: null }, error: { message: 'boom (secret)' } }
    const res = await unlinkSubDetachment(SUB)
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain('secret')
    expect(writes()).toHaveLength(0)
  })

  it('maps a trigger refusal through the allowlist', async () => {
    mocks.updateResult = { data: [], error: { code: 'P0001', message: POOL_COPY.parentNotLive } }
    expect(await unlinkSubDetachment(SUB)).toEqual({ ok: false, error: POOL_COPY.parentNotLive })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})

describe('searchSubSites', () => {
  it('refuses before any DB read when the clients-edit gate says no (the search reads every site, so it carries the link gate)', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await searchSubSites(MAIN, 'hti')).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.calls).toHaveLength(0)
  })

  it('rejects a malformed main id, and an empty search reads nothing', async () => {
    expect(await searchSubSites('nope', 'hti')).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(await searchSubSites(MAIN, '  ,() ')).toEqual({ ok: true, rows: [] })
    expect(mocks.calls).toHaveLength(0)
  })
})
