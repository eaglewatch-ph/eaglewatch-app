import { describe, it, expect, vi, beforeEach } from 'vitest'

// Server actions of the Reconcile page, against a scripted Supabase stand-in (same shape as the import actions'
// tests): link is one atomic database call (mcdo_link_store), unlink and Undo are one atomic call each (mcdo_unlink_store, pair mode);
// bulk confirm never links a closed store.
type Call = { table: string; op: 'select' | 'insert' | 'update' | 'delete' | 'upsert'; payload?: unknown; filters: [string, unknown, unknown][]; single?: boolean }
const h = vi.hoisted(() => ({
  calls: [] as { table: string; op: string; payload?: unknown; filters: [string, unknown, unknown][] }[],
  handler: null as null | ((c: { table: string; op: string; payload?: unknown; filters: [string, unknown, unknown][]; single?: boolean }) => unknown),
  roles: ['admin'] as string[],
  sectionOk: true,
  allStores: [] as unknown[],
  audit: vi.fn(async (..._a: unknown[]) => {}),
  revalidate: vi.fn(),
  rpc: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: (...a: unknown[]) => h.audit(...a) }))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({
  ...(await orig<object>()),
  requireSectionEdit: async (section: string) => {
    h.calls.push({ table: `section:${section}`, op: 'select', filters: [] })
    return h.sectionOk ? { ok: true } : { ok: false, error: 'Read-only classification.' }
  },
}))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
// The McDo-send re-check after a link change (its own RPC) is covered by actions.invalidate.test.ts; stubbed here so these tests
// keep asserting the one atomic link/unlink call.
vi.mock('@/lib/mcdo-stores/mcdo-sends', () => ({ invalidateMcdoSendsForDetachments: async () => undefined }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => h.allStores }))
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
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => builder(table), rpc: (...a: unknown[]) => h.rpc(...a) }) }))

function builder(table: string) {
  const call: Call = { table, op: 'select', filters: [] }
  const b: Record<string, unknown> = {}
  const chain = (m: string) => (...a: unknown[]) => {
    if (m === 'insert' || m === 'update' || m === 'delete' || m === 'upsert') { call.op = m; call.payload = a[0] }
    if (m === 'eq' || m === 'neq' || m === 'in' || m === 'is') call.filters.push([m, a[0], a[1]])
    if (m === 'single' || m === 'maybeSingle') call.single = true
    return b
  }
  for (const m of ['select', 'insert', 'update', 'delete', 'upsert', 'eq', 'neq', 'in', 'is', 'limit', 'single', 'maybeSingle']) b[m] = chain(m)
  b.then = (resolve: (v: unknown) => void) => { h.calls.push(call); resolve(h.handler!(call)) }
  return b
}

import { linkDetachmentToStore, unlinkStorePair, undoLink, bulkConfirmHighConfidence, classifyDetachment, changeClassification, editRovingStore, bulkUndoLinks } from '../actions'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'

const DET = 'd1d1d1d1-0000-4000-8000-000000000001'
const CLOSED = '51515151-0000-4000-8000-0000000000c1'
const OPEN = '51515151-0000-4000-8000-0000000000a1'
const STORE = '51515151-0000-4000-8000-000000000001'
const writes = () => h.calls.filter((c) => c.op === 'update' || c.op === 'insert' || c.op === 'delete' || c.op === 'upsert')

// The unlink actions make exactly one RPC call and no table write of their own. `rpcWorld` scripts what the database function answers.
const rpcOk = { status: 'ok', store_id: STORE, store_code: 'C-1' }
const rpcWorld = (res: { data?: unknown; error?: unknown }) => h.rpc.mockResolvedValue({ data: res.data ?? null, error: res.error ?? null })
const REFUSED = 'That store is no longer linked to this detachment, so nothing was changed. Reload the page to see the current links.'
const RETRY = 'Could not unlink the store. Please try again.'
const UNDO_REFUSED = 'Undo did nothing: someone else changed this link since. Reload the page to see the current link.'
const BAD_ID = 'Could not unlink the store: the request was incomplete. Reload the page and try again.'

beforeEach(() => {
  h.calls.length = 0
  h.roles = ['admin']
  h.sectionOk = true
  h.allStores = []
  h.audit.mockClear()
  h.revalidate.mockClear()
  h.rpc.mockReset()
  h.handler = () => ({ data: [], error: null })
})

describe('unlinkStorePair', () => {
  it('makes one atomic RPC call for exactly that pair, with no table write of its own, then audits with the store id and revalidates', async () => {
    rpcWorld({ data: rpcOk })
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('mcdo_unlink_store', { p_detachment_id: DET, p_client_id: MCDO_CLIENT_ID, p_store_id: STORE })
    expect(writes()).toHaveLength(0)
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mcdo_recon.unlink', resourceType: 'detachment', resourceId: DET, metadata: { storeId: STORE },
    }))
    expect(h.revalidate).toHaveBeenCalled()
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['not a uuid', 'not-a-uuid'],
  ])('rejects a %s storeId before the RPC (it would otherwise fall into detachment mode), with no audit and no revalidate', async (_n, storeId) => {
    rpcWorld({ data: rpcOk })
    expect(await unlinkStorePair({ detachmentId: DET, storeId: storeId as unknown as string })).toEqual({ error: BAD_ID })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each([['null', null], ['undefined', undefined], ['not a uuid', 'd1']])('rejects a %s detachmentId before the RPC', async (_n, detachmentId) => {
    rpcWorld({ data: rpcOk })
    expect(await unlinkStorePair({ detachmentId: detachmentId as unknown as string, storeId: STORE })).toEqual({ error: BAD_ID })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('never returns a partial-cleanup warning: the cleanup is all-or-nothing in the database', async () => {
    rpcWorld({ data: rpcOk })
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).not.toHaveProperty('warning')
  })

  it('refuses a detachment that is not McDonald’s, with no audit and no revalidate', async () => {
    rpcWorld({ data: { status: 'not_mcdo' } })
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Not a McDonald’s detachment.' })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('refuses a store that is no longer linked to this detachment (moved, unlinked or unknown), with no audit and no revalidate', async () => {
    rpcWorld({ data: { status: 'not_linked' } })
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).toEqual({ error: REFUSED })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['an RPC error', { error: { message: 'relation "x" violates something internal' } }],
    ['an empty answer', {}],
    ['an unreadable answer', { data: { nope: true } }],
    ['an unknown status', { data: { status: 'something_else' } }],
  ])('shows the fixed retry text, never database text, on %s (no audit)', async (_n, res) => {
    rpcWorld(res)
    const out = await unlinkStorePair({ detachmentId: DET, storeId: STORE })
    expect(out).toEqual({ error: RETRY })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['a missing function', { error: { code: 'PGRST202', message: 'Could not find the function public.mcdo_unlink_store' } }, { code: 'PGRST202', status: undefined }],
    ['a lock timeout', { error: { code: '55P03', message: 'canceling statement due to lock timeout' } }, { code: '55P03', status: undefined }],
    ['an empty answer', {}, { code: undefined, status: undefined }],
    ['an unknown status', { data: { status: 'something_else' } }, { code: undefined, status: 'something_else' }],
  ])('logs a failed RPC (%s) once with the constant message and only code/status, never the error text', async (_n, res, expected) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      rpcWorld(res)
      await unlinkStorePair({ detachmentId: DET, storeId: STORE })
      expect(spy).toHaveBeenCalledTimes(1)
      const [msg, ...rest] = spy.mock.calls[0]
      expect(msg).toBe('[mcdo-recon] mcdo_unlink_store failed')
      expect(rest).toHaveLength(1)
      expect(Object.keys(rest[0] as object).sort()).toEqual(['code', 'status'])
      expect(rest[0]).toEqual(expected)
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(/Could not find|canceling statement/)
    } finally {
      spy.mockRestore()
    }
  })

  it('logs nothing on success or on an expected refusal (not_mcdo, not_linked)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const status of ['ok', 'not_mcdo', 'not_linked']) {
        rpcWorld({ data: { status, store_id: STORE, store_code: 'C-1' } })
        await unlinkStorePair({ detachmentId: DET, storeId: STORE })
        await undoLink({ detachmentId: DET, storeId: STORE })
      }
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('still requires an editor (admin or supervisor) and the reports-sa section edit gate: a denial makes no RPC call', async () => {
    rpcWorld({ data: rpcOk })
    h.roles = ['sa']
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'You do not have permission to reconcile stores.' })
    expect(h.rpc).not.toHaveBeenCalled()
    h.roles = ['supervisor']
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).toEqual({ ok: true })
    expect(h.calls.some((c) => c.table === 'section:reports-sa')).toBe(true)
    expect(h.rpc).toHaveBeenCalledTimes(1)
    h.calls.length = 0
    h.sectionOk = false
    expect(await unlinkStorePair({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Read-only classification.' })
    expect(h.rpc).toHaveBeenCalledTimes(1) // only the supervisor run above
    expect(h.audit).toHaveBeenCalledTimes(1) // only the supervisor run above
  })
})

describe('undoLink (the Undo of a link, bound to that link)', () => {
  it('makes one atomic RPC call in PAIR mode for exactly the link it made, audits it as an undo with the store id, and revalidates', async () => {
    rpcWorld({ data: rpcOk })
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('mcdo_unlink_store', { p_detachment_id: DET, p_client_id: MCDO_CLIENT_ID, p_store_id: STORE })
    expect(writes()).toHaveLength(0)
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mcdo_recon.unlink', resourceType: 'detachment', resourceId: DET, metadata: { storeId: STORE, undo: true },
    }))
    expect(h.revalidate).toHaveBeenCalled()
  })

  it.each([['null', null], ['undefined', undefined], ['an empty string', ''], ['not a uuid', 'nope']])(
    'rejects a %s storeId before the RPC: it must never fall into detachment mode', async (_n, storeId) => {
      rpcWorld({ data: rpcOk })
      expect(await undoLink({ detachmentId: DET, storeId: storeId as unknown as string })).toEqual({ error: BAD_ID })
      expect(h.rpc).not.toHaveBeenCalled()
      expect(h.audit).not.toHaveBeenCalled()
      expect(h.revalidate).not.toHaveBeenCalled()
    })

  it.each([['null', null], ['undefined', undefined], ['not a uuid', 'd1']])('rejects a %s detachmentId before the RPC', async (_n, detachmentId) => {
    rpcWorld({ data: rpcOk })
    expect(await undoLink({ detachmentId: detachmentId as unknown as string, storeId: STORE })).toEqual({ error: BAD_ID })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('REFUSES (error, not ok) when the store is no longer linked to this detachment: someone else changed it, nothing is audited or revalidated', async () => {
    rpcWorld({ data: { status: 'not_linked' } })
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ error: UNDO_REFUSED })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('refuses a detachment that is not McDonald’s (no audit, no revalidate)', async () => {
    rpcWorld({ data: { status: 'not_mcdo' } })
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Not a McDonald’s detachment.' })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('an unknown status or an RPC error is the fixed retry text, never database text (no audit, no revalidate)', async () => {
    rpcWorld({ data: { status: 'something_else' } })
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ error: RETRY })
    rpcWorld({ error: { message: 'deadlock detected' } })
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ error: RETRY })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('a denial (not an editor, or a read-only section) makes no RPC call', async () => {
    rpcWorld({ data: rpcOk })
    h.roles = ['sa']
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'You do not have permission to reconcile stores.' })
    h.roles = ['admin']
    h.sectionOk = false
    expect(await undoLink({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Read-only classification.' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('the plain Unlink keeps its own refusal text and its audit has no undo flag', async () => {
    rpcWorld({ data: rpcOk })
    await unlinkStorePair({ detachmentId: DET, storeId: STORE })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { storeId: STORE } }))
  })
})

describe('linkDetachmentToStore (one atomic RPC)', () => {
  const linkOk = { status: 'ok', store_id: STORE, store_code: 'C-1' }
  const LINK_RETRY = 'Could not link the store. Please try again.'

  // The import page's Done panel offers posts of ANY classification (no recon filter). Failure caught: its link sends p_expect_unclassified true, so a no_store_found
  // post whose store just arrived is refused with "classified by someone else" and can never be linked from the panel (the reload advice is wrong too).
  it('a caller that states expectUnclassified: false (the import Done panel) sends false to the database', async () => {
    rpcWorld({ data: linkOk })
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE, expectUnclassified: false })).toMatchObject({ ok: true })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_link_store', { p_detachment_id: DET, p_client_id: MCDO_CLIENT_ID, p_store_id: STORE, p_expect_unclassified: false })
  })

  // Failure caught: the import Done panel (expectUnclassified: false) shows "classified by someone else. Reload..." for a franchise post the database refused, which
  // sends the operator in a circle (the reload offers the same suggestion again).
  it('a franchise refusal on the import path (expectUnclassified: false) says the post is franchise, not "someone else"', async () => {
    rpcWorld({ data: { status: 'classified' } })
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE, expectUnclassified: false }))
      .toEqual({ error: 'This post is marked franchise, so it is never linked to a McDonald’s store.' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('makes one RPC call with both ids and the McDonald’s client id, no table write of its own, then audits and revalidates', async () => {
    rpcWorld({ data: linkOk })
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ ok: true, data: { storeCode: 'C-1', saName: null } })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('mcdo_link_store', { p_detachment_id: DET, p_client_id: MCDO_CLIENT_ID, p_store_id: STORE, p_expect_unclassified: true })
    // the only table access is the READ of the store's closed_at, before the link and again after it (a closed store has its own rule); no write
    expect(h.calls.filter((c) => c.table !== 'section:reports-sa').map((c) => `${c.table}:${c.op}`)).toEqual(['mcdo_stores:select', 'mcdo_stores:select'])
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mcdo_recon.link', resourceType: 'detachment', resourceId: DET, metadata: { storeId: STORE },
    }))
    expect(h.revalidate).toHaveBeenCalled()
  })

  it.each([
    ['not_mcdo', 'Not a McDonald’s detachment.'],
    ['store_not_found', 'Store not found.'],
    ['store_taken', 'That store is already linked to another detachment.'],
    ['detachment_taken', 'That detachment was just linked to another store. Reload the page and try again.'],
    // Failure caught: a stale queue card's link erasing another operator's franchise decision (the database refuses and changes nothing).
    ['classified', 'This post was classified by someone else. Reload the page and try again.'],
  ])('maps the %s refusal to its message, with no audit and no revalidate, and logs nothing', async (status, msg) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      rpcWorld({ data: { status } })
      expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: msg })
      expect(h.audit).not.toHaveBeenCalled()
      expect(h.revalidate).not.toHaveBeenCalled()
      expect(spy).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  // #2077: the database refuses a link that lost the save-then-link race and may name the store that won (the Stores page's own wording, for Reconcile).
  it.each([
    ['both the code and the name', { taken_by_code: 'C-9', taken_by_name: 'Store 440' }, 'That detachment was just linked to store C-9 Store 440. Reload the page and try again.'],
    ['the code only', { taken_by_code: 'C-9', taken_by_name: null }, 'That detachment was just linked to store C-9. Reload the page and try again.'],
    ['the name only', { taken_by_code: null, taken_by_name: 'Store 440' }, 'That detachment was just linked to store Store 440. Reload the page and try again.'],
    ['empty strings', { taken_by_code: '', taken_by_name: '' }, 'That detachment was just linked to another store. Reload the page and try again.'],
    ['null for both (the holder unlinked again meanwhile)', { taken_by_code: null, taken_by_name: null }, 'That detachment was just linked to another store. Reload the page and try again.'],
    ['no holder fields at all', {}, 'That detachment was just linked to another store. Reload the page and try again.'],
  ])('detachment_taken names the holder from %s, with no audit, no revalidate and no log', async (_n, holder, msg) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      rpcWorld({ data: { status: 'detachment_taken', ...holder } })
      expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: msg })
      expect(h.audit).not.toHaveBeenCalled()
      expect(h.revalidate).not.toHaveBeenCalled()
      expect(spy).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  it.each([['null', null], ['undefined', undefined], ['an empty string', ''], ['not a uuid', 'nope']])('rejects a %s storeId before the RPC', async (_n, storeId) => {
    rpcWorld({ data: linkOk })
    const out = await linkDetachmentToStore({ detachmentId: DET, storeId: storeId as unknown as string })
    expect(out).toHaveProperty('error')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it.each([['null', null], ['undefined', undefined], ['not a uuid', 'd1']])('rejects a %s detachmentId before the RPC', async (_n, detachmentId) => {
    rpcWorld({ data: linkOk })
    const out = await linkDetachmentToStore({ detachmentId: detachmentId as unknown as string, storeId: STORE })
    expect(out).toHaveProperty('error')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it.each([
    ['an RPC error', { error: { message: 'relation "x" violates something internal' } }],
    ['an empty answer', {}],
    ['an unknown status', { data: { status: 'something_else' } }],
    ['ok without a store code', { data: { status: 'ok', store_id: STORE } }],
  ])('shows the fixed retry text, never database text, on %s (no audit, no revalidate)', async (_n, res) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      rpcWorld(res)
      expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: LINK_RETRY })
      expect(h.audit).not.toHaveBeenCalled()
      expect(h.revalidate).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  it.each([
    ['a missing function', { error: { code: 'PGRST202', message: 'Could not find the function public.mcdo_link_store' } }, { code: 'PGRST202', status: undefined }],
    ['a lock timeout', { error: { code: '55P03', message: 'canceling statement due to lock timeout' } }, { code: '55P03', status: undefined }],
    ['an unknown status', { data: { status: 'something_else' } }, { code: undefined, status: 'something_else' }],
  ])('logs a failed RPC (%s) once with the constant message and only code/status, never the error text', async (_n, res, expected) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      rpcWorld(res)
      await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })
      expect(spy).toHaveBeenCalledTimes(1)
      const [msg, ...rest] = spy.mock.calls[0]
      expect(msg).toBe('[mcdo-recon] mcdo_link_store failed')
      expect(rest).toHaveLength(1)
      expect(Object.keys(rest[0] as object).sort()).toEqual(['code', 'status'])
      expect(rest[0]).toEqual(expected)
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(/Could not find|canceling statement/)
    } finally { spy.mockRestore() }
  })

  it('still requires an editor and the reports-sa section edit gate: a denial makes no RPC call', async () => {
    rpcWorld({ data: linkOk })
    h.roles = ['sa']
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'You do not have permission to reconcile stores.' })
    h.roles = ['admin']
    h.sectionOk = false
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Read-only classification.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
})

describe('bulkConfirmHighConfidence', () => {
  const store = (id: string, name: string, closed_at: string | null) =>
    ({ id, store_code: `C-${id}`, store_name: name, region: null, pc: null, agency: null, detachment_id: null, closed_at })
  const NAME = 'McDonalds Ayala Triangle'

  function bulkWorld() {
    h.handler = (c) => {
      if (c.table === 'detachments' && c.op === 'select') return { data: { id: DET, name: NAME, client_id: MCDO_CLIENT_ID, store_code: null }, error: null }
      if (c.table === 'mcdo_stores' && c.op === 'select') return { data: c.single ? { id: OPEN, store_code: 'C-open', detachment_id: null } : [], error: null }
      return { data: [], error: null }
    }
  }

  it('skips a high-confidence pair whose store the ROG chart has closed: nothing is written', async () => {
    h.allStores = [store(CLOSED, NAME, '2026-10-01T00:00:00Z')]
    bulkWorld()
    const res = await bulkConfirmHighConfidence({ pairs: [{ detachmentId: DET, storeId: CLOSED }] })
    expect(res).toMatchObject({ ok: true, data: { linked: 0, linkedPairs: [], skipped: [{ detachmentId: DET, reason: 'store closed' }] } })
    expect(writes().filter((w) => w.table === 'mcdo_stores')).toHaveLength(0)
  })

  it('links the same pair when the store is open (so the skip above is the closed check, not the matcher)', async () => {
    h.allStores = [store(OPEN, NAME, null)]
    bulkWorld()
    rpcWorld({ data: { status: 'ok', store_id: OPEN, store_code: 'C-open' } })
    const res = await bulkConfirmHighConfidence({ pairs: [{ detachmentId: DET, storeId: OPEN }] })
    expect(res).toMatchObject({ ok: true, data: { linked: 1, linkedPairs: [{ detachmentId: DET, storeId: OPEN }], skipped: [] } })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_link_store', { p_detachment_id: DET, p_client_id: MCDO_CLIENT_ID, p_store_id: OPEN, p_expect_unclassified: true })
    expect(writes()).toHaveLength(0)
  })

  it('Confirm all from the import Done panel (expectUnclassified: false) sends false for every pair', async () => {
    h.allStores = [store(OPEN, NAME, null)]
    bulkWorld()
    rpcWorld({ data: { status: 'ok', store_id: OPEN, store_code: 'C-open' } })
    const res = await bulkConfirmHighConfidence({ pairs: [{ detachmentId: DET, storeId: OPEN }], expectUnclassified: false })
    expect(res).toMatchObject({ ok: true, data: { linked: 1 } })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_link_store', { p_detachment_id: DET, p_client_id: MCDO_CLIENT_ID, p_store_id: OPEN, p_expect_unclassified: false })
  })

  it('skips a pair whose ids are not uuids before any read or RPC, and still links the valid pair after it', async () => {
    h.allStores = [store(OPEN, NAME, null)]
    bulkWorld()
    rpcWorld({ data: { status: 'ok', store_id: OPEN, store_code: 'C-open' } })
    const res = await bulkConfirmHighConfidence({ pairs: [
      { detachmentId: DET, storeId: 'not-a-uuid' },
      { detachmentId: null as unknown as string, storeId: OPEN },
      { detachmentId: DET, storeId: OPEN },
    ] })
    expect(res).toMatchObject({ ok: true, data: { linked: 1, skipped: [{ detachmentId: DET, reason: 'invalid ids' }, { detachmentId: '', reason: 'invalid ids' }] } })
    expect(h.rpc).toHaveBeenCalledTimes(1)
  })

  it('a refusal from the link function (store taken meanwhile) is a skip with its message, never a link', async () => {
    h.allStores = [store(OPEN, NAME, null)]
    bulkWorld()
    rpcWorld({ data: { status: 'store_taken' } })
    const res = await bulkConfirmHighConfidence({ pairs: [{ detachmentId: DET, storeId: OPEN }] })
    expect(res).toMatchObject({ ok: true, data: { linked: 0, linkedPairs: [], skipped: [{ detachmentId: DET, reason: 'That store is already linked to another detachment.' }] } })
  })

  it('a detachment_taken refusal (a save put another store on the detachment meanwhile) is a skip with its message, never a link', async () => {
    h.allStores = [store(OPEN, NAME, null)]
    bulkWorld()
    rpcWorld({ data: { status: 'detachment_taken', taken_by_code: 'C-9', taken_by_name: 'Store 440' } })
    const res = await bulkConfirmHighConfidence({ pairs: [{ detachmentId: DET, storeId: OPEN }] })
    expect(res).toMatchObject({ ok: true, data: { linked: 0, linkedPairs: [], skipped: [{ detachmentId: DET, reason: 'That detachment was just linked to store C-9 Store 440. Reload the page and try again.' }] } })
  })
})

// Classify is ONE compare-and-set database call (mcdo_change_classification): it locks the detachment row, refuses while a store is linked or when
// the post is no longer in the state the page showed, and upserts the recon row, so a link that is committing can never be followed by a recon row
// on the linked detachment (#2046) and two operators never silently overwrite each other.
describe('classifyDetachment (one locked RPC)', () => {
  const NOTE_DET = 'd1d1d1d1-0000-4000-8000-0000000000aa'
  const classifyRpc = (data: unknown, error: unknown = null) => h.rpc.mockResolvedValue({ data, error })

  it('rejects a non-uuid detachment id before any call', async () => {
    expect(await classifyDetachment({ detachmentId: 'nope', classification: 'roving' })).toEqual({ error: 'Not a McDonald’s detachment.' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(writes()).toHaveLength(0)
  })

  it('calls mcdo_change_classification once with p_expected null and the trimmed note, or null, and makes no table write', async () => {
    classifyRpc({ status: 'ok', changed: true })
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'roving', note: '  seen on rounds  ' })).toEqual({ ok: true })
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'non_store', note: '   ' })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(h.rpc).toHaveBeenNthCalledWith(1, 'mcdo_change_classification', {
      p_detachment_id: NOTE_DET, p_client_id: MCDO_CLIENT_ID, p_expected: null, p_to: 'roving', p_note: 'seen on rounds', p_reviewer: 'u1', p_seen_stores: null,
    })
    expect(h.rpc.mock.calls[1][1]).toMatchObject({ p_note: null, p_to: 'non_store', p_expected: null })
    expect(writes()).toHaveLength(0)
  })

  it('refuses an unknown classification before any call', async () => {
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'bogus' as never })).toEqual({ error: 'Invalid classification.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('linked shows the unlink-first text and writes no audit', async () => {
    classifyRpc({ status: 'linked' })
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'roving' })).toEqual({ error: 'Unlink the store before marking this detachment as non-store.' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('not_mcdo shows the not-McDonald’s text', async () => {
    classifyRpc({ status: 'not_mcdo' })
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'roving' })).toEqual({ error: 'Not a McDonald’s detachment.' })
  })

  it('an rpc error shows the retry text and logs only code and status', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    classifyRpc(null, { code: '55P03', message: 'free text' })
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'roving' })).toEqual({ error: 'Could not save. Please try again.' })
    expect(Object.keys(log.mock.calls[0][1] as object).sort()).toEqual(['code', 'status'])
    expect(JSON.stringify(log.mock.calls)).not.toContain('free text')
    log.mockRestore()
  })

  it('ok audits the classification and revalidates both paths', async () => {
    classifyRpc({ status: 'ok', changed: true })
    await classifyDetachment({ detachmentId: NOTE_DET, classification: 'no_store_found' })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_recon.classify', resourceId: NOTE_DET, metadata: { classification: 'no_store_found', from: null } }))
    expect(h.revalidate.mock.calls.map((c) => c[0]).sort()).toEqual([
      '/dashboard/reports/securityassistant/mcdonalds/stores', '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile',
    ])
  })

  it('a stale card is refused with no audit', async () => {
    classifyRpc({ status: 'stale', current: 'franchise' })
    expect(await classifyDetachment({ detachmentId: NOTE_DET, classification: 'roving' })).toEqual({
      error: 'This post was changed by someone else. Reload the page and try again.',
    })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})

describe('changeClassification', () => {
  const CHG_DET = 'd1d1d1d1-0000-4000-8000-0000000000bb'
  const rpcAnswer = (data: unknown) => h.rpc.mockResolvedValue({ data, error: null })

  it('refuses without the section gate', async () => {
    h.sectionOk = false
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: 'franchise' })).toMatchObject({ error: expect.any(String) })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('to null returns the post to the queue', async () => {
    rpcAnswer({ status: 'ok', changed: true })
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'franchise', to: null })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_change_classification', {
      p_detachment_id: CHG_DET, p_client_id: MCDO_CLIENT_ID, p_expected: 'franchise', p_to: null, p_note: null, p_reviewer: 'u1', p_seen_stores: null,
    })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_recon.classify', resourceId: CHG_DET, metadata: { classification: null, from: 'franchise' } }))
    expect(h.revalidate).toHaveBeenCalledTimes(2)
  })

  it('an unchanged value writes no audit', async () => {
    rpcAnswer({ status: 'ok', changed: false })
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: 'roving' })).toEqual({ ok: true })
    expect(h.audit).not.toHaveBeenCalled()
  })

  // #2525: the card sends the roving list it showed; the RPC refuses a list that changed since. Failure caught: a stale card dropping a store another admin added.
  it('passes the seen store ids to the RPC and answers a changed list with a listChanged refusal and no audit', async () => {
    const SEEN = 'd1d1d1d1-0000-4000-8000-0000000000cc'
    rpcAnswer({ status: 'list_changed' })
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: null, seenStoreIds: [SEEN] })).toEqual({
      error: 'This post’s store list changed. Reload the page and try again.', listChanged: true,
    })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_change_classification', expect.objectContaining({ p_seen_stores: [SEEN] }))
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  // Failure caught: an older client or direct call leaving roving without the list reaches the RPC with NULL (no check) and drops a store another admin added.
  it('refuses leaving roving without the seen list, and lets an empty list (a card with no stores) through', async () => {
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: null })).toMatchObject({ error: expect.any(String) })
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: 'franchise' })).toMatchObject({ error: expect.any(String) })
    expect(h.rpc).not.toHaveBeenCalled()
    rpcAnswer({ status: 'ok', changed: true })
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: null, seenStoreIds: [] })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_change_classification', expect.objectContaining({ p_seen_stores: [] }))
  })

  it('refuses a seen list with a non-uuid before any call', async () => {
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'roving', to: null, seenStoreIds: ['nope'] })).toMatchObject({ error: expect.any(String) })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('validates expected and to before any call', async () => {
    expect(await changeClassification({ detachmentId: CHG_DET, expected: 'bogus' as never, to: null })).toEqual({ error: 'Invalid classification.' })
    expect(await changeClassification({ detachmentId: CHG_DET, expected: null, to: 'bogus' as never })).toEqual({ error: 'Invalid classification.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
})

// editRovingStore: one mcdo_edit_roving_store call (migration 20261228100200) per add / remove of a store on a roving post's list.
// Same two gates as the classification actions (role + reports-sa edit); a supervisor may edit, as they may reclassify the post.
describe('editRovingStore', () => {
  const ROV_DET = 'd1d1d1d1-0000-4000-8000-0000000000cc'
  const rpcAnswer = (data: unknown) => h.rpc.mockResolvedValue({ data, error: null })
  const input = { detachmentId: ROV_DET, storeId: STORE, add: true }

  it('refuses without the reports-sa section gate and calls no RPC (deny)', async () => {
    h.sectionOk = false
    expect(await editRovingStore(input)).toMatchObject({ error: expect.any(String) })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('refuses an sa-role caller and calls no RPC (deny)', async () => {
    h.roles = ['sa']
    expect(await editRovingStore(input)).toEqual({ error: 'You do not have permission to reconcile stores.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['add missing', { detachmentId: ROV_DET, storeId: STORE }],
    ['add a string', { detachmentId: ROV_DET, storeId: STORE, add: 'true' }],
    ['a bad store id', { detachmentId: ROV_DET, storeId: 'nope', add: true }],
    ['a bad detachment id', { detachmentId: 'nope', storeId: STORE, add: false }],
  ])('rejects %s before the RPC (a non-boolean add must never mean remove)', async (_n, bad) => {
    expect(await editRovingStore(bad as never)).toEqual({ error: expect.any(String) })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('a real add calls mcdo_edit_roving_store once, audits with add + store, and revalidates (allow)', async () => {
    rpcAnswer({ status: 'ok', changed: true })
    expect(await editRovingStore(input)).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('mcdo_edit_roving_store', { p_detachment_id: ROV_DET, p_client_id: MCDO_CLIENT_ID, p_store_id: STORE, p_add: true, p_actor: 'u1' })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_recon.roving_store', resourceType: 'detachment', resourceId: ROV_DET, metadata: { add: true, storeId: STORE } }))
    expect(h.revalidate).toHaveBeenCalled()
  })

  it('a remove passes p_add false', async () => {
    rpcAnswer({ status: 'ok', changed: true })
    expect(await editRovingStore({ ...input, add: false })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledWith('mcdo_edit_roving_store', expect.objectContaining({ p_add: false }))
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { add: false, storeId: STORE } }))
  })

  it('an unchanged add writes no audit', async () => {
    rpcAnswer({ status: 'ok', changed: false })
    expect(await editRovingStore(input)).toEqual({ ok: true })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it.each([
    ['not_roving', 'This post is no longer marked roving. Reload the page.'],
    ['not_mcdo', 'Not a McDonald’s detachment.'],
    ['no_store', 'That store can’t be added (missing or closed).'],
    ['closed', 'That store can’t be added (missing or closed).'],
  ])('a %s answer is reported with its own text, no audit', async (status, error) => {
    rpcAnswer({ status })
    expect(await editRovingStore(input)).toEqual({ error })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('an RPC error or an unknown status shows the fixed retry text and logs only the code', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    h.rpc.mockResolvedValue({ data: null, error: { code: '55P03', message: 'secret store name' } })
    expect(await editRovingStore(input)).toEqual({ error: 'Could not save. Please try again.' })
    rpcAnswer({ status: 'surprise' })
    expect(await editRovingStore(input)).toEqual({ error: 'Could not save. Please try again.' })
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret store name')
    expect(h.audit).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

// bulkUndoLinks (#2047): the import panel's Undo of a bulk confirm is ONE server action: one rate-limit pass, one role gate, one section gate,
// each distinct pair one pair-mode mcdo_unlink_store call (batches of 10 at a time), one audit row per undone pair, one revalidation per path.
describe('bulkUndoLinks', () => {
  const pairN = (n: number) => ({ detachmentId: `d1d1d1d1-0000-4000-8000-${String(n).padStart(12, '0')}`, storeId: `51515151-0000-4000-8000-${String(n).padStart(12, '0')}` })
  const sections = () => h.calls.filter((c) => c.table === 'section:reports-sa')

  it('mixes ok / refused / invalid: per-pair results in input order, one gate pass, one audit row per undone pair, one revalidation per path', async () => {
    const [a, b] = [pairN(1), pairN(2)]
    h.rpc.mockImplementation(async (_n: string, args: { p_detachment_id: string }) => (
      args.p_detachment_id === a.detachmentId ? { data: { status: 'ok', store_id: a.storeId, store_code: 'C1' }, error: null } : { data: { status: 'not_linked' }, error: null }))
    const res = await bulkUndoLinks({ pairs: [a, { detachmentId: 'bad', storeId: b.storeId }, b] })
    expect(res).toEqual({ ok: true, data: { results: [
      { detachmentId: a.detachmentId, storeId: a.storeId, ok: true },
      { detachmentId: 'bad', storeId: b.storeId, ok: false, error: BAD_ID },
      { detachmentId: b.detachmentId, storeId: b.storeId, ok: false, error: UNDO_REFUSED },
    ] } })
    expect(h.rpc).toHaveBeenCalledTimes(2) // the invalid pair never reaches the database
    expect(sections()).toHaveLength(1)
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mcdo_recon.unlink', resourceId: a.detachmentId, metadata: { storeId: a.storeId, undo: true } }))
    expect(h.revalidate.mock.calls.map((c) => c[0]).sort()).toEqual([
      '/dashboard/reports/securityassistant/mcdonalds/stores', '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile',
    ])
  })

  it('caps at 200 pairs and runs at most 10 calls at a time', async () => {
    let inFlight = 0, peak = 0
    h.rpc.mockImplementation(async () => { inFlight += 1; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 1)); inFlight -= 1; return { data: { status: 'ok' }, error: null } })
    const res = await bulkUndoLinks({ pairs: Array.from({ length: 205 }, (_, i) => pairN(i + 1)) }) as { ok: true; data: { results: unknown[] } }
    expect(res.data.results).toHaveLength(200)
    expect(h.rpc).toHaveBeenCalledTimes(200)
    expect(peak).toBeLessThanOrEqual(10)
  })

  it('duplicate pairs are de-duplicated before batching (one RPC per distinct pair)', async () => {
    rpcWorld({ data: { status: 'ok' } })
    const p = pairN(1)
    const res = await bulkUndoLinks({ pairs: [p, { ...p }, pairN(2), p] }) as { ok: true; data: { results: unknown[] } }
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(res.data.results).toHaveLength(2)
  })

  it('a denied editor returns an error and makes no RPC', async () => {
    h.roles = ['guard']
    expect(await bulkUndoLinks({ pairs: [pairN(1)] })).toEqual({ error: 'You do not have permission to reconcile stores.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a denied section gate returns an error and makes no RPC', async () => {
    h.sectionOk = false
    expect(await bulkUndoLinks({ pairs: [pairN(1)] })).toEqual({ error: 'Read-only classification.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a re-run after a partly finished bulk Undo returns the already-undone pairs as refused, never an error for the whole call', async () => {
    h.rpc.mockImplementation(async (_n: string, args: { p_detachment_id: string }) => (
      args.p_detachment_id.endsWith('1') ? { data: { status: 'not_linked' }, error: null } : { data: { status: 'ok' }, error: null }))
    const res = await bulkUndoLinks({ pairs: [pairN(1), pairN(2)] })
    expect(res).toMatchObject({ ok: true, data: { results: [{ ok: false, error: UNDO_REFUSED }, { ok: true }] } })
  })

  it('an rpc failure for one pair is that pair\'s retry text, the rest still run', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockImplementation(async (_n: string, args: { p_detachment_id: string }) => (
      args.p_detachment_id.endsWith('1') ? { data: null, error: { code: '55P03' } } : { data: { status: 'ok' }, error: null }))
    const res = await bulkUndoLinks({ pairs: [pairN(1), pairN(2)] })
    expect(res).toMatchObject({ ok: true, data: { results: [{ ok: false, error: RETRY }, { ok: true }] } })
    log.mockRestore()
  })

  it('empty pairs: ok with no results and no revalidation', async () => {
    expect(await bulkUndoLinks({ pairs: [] })).toEqual({ ok: true, data: { results: [] } })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})

// Deadlock (40P01) handling: the database aborts one side of a lock-order cycle and rolls its whole call back (#2529 #2549 #2552).
describe('a 40P01 deadlock answer', () => {
  const DEAD = { error: { code: '40P01', message: 'deadlock detected' } }
  const rpcNames = () => h.rpc.mock.calls.map((c) => c[0])

  // Failure caught: a retried link whose fresh scan of the post moves a store a concurrent Stores-page save just linked there, against what the operator saw.
  it('the link is never retried: one call, the same-moment text, no audit and no revalidate', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcWorld(DEAD)
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Someone changed this store or post at the same moment. Reload and try again.' })
    expect(rpcNames()).toEqual(['mcdo_link_store'])
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toContain('deadlock detected')
    log.mockRestore()
  })

  // Failure caught: a tokenless unlink (Linked tab, undo toast, bulk undo) rerun after a deadlock, which could remove a link someone else made in between.
  it.each([
    ['the Linked tab unlink', () => unlinkStorePair({ detachmentId: DET, storeId: STORE })],
    ['the undo toast', () => undoLink({ detachmentId: DET, storeId: STORE })],
  ])('%s without a token is never retried: one call, the same-moment text, no audit', async (_n, run) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcWorld(DEAD)
    expect(await run()).toEqual({ error: 'Someone changed this link at the same moment. Reload and try again.' })
    expect(rpcNames()).toEqual(['mcdo_unlink_store'])
    expect(h.audit).not.toHaveBeenCalled()
    log.mockRestore()
  })

  // Failure caught: a retry on a lock timeout (the post is busy, no deadlock happened): still one call and the generic text.
  it('a lock timeout (55P03) on the link is not retried either', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcWorld({ error: { code: '55P03' } })
    expect(await linkDetachmentToStore({ detachmentId: DET, storeId: STORE })).toEqual({ error: 'Could not link the store. Please try again.' })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    log.mockRestore()
  })
})
