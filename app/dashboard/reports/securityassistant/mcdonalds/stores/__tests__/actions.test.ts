import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// updateMcdoStore (the Stores edit): ONE database call (mcdo_save_store, migration 20261127100000) does the whole save: fields, link keep / link /
// unlink, the agency default, the detachment copy and the recon row, in one transaction. The action validates, maps the input to p_link and the
// result to a fixed user text; it makes no table write of its own.
const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  tableCalls: [] as string[],
  roles: ['supervisor'] as string[],
  audit: vi.fn(async (..._a: unknown[]) => {}),
  revalidate: vi.fn(),
  fresh: { agency: 'Eaglewatch', detachment_id: 'd1d1d1d1-0000-4000-8000-000000000001' } as { agency: string | null; detachment_id: string | null },
}))

vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: (...a: unknown[]) => h.audit(...a) }))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<object>()), requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) c[m] = () => c
      c.single = async () => ({ data: { status: 'active', roles: h.roles } })
      return c
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    // the held-send re-check (invalidate_mcdo_sends, covered in actions.invalidate.test.ts) is not the save under test
    rpc: (...a: unknown[]) => (a[0] === 'invalidate_mcdo_sends' ? Promise.resolve({ data: 0, error: null }) : h.rpc(...a)),
    // the only table read left is the persisted-row read-back
    from: (table: string) => {
      h.tableCalls.push(table)
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) c[m] = () => c
      c.single = async () => ({ data: h.fresh, error: null })
      return c
    },
  }),
}))

import { updateMcdoStore } from '../actions'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'

const STORE = '51515151-0000-4000-8000-000000000001'
const DET = 'd1d1d1d1-0000-4000-8000-000000000001'
const PATH = '/dashboard/reports/securityassistant/mcdonalds/stores'
const ok = (over: Record<string, unknown> = {}) => ({ status: 'ok', agency: 'Eaglewatch', detachment_id: DET, prior_detachment_id: null, agency_changed: false, ...over })
const rpcResult = (data: unknown, error: unknown = null) => h.rpc.mockResolvedValue({ data, error })

beforeEach(() => {
  h.rpc.mockReset(); h.tableCalls.length = 0; h.audit.mockClear(); h.revalidate.mockClear()
  h.roles = ['supervisor']
  h.fresh = { agency: 'Eaglewatch', detachment_id: DET }
  rpcResult(ok())
})
afterEach(() => { vi.restoreAllMocks() })

describe('updateMcdoStore: one mcdo_save_store call', () => {
  it('calls mcdo_save_store once with p_link keep / link / unlink', async () => {
    await updateMcdoStore({ id: STORE, patch: { region: ' NCR ' } })
    await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })
    await updateMcdoStore({ id: STORE, patch: {}, detachmentId: null, expectedDetachmentId: DET })
    expect(h.rpc).toHaveBeenCalledTimes(3)
    const links = h.rpc.mock.calls.map((c) => [c[0], (c[1] as Record<string, unknown>).p_link, (c[1] as Record<string, unknown>).p_detachment_id])
    expect(links).toEqual([['mcdo_save_store', 'keep', null], ['mcdo_save_store', 'link', DET], ['mcdo_save_store', 'unlink', null]])
    expect(h.rpc.mock.calls[0][1]).toEqual({ p_store_id: STORE, p_client_id: MCDO_CLIENT_ID, p_fields: { region: 'NCR' }, p_link: 'keep', p_detachment_id: null, p_editor: 'u1' })
    // a link or unlink also says which post the editor saw; a fields-only save keeps the 6-name call (the previous database signature)
    expect(h.rpc.mock.calls[1][1]).toMatchObject({ p_link: 'link', p_expected_detachment_id: null, p_check_expected: true })
    expect(h.rpc.mock.calls[2][1]).toMatchObject({ p_link: 'unlink', p_expected_detachment_id: DET, p_check_expected: true })
  })

  it('sends blanks as null and ignores keys outside the editable list', async () => {
    await updateMcdoStore({ id: STORE, patch: { pc: '  ', store_code: 'HACK' } as never })
    expect((h.rpc.mock.calls[0][1] as Record<string, unknown>).p_fields).toEqual({ pc: null })
  })

  it('makes no table write of its own (only the read-back reads)', async () => {
    await updateMcdoStore({ id: STORE, patch: {}, detachmentId: null, expectedDetachmentId: DET })
    expect(h.tableCalls).toEqual(['mcdo_stores'])
  })

  it('link refused when detachment_taken shows the holder', async () => {
    rpcResult({ status: 'detachment_taken', taken_by_code: 'C-9', taken_by_name: 'Nine' })
    const res = await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })
    expect(res).toEqual({ error: 'That detachment is already linked to store C-9 Nine. Unlink it there first, or use Reconcile.' })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('detachment_taken with null taken_by shows the reload text', async () => {
    rpcResult({ status: 'detachment_taken', taken_by_code: null, taken_by_name: null })
    const res = await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })
    expect(res).toEqual({ error: 'That detachment was just linked to another store. Reload the page and try again.' })
  })

  it('not_mcdo shows the not-McDonald’s text', async () => {
    rpcResult({ status: 'not_mcdo' })
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })).toEqual({ error: 'That detachment is not a McDonald’s detachment.' })
  })

  it('a non-uuid detachment id is the not-McDonald’s text and never reaches the database', async () => {
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: 'nope' })).toEqual({ error: 'That detachment is not a McDonald’s detachment.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a non-string detachment id (5, {}, true) is refused the same way and never reaches the database', async () => {
    for (const bad of [5, {}, true]) {
      expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: bad as unknown as string })).toEqual({ error: 'That detachment is not a McDonald’s detachment.' })
    }
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('classified (a franchise post) shows the change-it-on-Reconcile text and writes no audit event', async () => {
    rpcResult({ status: 'classified' })
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })).toEqual({
      error: 'That post is marked franchise, so it cannot be linked to a store from here. Change its classification on Reconcile first.',
    })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('store_not_found shows the reload text', async () => {
    rpcResult({ status: 'store_not_found' })
    expect(await updateMcdoStore({ id: STORE, patch: { region: 'X' } })).toEqual({ error: 'That store no longer exists. Reload the page.' })
  })

  // Failure caught: the later of two link saves is answered ok (or the generic retry text) and the operator never learns the first editor's link is what the store has now.
  it('changed shows the reload text, writes no audit and revalidates nothing', async () => {
    rpcResult({ status: 'changed', detachment_id: DET })
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: null, expectedDetachmentId: null })).toEqual({
      error: 'Someone changed this store’s link a moment ago. Reload the page to see it, then try again.',
    })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  // Failure caught: a link or unlink sent without the post the editor saw would reach the database as an unchecked save and replace another editor's link.
  it('a link or unlink without a valid expected post is refused before any database call', async () => {
    for (const bad of [undefined, 'nope', 5]) {
      expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: bad as never })).toEqual({ error: 'Reload the page and try again.' })
      expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: null, expectedDetachmentId: bad as never })).toEqual({ error: 'Reload the page and try again.' })
    }
    expect(h.rpc).not.toHaveBeenCalled()
  })

  // Failure caught: a failed read-back reports the store as unlinked (null) after a save that linked it, and the row shows the wrong link until a reload.
  it('a failed read-back falls back to the detachment and agency the save answered', async () => {
    h.fresh = null as never
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })).toEqual({
      ok: true, data: { agency: 'Eaglewatch', detachment_id: DET, detachment_name: null, sa_name: null },
    })
  })

  it('an rpc error shows the retry text and logs only code and status', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcResult(null, { code: '55P03', message: 'contains personal text' })
    expect(await updateMcdoStore({ id: STORE, patch: { region: 'X' } })).toEqual({ error: 'Could not save changes. Please try again.' })
    expect(log).toHaveBeenCalledTimes(1)
    const ctx = log.mock.calls[0][1] as Record<string, unknown>
    expect(Object.keys(ctx).sort()).toEqual(['code', 'status'])
    expect(ctx.code).toBe('55P03')
    expect(JSON.stringify(log.mock.calls)).not.toContain('personal text')
  })

  it('an unknown status is the retry text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcResult({ status: 'bad_input' })
    expect(await updateMcdoStore({ id: STORE, patch: { region: 'X' } })).toEqual({ error: 'Could not save changes. Please try again.' })
  })

  it('audit changed includes agency when agency_changed, and detachment_id on a link change', async () => {
    rpcResult(ok({ agency_changed: true }))
    await updateMcdoStore({ id: STORE, patch: { region: 'X' }, detachmentId: DET, expectedDetachmentId: null })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect((h.audit.mock.calls[0][0] as { metadata: { changed: string[] } }).metadata.changed).toEqual(['region', 'detachment_id', 'agency'])
  })

  it('link to own current detachment is a no-op link: no detachment_id, no agency in the audit', async () => {
    rpcResult(ok({ prior_detachment_id: DET, agency_changed: false }))
    await updateMcdoStore({ id: STORE, patch: { region: 'X' }, detachmentId: DET, expectedDetachmentId: null })
    expect((h.audit.mock.calls[0][0] as { metadata: { changed: string[] } }).metadata.changed).toEqual(['region'])
  })

  it('revalidates the Stores AND Reconcile paths once each', async () => {
    await updateMcdoStore({ id: STORE, patch: { region: 'X' }, detachmentId: DET, expectedDetachmentId: null })
    expect(h.revalidate.mock.calls.map((c) => c[0])).toEqual([PATH, `${PATH}/reconcile`])
  })

  it('returns the persisted agency and detachment from the read-back', async () => {
    h.fresh = { agency: null, detachment_id: null }
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: null, expectedDetachmentId: DET })).toEqual({
      ok: true, data: { agency: null, detachment_id: null, detachment_name: null, sa_name: null },
    })
  })
})

describe('updateMcdoStore: deadlock retry (40P01)', () => {
  const DEAD = { data: null, error: { code: '40P01', message: 'deadlock detected' } }

  // Failure caught: a store save that Postgres picked as the deadlock victim shows the operator an error although the whole call was rolled back and a rerun passes.
  it('a first 40P01 is rerun once; the second answer ok saves normally with exactly one audit event', async () => {
    h.rpc.mockReset()
    h.rpc.mockResolvedValueOnce(DEAD).mockResolvedValueOnce({ data: ok(), error: null })
    const res = await updateMcdoStore({ id: STORE, patch: { region: 'X' } })
    expect(res).toMatchObject({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(h.audit).toHaveBeenCalledTimes(1)
  })

  // Failure caught: a persistent deadlock shows the generic "try again" (no hint that someone else changed the same posts), or audits a save that never happened.
  it('two 40P01 in a row show the same-moment text, write no audit and no revalidate, and keep the allowlisted log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockReset()
    h.rpc.mockResolvedValue(DEAD)
    expect(await updateMcdoStore({ id: STORE, patch: { region: 'X' } })).toEqual({ error: 'Someone saved this store at the same moment. Reload and try again.' })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
    expect(Object.keys(log.mock.calls[0][1] as Record<string, unknown>).sort()).toEqual(['code', 'status'])
    expect(JSON.stringify(log.mock.calls)).not.toContain('deadlock detected')
  })

  // Failure caught: a link or unlink that Postgres picked as the deadlock victim shows an error although the whole call rolled back and a rerun passes. The rerun carries the SAME
  // expectation, so another editor's commit in between makes it answer 'changed' instead of being overwritten.
  it('a link and an unlink are rerun once after a 40P01 with the same expected post', async () => {
    for (const [detachmentId, expected] of [[DET, null], [null, DET]] as const) {
      h.rpc.mockReset()
      h.rpc.mockResolvedValueOnce(DEAD).mockResolvedValueOnce({ data: ok(), error: null })
      expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId, expectedDetachmentId: expected })).toMatchObject({ ok: true })
      expect(h.rpc).toHaveBeenCalledTimes(2)
      expect(h.rpc.mock.calls[1][1]).toEqual(h.rpc.mock.calls[0][1])
      expect(h.rpc.mock.calls[1][1]).toMatchObject({ p_expected_detachment_id: expected, p_check_expected: true })
    }
  })

  // Failure caught: the rerun overwrites the link another editor committed in between (the database answers changed to it) and the operator is told it saved.
  it('a rerun that meets another editor\'s link answers the reload text, with no audit', async () => {
    h.rpc.mockReset()
    h.rpc.mockResolvedValueOnce(DEAD).mockResolvedValueOnce({ data: { status: 'changed', detachment_id: DET }, error: null })
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: null, expectedDetachmentId: null })).toEqual({
      error: 'Someone changed this store’s link a moment ago. Reload the page to see it, then try again.',
    })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(h.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a persistent deadlock of a link save shows the generic text or audits a link that never happened.
  it('two 40P01 on a link show the same-moment text and write no audit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockReset()
    h.rpc.mockResolvedValue(DEAD)
    expect(await updateMcdoStore({ id: STORE, patch: {}, detachmentId: DET, expectedDetachmentId: null })).toEqual({ error: 'Someone saved this store at the same moment. Reload and try again.' })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(h.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a retry on any other code (a lock timeout means the post is busy, not rolled back by a deadlock): one call, the generic text.
  it('a 55P03 is not retried: one call and the generic retry text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcResult(null, { code: '55P03' })
    expect(await updateMcdoStore({ id: STORE, patch: { region: 'X' } })).toEqual({ error: 'Could not save changes. Please try again.' })
    expect(h.rpc).toHaveBeenCalledTimes(1)
  })
})

describe('updateMcdoStore: validation still refuses before any database call', () => {
  it('rejects an invalid email', async () => {
    expect(await updateMcdoStore({ id: STORE, patch: { om_email: 'nope' } })).toEqual({ error: 'Invalid email in om email.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('rejects a blank store name', async () => {
    expect(await updateMcdoStore({ id: STORE, patch: { store_name: '   ' } })).toEqual({ error: 'Store name is required.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('rejects nothing to update', async () => {
    expect(await updateMcdoStore({ id: STORE, patch: {} })).toEqual({ error: 'Nothing to update.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('rejects a non-editor role', async () => {
    h.roles = ['guard']
    expect(await updateMcdoStore({ id: STORE, patch: { region: 'X' } })).toEqual({ error: 'You do not have permission to edit stores.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('rejects a non-uuid store id', async () => {
    expect(await updateMcdoStore({ id: 'nope', patch: { region: 'X' } })).toEqual({ error: 'That store no longer exists. Reload the page.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
})
