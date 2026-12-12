import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, rpcCalls as allRpcCalls, type Filters } from '@/lib/mcdo-stores/__tests__/fake-admin'
// the import commit / Undo are themselves rpcs; these assertions are about the held-send re-checks, so those two are read apart
const rpcCalls = (a: Parameters<typeof allRpcCalls>[0]) => allRpcCalls(a).filter((c) => c.fn !== 'mcdo_import_revert' && c.fn !== 'mcdo_import_commit')
const revertCalls = (a: Parameters<typeof allRpcCalls>[0]) => allRpcCalls(a).filter((c) => c.fn === 'mcdo_import_revert')

const h = vi.hoisted(() => ({
  admin: null as unknown,
  plan: null as unknown,
  existing: [] as unknown[],
  importRow: null as unknown,
  current: [] as unknown[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}),
  resolveAuditContext: vi.fn(async () => ({ actor: { id: 'u1', email: 'admin@pgtap.test', role: 'admin' }, ip: null, userAgent: null })),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }), passesSectionView: () => true }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: ['admin'] } }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/mcdo-stores/import/diff', () => ({ computeImportPlan: () => h.plan, presentUnchangedIds: () => [] }))
vi.mock('@/lib/mcdo-stores/import/notice-outbox', () => ({
  deliverImportNotices: vi.fn(async () => ({ outcome: 'done', failed: 0 })),
  sweepImportNotices: vi.fn(async () => ({ rows: 0 })),
}))

import { commitImport, revertImport } from '../actions'

const PLAN_BASE = {
  completeness: { closeConfirmRequired: false }, newRows: [], changedClean: [], changedConflict: [], reopened: [], closed: [],
  unchangedCount: 0, columnBlanking: [], layoutSuspectSheets: [],
}
const existingRow = (id: string, detachment_id: string | null, over: Record<string, unknown> = {}) => ({
  id, store_code: id, store_name: id, region: 'R', pc: 'P', om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null,
  oc_email: null, rgm_name: null, rgm_contact: null, rgm_email: null, manually_edited: false, closed_at: null,
  source_quarter: null, last_imported_at: null, updated_at: null, detachment_id, ...over,
})
// the functions answer as the database does: the commit lands, the Undo reports what it deleted and restored (the action reports those numbers)
const importAnswer = (fn: string) => {
  if (fn === 'mcdo_import_commit') return { data: { status: 'committed', committed_at: '2026-11-02T00:00:00Z' }, error: null }
  if (fn !== 'mcdo_import_revert') return undefined
  const pre = (h.importRow as { pre_image: { inserted: string[]; updated: unknown[] } }).pre_image
  return { data: { status: 'reverted', deleted: pre.inserted.length, restored: pre.updated.length }, error: null }
}
const closeIds = () => ((h.plan as { closed: { id: string }[] }).closed).map((c) => c.id)
const commit = () => commitImport({ importId: 'imp1', decisions: [], confirmClose: true, closeIds: closeIds(), payloadRev: 0 } as never)
const makeAdmin = (rpc?: (fn: string, args: Record<string, unknown>) => unknown) => makeFakeAdmin({
  rpc: (fn: string, args: Record<string, unknown>) => (rpc ? rpc(fn, args) : undefined) ?? importAnswer(fn) ?? { data: 0, error: null },   // a test's own override wins over the default answers
  // the newest-committed read (status = committed) finds none; the by-id read finds the import
  single: (t: string, f: Filters) => (t === 'mcdo_store_imports' ? { data: f['eq:status'] === 'committed' ? null : h.importRow, error: null } : { data: null, error: null }),
  list: (t: string, f: Filters) => {
    if (t === 'mcdo_stores') return { data: f.neq === undefined && 'in:id' in f ? h.current : h.existing, error: null }
    return { data: [], error: null }
  },
})
const admin = () => h.admin as ReturnType<typeof makeFakeAdmin>
const inv = (id: string) => ({
  fn: 'invalidate_mcdo_sends',
  args: { p_uir_ids: null, p_detachment_id: id, p_our_type: null, p_reason: 'store_edited' },
})

beforeEach(() => {
  vi.clearAllMocks()
  h.existing = [existingRow('s1', 'd-1'), existingRow('s2', null)]
  h.importRow = { id: 'imp1', status: 'preview', source_quarter: 'Q', parsed_payload: { rows: [] }, payload_rev: 0, pre_image: null }
  h.plan = { ...PLAN_BASE }
  h.admin = makeAdmin()
})

describe('commitImport releases held UIRs', () => {
  it('a closed_at change on a linked store re-checks that store’s detachment', async () => {
    h.plan = { ...PLAN_BASE, closed: [{ key: 's1', id: 's1', store_code: 's1', store_name: 's1' }] }
    expect(await commit()).toMatchObject({ ok: true })
    expect(rpcCalls(admin())).toEqual([inv('d-1')])
  })

  it('a region change re-checks; a contact-only change does not call the RPC', async () => {
    h.plan = { ...PLAN_BASE, changedClean: [{ key: 's1', id: 's1', row: {}, reopen: false, changes: [{ field: 'region', from: 'R', to: 'X' }] }] }
    await commit()
    expect(rpcCalls(admin())).toEqual([inv('d-1')])

    h.admin = makeAdmin()
    h.plan = { ...PLAN_BASE, changedClean: [{ key: 's1', id: 's1', row: {}, reopen: false, changes: [{ field: 'om_phone', from: 'a', to: 'b' }] }] }
    await commit()
    expect(rpcCalls(admin())).toEqual([])
  })

  it('a failing RPC never fails the import', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    h.admin = makeAdmin((fn) => (fn === 'invalidate_mcdo_sends' ? new Error('boom') : undefined))   // only the re-check fails (the import functions keep their default answers)
    h.plan = { ...PLAN_BASE, closed: [{ key: 's1', id: 's1', store_code: 's1', store_name: 's1' }] }
    expect(await commit()).toMatchObject({ ok: true })
    spy.mockRestore()
  })

  it('a commit the database refuses does not invalidate', async () => {
    h.importRow = { id: 'imp1', status: 'committed', source_quarter: 'Q', parsed_payload: { rows: [] }, payload_rev: 0, pre_image: null }
    expect(await commit()).toHaveProperty('error')
    expect(rpcCalls(admin())).toEqual([])
  })
})

describe('revertImport releases held UIRs', () => {
  const before = (id: string, over: Record<string, unknown> = {}) => {
    const { detachment_id: _d, ...rest } = existingRow(id, null, over)
    return rest
  }
  beforeEach(() => {
    h.importRow = {
      id: 'imp1', status: 'committed', committed_at: '2026-11-01T00:00:00Z',
      pre_image: { version: 1, inserted: [], updated: [before('s1'), before('s2')] },
    }
  })

  it('re-checks detachments whose closed_at/region/PC/RGM the revert rewinds', async () => {
    h.current = [
      { id: 's1', store_code: 's1', detachment_id: 'd-1', closed_at: '2026-11-01', store_name: 's1', region: 'R', pc: 'P', rgm_name: null, rgm_contact: null, rgm_email: null },
      { id: 's2', store_code: 's2', detachment_id: 'd-2', closed_at: null, store_name: 's2', region: 'R', pc: 'P', rgm_name: null, rgm_contact: null, rgm_email: null },
    ]
    h.admin = makeAdmin()
    expect(await revertImport('imp1')).toMatchObject({ ok: true })
    expect(rpcCalls(admin())).toEqual([inv('d-1')])
  })

  it('a failing RPC never fails the revert', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    h.current = [{ id: 's1', store_code: 's1', detachment_id: 'd-1', closed_at: '2026-11-01', store_name: 's1', region: 'R', pc: 'P', rgm_name: null, rgm_contact: null, rgm_email: null }]
    h.admin = makeAdmin((fn) => (fn === 'invalidate_mcdo_sends' ? { data: null, error: { code: 'X' } } : undefined))
    expect(await revertImport('imp1')).toMatchObject({ ok: true })
    spy.mockRestore()
  })

  it('deleting an inserted store that is linked re-checks the detachment it leaves (the trigger clears the copy)', async () => {
    h.importRow = { ...(h.importRow as object), pre_image: { version: 1, inserted: ['s9'], updated: [] } }
    h.current = [{ id: 's9', detachment_id: 'd-9' }]
    h.admin = makeAdmin()
    expect(await revertImport('imp1')).toMatchObject({ ok: true, counts: { deleted: 1 } })
    expect(rpcCalls(admin())).toEqual([inv('d-9')])
  })

  it('deleting an inserted store that is not linked → no RPC call', async () => {
    h.importRow = { ...(h.importRow as object), pre_image: { version: 1, inserted: ['s9'], updated: [] } }
    h.current = [{ id: 's9', detachment_id: null }]
    h.admin = makeAdmin()
    expect(await revertImport('imp1')).toMatchObject({ ok: true, counts: { deleted: 1 } })
    expect(rpcCalls(admin())).toEqual([])
  })

  // Failure caught: an Undo whose answer was lost but whose changes landed reset no queued sends, so held UIRs of the restored stores stayed held.
  it('an Undo whose answer was lost but that landed still re-checks the detachments it changed', async () => {
    h.importRow = { ...(h.importRow as object), pre_image: { version: 1, inserted: ['s9'], updated: [before('s1'), before('s2')] } }
    h.current = [
      { id: 's9', detachment_id: 'd-9' },
      { id: 's1', store_code: 's1', detachment_id: 'd-1', closed_at: '2026-11-01', store_name: 's1', region: 'R', pc: 'P', rgm_name: null, rgm_contact: null, rgm_email: null },
    ]
    const attempts: unknown[] = []
    h.admin = makeAdmin((fn, args) => {
      if (fn !== 'mcdo_import_revert') return undefined
      attempts.push(args.p_attempt)
      Object.assign(h.importRow as object, { status: 'reverted', reverted_by: 'u1', revert_attempt: attempts[0] })   // it landed, as this call's own attempt
      return new Error('socket closed')   // the first call AND the replay lose their answer: the row says whose attempt landed
    })
    expect(await revertImport('imp1')).toMatchObject({ ok: true })
    expect(attempts).toHaveLength(2)   // the lost-answer path ran (the default success answer did not shadow this override): the call, then its replay
    expect(new Set(attempts).size).toBe(1)
    expect(rpcCalls(admin())).toEqual([inv('d-1'), inv('d-9')])
  })

  it('nothing rewound on a linked store → no RPC call', async () => {
    h.current = [{ id: 's1', store_code: 's1', detachment_id: 'd-1', closed_at: null, store_name: 's1', region: 'R', pc: 'P', rgm_name: null, rgm_contact: null, rgm_email: null }]
    h.admin = makeAdmin()
    await revertImport('imp1')
    expect(rpcCalls(admin())).toEqual([])
  })
})

// With RESTRICT foreign keys (migration 20261228100200) a store on a roving post's list, or picked on a report, cannot be deleted. Failing
// in the delete chunk would leave the import half undone (other chunks and the restores already ran), so the Undo checks first and refuses whole.
describe('revertImport with imported stores that a roving list or a report points at', () => {
  const before = (id: string) => {
    const { detachment_id: _d, ...rest } = existingRow(id, null)
    return rest
  }
  const LIST_REFUSAL = 'Some imported stores are on a roving post’s list; remove them from the list first.'
  const PICK_REFUSAL = 'Some imported stores are picked on a report, so this import cannot be undone while that report still points at them.'
  const adminWith = (refs: { roving?: string[]; picked?: string[] }) => makeFakeAdmin({
    rpc: (fn: string) => importAnswer(fn) ?? { data: 0, error: null },
    single: (t: string) => (t === 'mcdo_store_imports' ? { data: h.importRow, error: null } : { data: null, error: null }),
    list: (t: string) => {
      if (t === 'mcdo_roving_stores') return { data: (refs.roving ?? []).map((id) => ({ mcdo_store_id: id })), error: null }
      if (t === 'guard_uirs') return { data: (refs.picked ?? []).map((id) => ({ mcdo_store_id: id })), error: null }
      if (t === 'mcdo_stores') return { data: h.current, error: null }
      return { data: [], error: null }
    },
  })
  const storeWrites = (a: ReturnType<typeof makeFakeAdmin>) => a.calls.filter((c) => c.table === 'mcdo_stores' && (c.op === 'delete' || c.op === 'update'))
  beforeEach(() => {
    h.importRow = {
      id: 'imp1', status: 'committed', committed_at: '2026-11-01T00:00:00Z',
      // one referenced insert, one unreferenced insert, one updated store
      pre_image: { version: 1, inserted: ['s8', 's9'], updated: [before('s1')] },
    }
    h.current = [{ id: 's8', detachment_id: null }, { id: 's9', detachment_id: null }]
  })

  it.each([
    ['a roving list', { roving: ['s9'] }, LIST_REFUSAL],
    ['a report pick', { picked: ['s9'] }, PICK_REFUSAL],
  ])('%s referencing one inserted store refuses the whole undo with a specific error and no delete or restore', async (_n, refs, message) => {
    const a = adminWith(refs)
    h.admin = a
    expect(await revertImport('imp1')).toEqual({ error: message })
    expect(storeWrites(a)).toEqual([])
    expect(a.calls.filter((c) => c.table === 'mcdo_store_imports' && c.op === 'update')).toEqual([])
    expect(allRpcCalls(a).filter((c) => c.fn === 'mcdo_import_revert')).toEqual([])   // refused before the function is called
    expect(rpcCalls(a)).toEqual([])
  })

  it('a list entry added between the check and the delete stops the undo before any restore (failure caught: other chunks and restores landing while the import stays committed)', async () => {
    const a = makeFakeAdmin({
      single: (t: string) => (t === 'mcdo_store_imports' ? { data: h.importRow, error: null } : { data: null, error: null }),
      list: (t: string) => (t === 'mcdo_stores' ? { data: h.current, error: null } : { data: [], error: null }),
      rpc: (fn: string) => (fn === 'mcdo_import_revert' ? { data: null, error: { code: '23503', message: 'violates foreign key constraint' } } : { data: 0, error: null }),
    })
    h.admin = a
    expect(await revertImport('imp1')).toEqual({ error: expect.stringContaining('started using an imported store while the undo ran') })
    expect(a.calls.filter((c) => c.table === 'mcdo_stores' && c.op === 'update')).toEqual([])
    expect(a.calls.filter((c) => c.table === 'mcdo_store_imports' && c.op === 'update')).toEqual([])
  })

  it('a delete that fails for any other reason (a lock timeout) also stops the undo before any restore (failure caught: updated stores rewound while the inserted ones stay and the import reads committed)', async () => {
    const a = makeFakeAdmin({
      single: (t: string) => (t === 'mcdo_store_imports' ? { data: h.importRow, error: null } : { data: null, error: null }),
      list: (t: string) => (t === 'mcdo_stores' ? { data: h.current, error: null } : { data: [], error: null }),
      rpc: (fn: string) => (fn === 'mcdo_import_revert' ? { data: null, error: { code: '55P03', message: 'lock timeout' } } : { data: 0, error: null }),
    })
    h.admin = a
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // fixed text only (#2842): the database's own message never reaches the screen
    expect(await revertImport('imp1')).toEqual({ error: 'Another import is being confirmed, so nothing was undone. Wait a moment, then try Undo again.' })
    expect(a.calls.filter((c) => c.table === 'mcdo_stores' && c.op === 'update')).toEqual([])
    expect(a.calls.filter((c) => c.table === 'mcdo_store_imports' && c.op === 'update')).toEqual([])
  })

  // Failure caught (#2842): the undo's error line carries the database's raw message to the admin's screen, and a deadlock victim is told nothing useful.
  const failingDelete = (error: unknown) => {
    const a = makeFakeAdmin({
      single: (t: string) => (t === 'mcdo_store_imports' ? { data: h.importRow, error: null } : { data: null, error: null }),
      list: (t: string) => (t === 'mcdo_stores' ? { data: h.current, error: null } : { data: [], error: null }),
      rpc: (fn: string) => (fn === 'mcdo_import_revert' ? (error instanceof Error ? error : { data: null, error }) : { data: 0, error: null }),
    })
    h.admin = a
    return a
  }
  it('a delete refused with a deadlock (40P01) says the stores changed at the same moment and nothing was undone, with no raw text', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    failingDelete({ code: '40P01', message: 'deadlock detected: Process 123 waits for ShareLock on store Acme' })
    const res = await revertImport('imp1')
    expect(res).toEqual({ error: 'Someone changed these stores at the same moment, so nothing was undone. Please try again.' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('Acme')
    expect(log.mock.calls.some((c) => c[0] === '[revertImport] undo failed')).toBe(true)
  })

  // Failure caught: a call whose answer was lost may have landed, yet the screen said "nothing was undone" and the admin pressed Undo again with the wrong picture.
  it('a call that threw, or an error that is not a definite refusal, or no answer at all: "may have finished" while the row still reads committed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const failing of [new Error('socket closed'), { code: '', message: 'TypeError: fetch failed secret-detail' }, undefined]) {
      const a = failingDelete(failing)
      expect(await revertImport('imp1')).toEqual({ error: 'The undo may have finished. Reload the page to check before trying again.' })
      expect(a.calls.filter((c) => c.table === 'mcdo_store_imports' && c.op === 'update')).toEqual([])
      expect(rpcCalls(a)).toEqual([])   // nothing was re-checked: the stores are not known to have changed
    }
  })

  it('51 inserted stores are undone in ONE database call (failure caught: a reference landing between 50-id chunks leaves the earlier chunks deleted and the import committed)', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `n${i}`)
    h.importRow = { ...(h.importRow as object), pre_image: { version: 1, inserted: ids, updated: [] } }
    h.current = ids.map((id) => ({ id, detachment_id: null }))
    const a = adminWith({})
    h.admin = a
    expect(await revertImport('imp1')).toMatchObject({ ok: true, counts: { deleted: 51 } })
    expect(revertCalls(a)).toEqual([{ fn: 'mcdo_import_revert', args: { p_import_id: 'imp1', p_actor: 'u1', p_attempt: expect.any(String), p_audit: expect.any(Object) } }])
    expect(a.calls.filter((c) => c.table === 'mcdo_stores' && c.op === 'delete')).toEqual([])
  })

  it('an import whose stores nothing references is still undone (allow)', async () => {
    const a = adminWith({})
    h.admin = a
    expect(await revertImport('imp1')).toMatchObject({ ok: true, counts: { deleted: 2 } })
    expect(revertCalls(a)).toHaveLength(1)   // one call does the whole undo
  })
})
