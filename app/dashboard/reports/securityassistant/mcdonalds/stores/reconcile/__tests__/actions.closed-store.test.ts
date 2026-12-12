import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, rpcCalls, type Filters } from '@/lib/mcdo-stores/__tests__/fake-admin'

// linkDetachmentToStore and a CLOSED store: accepted only when no held / approved-unsent UIR of the post happened after the closure day.
const mocks = vi.hoisted(() => ({
  admin: null as unknown,
  days: vi.fn(),
  closedAt: null as string | null,
  prior: null as string | null | undefined, // mcdo_link_store's prior_detachment_id answer (undefined = the key is absent: migration not applied)
  token: '2026-11-17T01:02:03.456789+00:00' as string | undefined, // its link_token answer (undefined = absent)
  priorRecon: undefined as unknown, // its prior_recon answer (undefined = the key is absent: migration not applied)
  storeReadFailsAt: 0, // 1-based number of the mcdo_stores read that returns an error (0 = none)
  storeReads: 0,
  unlinkFails: false,
  unlinkStatus: 'ok' as 'ok' | 'not_linked' | 'changed',
  unlinkDeadlocks: 0, // the next N unlink calls answer 40P01 (deadlock victim), then the scripted answer
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => h({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => undefined, AUDIT_ACTIONS: { mcdo_recon: { link: 'l', unlink: 'u', classify: 'c', bulk_confirm: 'b' } } }))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
vi.mock('@/lib/mcdo-stores/closed-store-link', async (orig) => ({ ...(await orig<object>()), loadUnsentIncidentDays: mocks.days }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: ['supervisor'] } }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin }))

import { linkDetachmentToStore } from '../actions'

const DET = '11111111-1111-4111-8111-111111111111'
const STORE = '22222222-2222-4222-8222-222222222222'
const CLOSED_AT = '2026-11-12T16:00:00Z' // 2026-11-13 PHT

const single = (table: string, _f: Filters) => {
  if (table !== 'mcdo_stores') return { data: null, error: null }
  mocks.storeReads++
  if (mocks.storeReads === mocks.storeReadFailsAt) return { data: null, error: { code: 'XX000' } }
  return { data: { closed_at: mocks.closedAt }, error: null }
}
const rpc = (fn: string) => {
  if (fn === 'mcdo_unlink_store' && mocks.unlinkDeadlocks > 0) { mocks.unlinkDeadlocks--; return { data: null, error: { code: '40P01', message: 'deadlock detected' } } }
  if (fn === 'mcdo_unlink_store' && mocks.unlinkFails) return { data: null, error: { code: '55P03' } }
  if (fn === 'mcdo_link_store') {
    return { data: { status: 'ok', store_id: STORE, store_code: 'C1', ...(mocks.prior === undefined ? {} : { prior_detachment_id: mocks.prior }), ...(mocks.token === undefined ? {} : { link_token: mocks.token }), ...(mocks.priorRecon === undefined ? {} : { prior_recon: mocks.priorRecon }) }, error: null }
  }
  if (fn === 'mcdo_unlink_store') return { data: { status: mocks.unlinkStatus, store_id: STORE, store_code: 'C1' }, error: null }
  return { data: 0, error: null }
}
const unlinkCalls = () => rpcCalls(mocks.admin as ReturnType<typeof makeFakeAdmin>).filter((c) => c.fn === 'mcdo_unlink_store')
const invalidateCalls = () => rpcCalls(mocks.admin as ReturnType<typeof makeFakeAdmin>).filter((c) => c.fn === 'invalidate_mcdo_sends')
const linkCalls = () => rpcCalls(mocks.admin as ReturnType<typeof makeFakeAdmin>).filter((c) => c.fn === 'mcdo_link_store')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.closedAt = CLOSED_AT
  mocks.prior = null
  mocks.token = '2026-11-17T01:02:03.456789+00:00'
  mocks.priorRecon = undefined
  mocks.storeReadFailsAt = 0
  mocks.storeReads = 0
  mocks.unlinkFails = false
  mocks.unlinkStatus = 'ok'
  mocks.unlinkDeadlocks = 0
  mocks.days.mockResolvedValue(['2026-10-01', '2026-11-13'])
  mocks.admin = makeFakeAdmin({ single, rpc })
})

describe('linkDetachmentToStore with a closed store', () => {
  it('links when every held incident is on or before the closure day (the boundary day included)', async () => {
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toMatchObject({ ok: true })
    expect(linkCalls()).toHaveLength(1)
  })

  it('refuses, with an actionable message and no link call, when one held incident is after the closure day', async () => {
    mocks.days.mockResolvedValue(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(linkCalls()).toHaveLength(0)
  })

  it('fails closed when the held UIR list cannot be read', async () => {
    mocks.days.mockRejectedValue(new Error('boom'))
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toEqual({ error: 'Could not check that store’s closing date. Please try again.' })
    expect(linkCalls()).toHaveLength(0)
  })

  it('a change landing between the check and the link: the recheck refuses, the link is undone and the same error returned', async () => {
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(res).not.toHaveProperty('linkKept') // the link was undone: nothing is kept
    expect(linkCalls()).toHaveLength(1)
    expect(unlinkCalls()).toHaveLength(1)
    // The compensation hands the link's own token back, so the unlink can only remove THIS link (R4-B1), not a newer one of the same pair.
    expect(unlinkCalls()[0].args).toMatchObject({ p_detachment_id: DET, p_store_id: STORE, p_expected_updated_at: '2026-11-17T01:02:03.456789+00:00' })
  })

  // R4-B1: another editor unlinked and re-linked the same pair between our recheck and our undo; the database answers 'changed' and writes nothing.
  it('an undo answered changed (a newer link of the same pair) keeps the link, says it was kept, and re-checks the sends', async () => {
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    mocks.unlinkStatus = 'changed'
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    // Catches: the client treating a committed-but-unchecked link as a plain refusal (rows never re-sync, notice auto-dismisses).
    expect(res).toEqual({ error: expect.stringMatching(/was linked, but .* could not be checked/), linkKept: true })
    expect(unlinkCalls()).toHaveLength(1)
    expect(invalidateCalls().map((c) => c.args.p_reason)).toEqual(['store_linked'])
  })

  it('an answer without link_token (migration not applied yet) never calls the unlink: the link is kept and the caller told', async () => {
    mocks.token = undefined
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    // Catches: the client treating a committed-but-unchecked link as a plain refusal (rows never re-sync, notice auto-dismisses).
    expect(res).toEqual({ error: expect.stringMatching(/was linked, but .* could not be checked/), linkKept: true })
    expect(unlinkCalls()).toHaveLength(0)
    expect(invalidateCalls().map((c) => c.args.p_reason)).toEqual(['store_linked'])
  })

  // R4-F2: the ownership comes from the database contract (null = this call linked it, a string = already linked), not from a string compare.
  it('an upper-case detachment id with a lower-case prior answer (already linked) is never unlinked', async () => {
    mocks.prior = DET
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET.toUpperCase(), storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(unlinkCalls()).toHaveLength(0)
  })

  // The ownership of the link comes from the linking transaction (prior_detachment_id), never from a read made before the call: two requests
  // can both read the store unlinked, and the one whose link call finds the pair already linked must not delete the other's link.
  it('a pair the link call found already linked (prior = this detachment) is never unlinked, even when the recheck now refuses', async () => {
    mocks.prior = DET
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(unlinkCalls()).toHaveLength(0)
  })

  it('an unreadable recheck on a pair the link call found already linked never unlinks it', async () => {
    mocks.prior = DET
    mocks.storeReadFailsAt = 2
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toEqual({ error: 'Could not check that store\u2019s closing date. Please try again.' })
    expect(unlinkCalls()).toHaveLength(0)
  })

  it('an unreadable recheck after a new link keeps the link, re-checks the sends and says the link was kept', async () => {
    mocks.storeReadFailsAt = 2
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    // Catches: the client treating a committed-but-unchecked link as a plain refusal (rows never re-sync, notice auto-dismisses).
    expect(res).toEqual({ error: expect.stringMatching(/was linked, but .* could not be checked/), linkKept: true })
    expect(unlinkCalls()).toHaveLength(0)
    expect(invalidateCalls()).toHaveLength(1)
    expect(invalidateCalls()[0].args).toMatchObject({ p_detachment_id: DET, p_reason: 'store_linked' })
  })

  it('an answer without prior_detachment_id (migration not applied yet) is never undone: the link is kept and the caller told', async () => {
    mocks.prior = undefined
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    // Catches: the client treating a committed-but-unchecked link as a plain refusal (rows never re-sync, notice auto-dismisses).
    expect(res).toEqual({ error: expect.stringMatching(/was linked, but .* could not be checked/), linkKept: true })
    expect(unlinkCalls()).toHaveLength(0)
  })

  it('an undo answered not_linked (another request already undid the pair) returns the plain refusal, not "was linked", and re-checks no sends', async () => {
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    mocks.unlinkStatus = 'not_linked'
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(unlinkCalls()).toHaveLength(1)
    expect(invalidateCalls()).toHaveLength(0)
  })

  it('a refused recheck whose undo fails says the link was kept (not the plain refusal) and still re-checks the sends', async () => {
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    mocks.unlinkFails = true
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    // Catches: the client treating a committed-but-unchecked link as a plain refusal (rows never re-sync, notice auto-dismisses).
    expect(res).toEqual({ error: expect.stringMatching(/was linked, but .* could not be checked/), linkKept: true })
    expect(unlinkCalls()).toHaveLength(1)
    expect(invalidateCalls().map((c) => c.args.p_reason)).toEqual(['store_linked'])
  })

  const PRIOR = { classification: 'roving', note: 'kept', reviewed_by: '33333333-3333-4333-8333-333333333333', reviewed_at: '2026-11-18T01:02:03+00:00' }
  // Catches: a refused link silently losing the post's earlier classification (the link replaced its recon row and the undo did not put it back).
  it('a refused closed-store link passes prior_recon to the undo', async () => {
    mocks.priorRecon = PRIOR
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(unlinkCalls()).toHaveLength(1)
    expect(unlinkCalls()[0].args).toMatchObject({ p_detachment_id: DET, p_store_id: STORE, p_expected_updated_at: '2026-11-17T01:02:03.456789+00:00', p_restore_recon: PRIOR })
    expect(rpcCalls(mocks.admin as ReturnType<typeof makeFakeAdmin>).map((c) => c.fn).filter((fn) => /classif/.test(fn))).toEqual([])
  })

  it('an undo of a link that replaced no recon row sends no p_restore_recon', async () => {
    mocks.priorRecon = null
    mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])
    await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(unlinkCalls()).toHaveLength(1)
    expect(unlinkCalls()[0].args).not.toHaveProperty('p_restore_recon')
  })

  // Catches: a kept link on a post whose recon row the link replaced skipping its send re-check.
  it('a kept link on a previously classified post still re-checks the sends', async () => {
    mocks.priorRecon = PRIOR
    mocks.storeReadFailsAt = 2
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toMatchObject({ linkKept: true })
    expect(invalidateCalls().map((c) => c.args.p_reason)).toEqual(['store_linked'])
  })

  it('the recheck passing leaves the link alone', async () => {
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toMatchObject({ ok: true })
    expect(mocks.days).toHaveBeenCalledTimes(2)
    expect(unlinkCalls()).toHaveLength(0)
  })

  it('an open store is linked without reading any UIR', async () => {
    mocks.closedAt = null
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toMatchObject({ ok: true })
    expect(mocks.days).not.toHaveBeenCalled()
  })
})

// Deadlock (40P01) on the compensating unlink of a refused closed-store link (#2529). The undo carries the link's token, so a rerun can only act on
// this call's own link.
describe('closed-store undo and a deadlock on the unlink', () => {
  const stale = () => mocks.days.mockResolvedValueOnce(['2026-10-01']).mockResolvedValueOnce(['2026-10-01', '2026-11-14'])

  // Failure caught: a deadlock victim in the compensation leaves a refused link in place ("link kept") although a rerun would have undone it.
  it('one 40P01 is rerun with the same token; the second answer ok gives the plain refusal and no link-kept notice', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    stale()
    mocks.unlinkDeadlocks = 1
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toMatchObject({ error: expect.stringMatching(/closed before .* held reports/) })
    expect(res).not.toHaveProperty('linkKept')
    expect(unlinkCalls()).toHaveLength(2)
    expect(unlinkCalls()[1].args).toEqual(unlinkCalls()[0].args)
    expect(unlinkCalls()[1].args).toHaveProperty('p_expected_updated_at', '2026-11-17T01:02:03.456789+00:00')
    log.mockRestore()
  })

  // Failure caught: a second deadlock treated as "undone" (the link stays but the operator is told it is gone) or skipping the send re-check of a kept link.
  it('two 40P01 stop after two calls: the link is kept, the operator is told, and the send invalidation still runs', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    stale()
    mocks.unlinkDeadlocks = 2
    const res = await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
    expect(res).toEqual({ error: expect.stringMatching(/was linked, but .* could not be checked/), linkKept: true })
    expect(unlinkCalls()).toHaveLength(2)
    expect(invalidateCalls().map((c) => c.args.p_reason)).toEqual(['store_linked'])
    expect(JSON.stringify(log.mock.calls)).not.toContain('deadlock detected')
    log.mockRestore()
  })
})
