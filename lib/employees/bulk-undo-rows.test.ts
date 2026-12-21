import { beforeEach, describe, expect, it, vi } from 'vitest'

const audit = vi.hoisted(() => vi.fn(async (_event: unknown) => undefined))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: audit,
  AUDIT_ACTIONS: { movement: { bulk_apply_undo: 'guard_movement.bulk_apply_undo' } },
}))

import { runBulkUndoRows, parseUndoToken, STORE_CLOSED_UNASSIGNED_AUDIT_ACTION } from './bulk-undo-rows'
import { BULK_UNDO_BUSY_MESSAGE, BULK_UNDO_FAILED_MESSAGE } from './bulk-movements'

const TOKEN = { movementIds: ['m1', 'm2', 'm3'], episodeIds: ['e1', 'e2', null] as (string | null)[] }
const row = (id: string, o: Partial<Record<string, unknown>> = {}) =>
  ({ o_movement_id: id, o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null, o_guard_id: `g-${id}`, ...o })

function client(result: { data?: unknown; error?: { code: string; message: string } | null }) {
  const rpc = vi.fn(async () => ({ data: result.data ?? null, error: result.error ?? null }))
  return { rpc }
}

beforeEach(() => { audit.mockClear(); vi.spyOn(console, 'error').mockImplementation(() => undefined) })

describe('parseUndoToken', () => {
  it('accepts the apply token shape and rejects anything else', () => {
    expect(parseUndoToken(JSON.stringify(TOKEN))).toEqual(TOKEN)
    expect(parseUndoToken('nope')).toBeNull()
    expect(parseUndoToken(JSON.stringify({ movementIds: [] }))).toBeNull()
  })
})

describe('runBulkUndoRows', () => {
  it('plain undo: counts undone, returns ONLY the refused rows (with their episodes) as keptClosed, sends the flag false, writes no unassigned audit', async () => {
    const c = client({ data: [row('m1'), row('m2', { o_undone: false, o_skip_reason: 'store_closed', o_closed_store_id: 's9' }), row('m3')] })
    const r = await runBulkUndoRows({ supabase: c, token: TOKEN, unassignIfStoreClosed: false, logSource: 't', auditMeta: { source: 'x' } })
    expect(c.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', {
      p_movement_ids: ['m1', 'm2', 'm3'], p_episode_ids: ['e1', 'e2', null], p_unassign_if_store_closed: false,
    })
    expect(r).toEqual({ ok: true, undone: 2, keptClosed: { token: JSON.stringify({ movementIds: ['m2'], episodeIds: ['e2'] }), count: 1 } })
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'guard_movement.bulk_apply_undo', metadata: expect.objectContaining({ source: 'x', reverted: 2, kept_store_closed: 1 }),
    }))
  })

  it('confirm path: flag true, one store_closed_unassigned audit per unassigned row with movement id, GUARD id (the movement is deleted) and closed store', async () => {
    const T = { movementIds: ['m2', 'm4'], episodeIds: ['e2', 'e4'] as (string | null)[] }
    const c = client({ data: [
      row('m2', { o_skip_reason: 'store_closed', o_unassigned: true, o_closed_store_id: 's9' }),
      row('m4', { o_skip_reason: 'store_closed', o_unassigned: true, o_closed_store_id: 's8' }),
    ] })
    const r = await runBulkUndoRows({ supabase: c, token: T, unassignIfStoreClosed: true, logSource: 't', auditMeta: { source: 'x' } })
    expect(c.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', expect.objectContaining({ p_unassign_if_store_closed: true }))
    expect(r).toEqual({ ok: true, undone: 2, unassigned: 2 })
    const unassigned = audit.mock.calls.map((a) => a[0] as { action: string; metadata: Record<string, unknown> }).filter((a) => a.action === STORE_CLOSED_UNASSIGNED_AUDIT_ACTION)
    expect(unassigned.map((a) => a.metadata)).toEqual([
      { source: 'x', movement_id: 'm2', guard_id: 'g-m2', closed_store_id: 's9' },
      { source: 'x', movement_id: 'm4', guard_id: 'g-m4', closed_store_id: 's8' },
    ])
  })

  // Failure caught (#1752): the outcome dropped the guard_moved rows, so the toast said "undone" for guards the database had left alone.
  it('guard_moved rows: keptMovedOn carries the count, the audit says kept_guard_moved, and they are not counted as reverted', async () => {
    const c = client({ data: [row('m1'), row('m2', { o_undone: false, o_skip_reason: 'guard_moved' }), row('m3', { o_undone: false, o_skip_reason: 'guard_moved' })] })
    const r = await runBulkUndoRows({ supabase: c, token: TOKEN, unassignIfStoreClosed: false, logSource: 't', auditMeta: { source: 'x' } })
    expect(r).toEqual({ ok: true, undone: 1, keptMovedOn: 2, keptGuards: [
      { guardId: 'g-m2', name: null, reason: 'guard_moved' }, { guardId: 'g-m3', name: null, reason: 'guard_moved' },
    ] })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'guard_movement.bulk_apply_undo', metadata: expect.objectContaining({ reverted: 1, kept_guard_moved: 2 }),
    }))
  })

  // Failure caught (#213): a held row was reported only as keptMovedOn, so the toast gave advice the single undo refuses too.
  it('held / unprovable rows: keptReasons carries their per-reason counts next to the keptMovedOn total', async () => {
    const c = client({ data: [row('m1', { o_undone: false, o_skip_reason: 'provenance_unverified' }), row('m2', { o_undone: false, o_skip_reason: 'guard_moved' }), row('m3', { o_undone: false, o_skip_reason: 'provenance_unverified' })] })
    const r = await runBulkUndoRows({ supabase: c, token: TOKEN, unassignIfStoreClosed: false, logSource: 't' })
    expect(r).toEqual({ ok: true, undone: 0, keptMovedOn: 3, keptReasons: { provenance_unverified: 2 }, keptGuards: [
      { guardId: 'g-m1', name: null, reason: 'provenance_unverified' }, { guardId: 'g-m2', name: null, reason: 'guard_moved' }, { guardId: 'g-m3', name: null, reason: 'provenance_unverified' },
    ] })
  })

  // Failure caught (#251): a held guard and an unconfirmed-prior-store guard in one batch came back as two bare counts, so the toast could not say which
  // guard needed a hold cleared and which needed reassigning.
  it('one held and one unconfirmed-prior-store guard: keptGuards names each guard with its own reason', async () => {
    const rpc = vi.fn(async () => ({ data: [row('m1', { o_undone: false, o_skip_reason: 'provenance_unverified' }), row('m2', { o_undone: false, o_skip_reason: 'prior_store_missing' }), row('m3')], error: null }))
    const inFn = vi.fn(async () => ({ data: [{ id: 'g-m1', full_name: 'Guard One' }, { id: 'g-m2', full_name: 'Guard Two' }], error: null }))
    const c = { rpc, from: vi.fn(() => ({ select: vi.fn(() => ({ in: inFn })) })) }
    const r = await runBulkUndoRows({ supabase: c, token: TOKEN, unassignIfStoreClosed: false, logSource: 't' })
    expect(r.keptGuards).toEqual([
      { guardId: 'g-m1', name: 'Guard One', reason: 'provenance_unverified' },
      { guardId: 'g-m2', name: 'Guard Two', reason: 'prior_store_missing' },
    ])
    expect(inFn).toHaveBeenCalledWith('id', ['g-m1', 'g-m2'])
  })

  // Failure caught: without the server-side slice every skipped guard of a large batch was looked up and listed in the toast.
  it('more than five skipped guards: only the first five are named and looked up, keptMovedOn keeps the full count', async () => {
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']
    const T = { movementIds: ids, episodeIds: ids.map(() => null) as (string | null)[] }
    const rpc = vi.fn(async () => ({ data: ids.map((id) => row(id, { o_undone: false, o_skip_reason: 'guard_moved' })), error: null }))
    const inFn = vi.fn(async () => ({ data: [], error: null }))
    const c = { rpc, from: vi.fn(() => ({ select: vi.fn(() => ({ in: inFn })) })) }
    const r = await runBulkUndoRows({ supabase: c, token: T, unassignIfStoreClosed: false, logSource: 't' })
    expect(inFn).toHaveBeenCalledWith('id', ['g-m1', 'g-m2', 'g-m3', 'g-m4', 'g-m5'])
    expect(r).toMatchObject({ ok: true, keptMovedOn: 7 })
    expect(r.ok && r.keptGuards).toHaveLength(5)
  })

  it('a failed name lookup still returns the skipped guards (name null), never an error', async () => {
    const c = { rpc: vi.fn(async () => ({ data: [row('m1', { o_undone: false, o_skip_reason: 'guard_moved' })], error: null })) }
    const r = await runBulkUndoRows({ supabase: c, token: TOKEN, unassignIfStoreClosed: false, logSource: 't' })
    expect(r).toMatchObject({ ok: true, keptMovedOn: 1, keptGuards: [{ guardId: 'g-m1', name: null, reason: 'guard_moved' }] })
  })

  it('a clean undo has no keptClosed and no unassigned key', async () => {
    const r = await runBulkUndoRows({ supabase: client({ data: [row('m1')] }), token: { movementIds: ['m1'], episodeIds: [null] }, unassignIfStoreClosed: false, logSource: 't' })
    expect(r).toEqual({ ok: true, undone: 1 })
  })

  it('55P03 -> the fixed busy text; 55000 and others -> the fixed reload text; never the database message; nothing audited', async () => {
    const busy = await runBulkUndoRows({ supabase: client({ error: { code: '55P03', message: 'canceling statement due to lock timeout' } }), token: TOKEN, unassignIfStoreClosed: false, logSource: 't' })
    expect(busy).toEqual({ ok: false, error: BULK_UNDO_BUSY_MESSAGE })
    const changed = await runBulkUndoRows({ supabase: client({ error: { code: '55000', message: 'bulk undo: movement changed during the call, reload and try again' } }), token: TOKEN, unassignIfStoreClosed: true, logSource: 't' })
    expect(changed).toEqual({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })
})
