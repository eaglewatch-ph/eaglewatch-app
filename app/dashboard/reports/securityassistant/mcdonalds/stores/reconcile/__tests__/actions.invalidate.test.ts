import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, rpcCalls, type Filters } from '@/lib/mcdo-stores/__tests__/fake-admin'

const MCDO = 'client-mcdo'
const mocks = vi.hoisted(() => ({
  admin: null as unknown,
  gate: vi.fn(),
  roles: ['sa'] as string[],
  revalidatePath: vi.fn(),
  audit: vi.fn(async () => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => h({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.gate }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { mcdo_recon: { link: 'l', unlink: 'u', classify: 'c', bulk_confirm: 'b' } },
}))
vi.mock('@/lib/mcdo-stores/constants', () => ({ MCDO_CLIENT_ID: 'client-mcdo', EAGLEWATCH_AGENCY: 'Eaglewatch' }))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
// The bulk path ranks by detachment name; each test detachment's name is the key of its high-confidence store.
const STORE_FOR_NAME = vi.hoisted(() => ({} as Record<string, string>))
vi.mock('@/lib/mcdo-stores/match', () => ({
  rankCandidates: (name: string) => [{ band: 'high', score: 95, store: { id: STORE_FOR_NAME[name], closed_at: null } }],
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: mocks.roles } }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin }))

import { linkDetachmentToStore, unlinkStorePair, undoLink, bulkUndoLinks, bulkConfirmHighConfidence } from '../actions'

// Server actions validate uuids before any database call, so the fixtures are real uuids.
const D1 = '11111111-1111-4111-8111-111111111111'
const S1 = '22222222-2222-4222-8222-222222222222'
const DA = '33333333-3333-4333-8333-333333333333'
const SA = '44444444-4444-4444-8444-444444444444'
const DB = '55555555-5555-4555-8555-555555555555'
const SB = '66666666-6666-4666-8666-666666666666'
const DX = '77777777-7777-4777-8777-777777777777'
const SX = '88888888-8888-4888-8888-888888888888'
const NAME: Record<string, string> = { [DA]: 'a', [DB]: 'b', [DX]: 'x' }
Object.assign(STORE_FOR_NAME, { a: SA, b: SB, x: SX })

const single = (table: string, f: Filters) => {
  if (table === 'detachments') {
    const id = String(f.id)
    return { data: { id, name: NAME[id] ?? 'one', client_id: id === DX ? 'someone-else' : MCDO, store_code: null }, error: null }
  }
  return { data: null, error: null }
}
// What the database functions answer: link and unlink succeed; invalidate returns a count.
type Rpc = (fn: string, args: Record<string, unknown>) => unknown
const okRpc: Rpc = (fn) => {
  if (fn === 'mcdo_link_store') return { data: { status: 'ok', store_id: S1, store_code: 'C1' }, error: null }
  if (fn === 'mcdo_unlink_store') return { data: { status: 'ok', store_id: S1, store_code: 'C1' }, error: null }
  return { data: 0, error: null }
}
const INVALIDATE = (id: string, reason: string) => ({
  fn: 'invalidate_mcdo_sends',
  args: { p_uir_ids: null, p_detachment_id: id, p_our_type: null, p_reason: reason },
})
const invalidations = () => rpcCalls(fake()).filter((c) => c.fn === 'invalidate_mcdo_sends')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.roles = ['supervisor']
  mocks.gate.mockResolvedValue({ ok: true })
  mocks.admin = makeFakeAdmin({ single, rpc: okRpc })
})
const fake = () => mocks.admin as ReturnType<typeof makeFakeAdmin>

describe('reconcile actions release held sends', () => {
  it('link: calls invalidate_mcdo_sends for that detachment after the link (the held rows go back through the checks)', async () => {
    const res = await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })
    expect(res).toMatchObject({ ok: true })
    expect(rpcCalls(fake()).map((c) => c.fn)).toEqual(['mcdo_link_store', 'invalidate_mcdo_sends'])
    expect(invalidations()).toEqual([INVALIDATE(D1, 'store_linked')])
  })

  // Catches: held reports of an unclassified or roving post never re-checked after a link (a franchise post is never linked: the database refuses it).
  it('linking an unclassified post still resets', async () => {
    mocks.admin = makeFakeAdmin({ single, rpc: (fn, a) => fn === 'mcdo_link_store' ? { data: { status: 'ok', store_id: S1, store_code: 'C1', prior_recon: null }, error: null } : okRpc(fn, a) })
    expect(await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })).toMatchObject({ ok: true })
    expect(invalidations()).toEqual([INVALIDATE(D1, 'store_linked')])
    mocks.admin = makeFakeAdmin({ single, rpc: (fn, a) => fn === 'mcdo_link_store' ? { data: { status: 'ok', store_id: S1, store_code: 'C1', prior_recon: { classification: 'roving', note: null, reviewed_by: null, reviewed_at: '2026-11-18T00:00:00+00:00' } }, error: null } : okRpc(fn, a) })
    await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })
    expect(invalidations()).toEqual([INVALIDATE(D1, 'store_linked')])
  })

  it('link: a failed invalidate (error and throw) never fails the link and logs a constant message with ids', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mocks.admin = makeFakeAdmin({ single, rpc: (fn, a) => fn === 'invalidate_mcdo_sends' ? { data: null, error: { code: 'X' } } : okRpc(fn, a) })
    expect(await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })).toMatchObject({ ok: true })
    expect(spy).toHaveBeenCalledWith('[mcdo-sends] invalidate after store change failed', expect.objectContaining({ detachmentId: D1 }))
    mocks.admin = makeFakeAdmin({ single, rpc: (fn, a) => fn === 'invalidate_mcdo_sends' ? new Error('boom') : okRpc(fn, a) })
    expect(await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })).toMatchObject({ ok: true })
    expect(spy).toHaveBeenCalledWith('[mcdo-sends] invalidate after store change threw', expect.objectContaining({ detachmentId: D1 }))
    spy.mockRestore()
  })

  it('link: a refused link (store taken) does not invalidate', async () => {
    mocks.admin = makeFakeAdmin({ single, rpc: (fn, a) => fn === 'mcdo_link_store' ? { data: { status: 'store_taken' }, error: null } : okRpc(fn, a) })
    expect(await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })).toHaveProperty('error')
    expect(invalidations()).toEqual([])
  })

  it.each([
    ['the Linked-tab unlink', () => unlinkStorePair({ detachmentId: D1, storeId: S1 })],
    ['Undo of a link', () => undoLink({ detachmentId: D1, storeId: S1 })],
  ])('%s: releases through the RPC only (sent rows are locked by the RPC), never writes uir_mcdo_sends directly', async (_l, run) => {
    expect(await run()).toEqual({ ok: true })
    expect(rpcCalls(fake()).map((c) => c.fn)).toEqual(['mcdo_unlink_store', 'invalidate_mcdo_sends'])
    expect(invalidations()).toEqual([INVALIDATE(D1, 'store_unlinked')])
    expect(fake().calls.filter((c) => c.table === 'uir_mcdo_sends')).toEqual([])
  })

  it.each([
    ['the Linked-tab unlink', () => unlinkStorePair({ detachmentId: D1, storeId: S1 })],
    ['Undo of a link', () => undoLink({ detachmentId: D1, storeId: S1 })],
  ])('%s: a refused unlink (store moved elsewhere) does not invalidate', async (_l, run) => {
    mocks.admin = makeFakeAdmin({ single, rpc: (fn, a) => fn === 'mcdo_unlink_store' ? { data: { status: 'not_linked' }, error: null } : okRpc(fn, a) })
    expect(await run()).toHaveProperty('error')
    expect(invalidations()).toEqual([])
  })

  it('bulk Undo: one re-check per undone pair, none for a pair that was refused', async () => {
    mocks.admin = makeFakeAdmin({
      single,
      rpc: (fn, a) => fn === 'mcdo_unlink_store' && a.p_detachment_id === DB ? { data: { status: 'not_linked' }, error: null } : okRpc(fn, a),
    })
    const res = await bulkUndoLinks({ pairs: [{ detachmentId: DA, storeId: SA }, { detachmentId: DB, storeId: SB }] })
    expect(res).toMatchObject({ ok: true, data: { results: [{ ok: true }, { ok: false }] } })
    expect(invalidations()).toEqual([INVALIDATE(DA, 'store_unlinked')])
  })

  it('bulk confirm: one call per linked detachment, none for skipped pairs', async () => {
    mocks.admin = makeFakeAdmin({
      single,
      rpc: okRpc,
      list: (t) => t === 'mcdo_stores'
        ? { data: [{ id: SA, store_code: 'A', store_name: 'A', region: null, pc: null, agency: null, detachment_id: null, closed_at: null },
                   { id: SB, store_code: 'B', store_name: 'B', region: null, pc: null, agency: null, detachment_id: null, closed_at: null },
                   { id: SX, store_code: 'X', store_name: 'X', region: null, pc: null, agency: null, detachment_id: null, closed_at: null }], error: null }
        : { data: [], error: null },
    })
    const res = await bulkConfirmHighConfidence({ pairs: [
      { detachmentId: DA, storeId: SA }, { detachmentId: DB, storeId: SB }, { detachmentId: DX, storeId: SX },
    ] })
    expect(res).toMatchObject({ ok: true, data: { linked: 2 } })
    expect(invalidations()).toEqual([INVALIDATE(DA, 'store_linked'), INVALIDATE(DB, 'store_linked')])
  })

  it('authorization runs first: a non-editor or a read-only admin gets an error and no RPC', async () => {
    mocks.roles = ['sa']
    expect(await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })).toHaveProperty('error')
    expect(await unlinkStorePair({ detachmentId: D1, storeId: S1 })).toHaveProperty('error')
    expect(await undoLink({ detachmentId: D1, storeId: S1 })).toHaveProperty('error')
    expect(await bulkConfirmHighConfidence({ pairs: [] })).toHaveProperty('error')
    mocks.roles = ['supervisor']
    mocks.gate.mockResolvedValue({ ok: false, error: 'read-only' })
    expect(await linkDetachmentToStore({ detachmentId: D1, storeId: S1 })).toEqual({ error: 'read-only' })
    expect(await unlinkStorePair({ detachmentId: D1, storeId: S1 })).toEqual({ error: 'read-only' })
    expect(await undoLink({ detachmentId: D1, storeId: S1 })).toEqual({ error: 'read-only' })
    expect(rpcCalls(fake())).toEqual([])
    expect(fake().calls).toEqual([])
  })
})
