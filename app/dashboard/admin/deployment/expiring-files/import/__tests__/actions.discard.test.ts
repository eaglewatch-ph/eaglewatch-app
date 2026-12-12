import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { makeFakeAdmin, hasCall, callArgs, type Call } from './fake-admin'

const mocks = vi.hoisted(() => ({
  admin: { current: null as any },
  gate: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin.current }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit }))

import { discardDoc201Import } from '../actions'

const NOW = new Date('2026-10-30T12:00:00.000Z')

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  mocks.gate.mockResolvedValue({ ok: true, access: { userId: 'u1' } })
  mocks.audit.mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks() })

const STUCK = { id: 'b1', file_date: '2026-10-20', created_at: '2026-10-28T01:00:00.000Z', commit_started_at: null as string | null }
const NEWER = { id: 'n', source_filename: 'new.xls', file_date: '2026-10-27', imported_at: '2026-10-29T02:00:00.000Z' }

function world(opts: { stuck: typeof STUCK | null; committed?: unknown[]; updateRows?: unknown; updateError?: unknown }) {
  const fake = makeFakeAdmin((_table, calls: Call[]) => {
    if (hasCall(calls, 'update')) return opts.updateError ? { error: opts.updateError } : { data: opts.updateRows === undefined ? { id: 'b1' } : opts.updateRows }
    if (hasCall(calls, 'gt')) return { data: opts.committed ?? [] } // committed-after read
    return { data: opts.stuck }
  })
  mocks.admin.current = fake.admin
  return fake
}
const updates = (chains: Array<{ table: string; calls: Call[] }>) => chains.filter((c) => hasCall(c.calls, 'update'))

describe('discardDoc201Import', () => {
  it('clears the staged plan and the claim stamp together, on a superseded batch, and audits with the id alone', async () => {
    const { chains } = world({ stuck: STUCK, committed: [NEWER] })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({ ok: true })
    const [upd] = updates(chains)
    expect(upd.table).toBe('doc201_import_batches')
    expect(callArgs(upd.calls, 'update')).toEqual([{ commit_plan: null, commit_started_at: null }])
    expect(upd.calls).toContainEqual(['eq', ['id', 'b1']])
    expect(upd.calls).toContainEqual(['eq', ['status', 'preview']])
    expect(mocks.audit).toHaveBeenCalledWith({ action: 'doc201_import.discard', resourceType: 'doc201_import', resourceId: 'b1' })
  })

  it('only reads batches that are still previews with a stored plan', async () => {
    const { chains } = world({ stuck: STUCK, committed: [NEWER] })
    await discardDoc201Import({ importId: 'b1' })
    const read = chains[0]
    expect(read.calls).toContainEqual(['eq', ['status', 'preview']])
    expect(read.calls).toContainEqual(['not', ['commit_plan', 'is', null]])
  })

  it('refuses a batch that is not superseded (Finish is the way out) and writes nothing', async () => {
    const { chains } = world({ stuck: STUCK, committed: [] })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({
      error: 'This import is not out of date, so it cannot be discarded. Use Finish import instead.',
    })
    expect(updates(chains)).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('refuses a batch whose commit is still saving, even when a newer import exists', async () => {
    const { chains } = world({ stuck: { ...STUCK, commit_started_at: new Date(NOW.getTime() - 60_000).toISOString() }, committed: [NEWER] })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({
      error: 'This import is still saving. Wait a few minutes, then reload the page.',
    })
    expect(updates(chains)).toEqual([])
  })

  it('a stale claim does not keep a superseded batch from being discarded', async () => {
    const { chains } = world({ stuck: { ...STUCK, commit_started_at: new Date(NOW.getTime() - 11 * 60_000).toISOString() }, committed: [NEWER] })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({ ok: true })
    const staleBefore = new Date(NOW.getTime() - 10 * 60_000).toISOString()
    expect(callArgs(updates(chains)[0].calls, 'or')).toEqual([`commit_started_at.is.null,commit_started_at.lt.${staleBefore}`])
  })

  it('reports a batch that is gone or already committed', async () => {
    world({ stuck: null })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({
      error: 'This import is no longer waiting to be finished. Reload the page.',
    })
  })

  it('a commit that claimed the batch in between (zero rows updated) is reported, not swallowed', async () => {
    world({ stuck: STUCK, committed: [NEWER], updateRows: null })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({
      error: 'This import changed while you were discarding it. Reload the page.',
    })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('a write error gives fixed retry text and logs a constant message', async () => {
    world({ stuck: STUCK, committed: [NEWER], updateError: { code: 'XX', message: 'secret detail' } })
    const res = await discardDoc201Import({ importId: 'b1' })
    expect(res).toEqual({ error: 'Could not discard the import. Nothing was changed — please try again.' })
    expect((console.error as any).mock.calls[0][0]).toBe('[doc201 import] discard failed')
  })

  it('returns the gate denial without touching the database', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'Not allowed.' })
    const { chains } = world({ stuck: STUCK })
    expect(await discardDoc201Import({ importId: 'b1' })).toEqual({ error: 'Not allowed.' })
    expect(mocks.gate).toHaveBeenCalledWith('deployment', 'discard 201 file imports')
    expect(chains).toEqual([])
  })
})
