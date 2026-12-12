import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const rpc = vi.fn()
const selectChain = { data: null as unknown, error: null as unknown }
const updateChain = { data: null as unknown, error: null as unknown }
type Filter = [string, string, unknown]
const calls: { table?: string; selectFilters: Filter[]; updateFilters: Filter[]; update?: unknown } = { selectFilters: [], updateFilters: [] }

function chain(result: { data: unknown; error: unknown }, sink: Filter[]) {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'lt']) {
    c[m] = (...a: unknown[]) => { if (m === 'eq' || m === 'lt' || m === 'is') sink.push([m, String(a[0]), a[1]]); return c }
  }
  c.maybeSingle = async () => result
  c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res)
  return c
}
vi.mock('@/lib/sharing/mint-share-token', () => ({ mintShareToken: () => 'minted-token' }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc,
    from: (t: string) => {
      calls.table = t
      return {
        select: () => chain(selectChain, calls.selectFilters),
        update: (u: unknown) => { calls.update = u; return chain(updateChain, calls.updateFilters) },
      }
    },
  }),
}))

import { issueShareToken, extendShareToken } from './share-token-ops'

afterEach(() => { vi.restoreAllMocks() })

beforeEach(() => {
  rpc.mockReset(); calls.selectFilters = []; calls.updateFilters = []; calls.update = undefined; calls.table = undefined
  selectChain.data = null; selectChain.error = null; updateChain.data = null; updateChain.error = null
})

describe('issueShareToken', () => {
  it('create: calls the RPC with a freshly minted token and no replace token', async () => {
    rpc.mockResolvedValue({ data: [{ out_token: 'minted-token', out_expires_at: '2026-10-12T15:59:59Z', out_last_seen_at: null, out_minted: true }], error: null })
    const r = await issueShareToken({ scope: 'ci', resourceId: 'c1' }, { expiresAt: '2026-10-12T15:59:59Z', createdBy: 'u1', replaceToken: null })
    expect(rpc).toHaveBeenCalledWith('issue_share_token', {
      p_scope: 'ci', p_resource_kind: null, p_resource_id: 'c1', p_token: 'minted-token',
      p_expires_at: '2026-10-12T15:59:59Z', p_created_by: 'u1', p_replace_token: null,
    })
    expect(r).toEqual({ ok: true, data: { token: 'minted-token', expiresAt: '2026-10-12T15:59:59Z', lastSeenAt: null, minted: true } })
  })
  it('ensure path reuses or mints via RPC (reuse returns the existing token and its last_seen_at)', async () => {
    rpc.mockResolvedValue({ data: [{ out_token: 'live', out_expires_at: '2026-10-20T00:00:00Z', out_last_seen_at: '2026-10-06T01:00:00Z', out_minted: false }], error: null })
    const r = await issueShareToken({ scope: 'ci', resourceId: 'c1' }, { expiresAt: 'x', createdBy: null, replaceToken: null })
    expect(r).toEqual({ ok: true, data: { token: 'live', expiresAt: '2026-10-20T00:00:00Z', lastSeenAt: '2026-10-06T01:00:00Z', minted: false } })
  })
  it('regenerate passes the shown token as p_replace_token, and the inspection kind', async () => {
    rpc.mockResolvedValue({ data: [{ out_token: 't', out_expires_at: 'e', out_last_seen_at: null, out_minted: true }], error: null })
    await issueShareToken({ scope: 'inspection', resourceId: 'i1', resourceKind: 'sp' }, { expiresAt: 'e', createdBy: null, replaceToken: 'shown' })
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_scope: 'inspection', p_resource_kind: 'sp', p_replace_token: 'shown' })
  })
  it('returns a short error when the RPC fails, and logs it with its tag', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const r = await issueShareToken({ scope: 'uir', resourceId: 'u' }, { expiresAt: 'e', createdBy: null, replaceToken: null })
    expect(r).toEqual({ ok: false, error: 'Could not create the share link — try again.' })
    expect(errSpy).toHaveBeenCalledWith('[share-token] issue failed', { scope: 'uir', error: expect.objectContaining({ message: 'boom' }) })
  })
  it('returns the short error when the RPC returns no row, and logs it', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpc.mockResolvedValue({ data: [], error: null })
    const r = await issueShareToken({ scope: 'uir', resourceId: 'u' }, { expiresAt: 'e', createdBy: null, replaceToken: null })
    expect(r).toEqual({ ok: false, error: 'Could not create the share link — try again.' })
    expect(errSpy).toHaveBeenCalledWith('[share-token] issue returned no row', { scope: 'uir' })
  })
})

describe('extendShareToken', () => {
  it('is a conditional update: only a live token whose expiry is earlier', async () => {
    selectChain.data = { token: 'tok', expires_at: '2026-10-10T00:00:00Z' }
    updateChain.data = [{ token: 'tok', expires_at: '2026-10-20T00:00:00Z' }]
    const r = await extendShareToken({ scope: 'ci', resourceId: 'c1' }, '2026-10-20T00:00:00Z')
    expect(calls.update).toEqual({ expires_at: '2026-10-20T00:00:00Z' })
    expect(calls.selectFilters).toEqual(expect.arrayContaining([['eq', 'critical_incident_id', 'c1'], ['is', 'revoked_at', null]]))
    expect(calls.updateFilters).toEqual(expect.arrayContaining([
      ['eq', 'token', 'tok'], ['is', 'revoked_at', null], ['lt', 'expires_at', '2026-10-20T00:00:00Z'],
    ]))
    expect(r).toEqual({ ok: true, data: { token: 'tok', oldExpiresAt: '2026-10-10T00:00:00Z', expiresAt: '2026-10-20T00:00:00Z' } })
  })
  it('inspection extend filters on kind and id', async () => {
    selectChain.data = { token: 'tok', expires_at: '2026-10-10T00:00:00Z' }
    updateChain.data = [{ token: 'tok', expires_at: '2026-10-20T00:00:00Z' }]
    await extendShareToken({ scope: 'inspection', resourceId: 'i1', resourceKind: 'det' }, '2026-10-20T00:00:00Z')
    expect(calls.selectFilters).toEqual(expect.arrayContaining([['eq', 'resource_kind', 'det'], ['eq', 'resource_id', 'i1']]))
  })
  it('inspection extend without a kind returns create-first and does not query', async () => {
    const r = await extendShareToken({ scope: 'inspection', resourceId: 'i1' }, '2026-10-20T00:00:00Z')
    expect(r).toEqual({ ok: false, error: 'No live share link to extend. Create one first.' })
    expect(calls.table).toBeUndefined()
  })
  it('a failed lookup is a try-again error, not "create one first"', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    selectChain.error = { message: 'db down' }
    const r = await extendShareToken({ scope: 'ci', resourceId: 'c1' }, '2026-10-20T00:00:00Z')
    expect(r).toEqual({ ok: false, error: 'Could not extend the share link — try again.' })
    expect(calls.update).toBeUndefined()
    expect(spy).toHaveBeenCalledWith('[share-token] extend lookup failed', { scope: 'ci', error: expect.objectContaining({ message: 'db down' }) })
  })
  it('a failed update is a try-again error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    selectChain.data = { token: 'tok', expires_at: '2026-10-10T00:00:00Z' }
    updateChain.error = { message: 'boom' }
    const r = await extendShareToken({ scope: 'ci', resourceId: 'c1' }, '2026-10-20T00:00:00Z')
    expect(r).toEqual({ ok: false, error: 'Could not extend the share link — try again.' })
    expect(spy).toHaveBeenCalledWith('[share-token] extend failed', { scope: 'ci', error: expect.objectContaining({ message: 'boom' }) })
  })
  it('no live token → create-first error', async () => {
    selectChain.data = null
    expect(await extendShareToken({ scope: 'uir', resourceId: 'u' }, 'x')).toEqual({ ok: false, error: 'No live share link to extend. Create one first.' })
  })
  it('a concurrent longer extension wins: zero rows updated → later-date error', async () => {
    selectChain.data = { token: 'tok', expires_at: '2026-10-10T00:00:00Z' }
    updateChain.data = []
    expect(await extendShareToken({ scope: 'ci', resourceId: 'c1' }, '2026-10-15T00:00:00Z'))
      .toEqual({ ok: false, error: 'Pick a date later than the current expiry.' })
  })
})
