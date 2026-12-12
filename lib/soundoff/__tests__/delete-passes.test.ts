// The delete passes moved out of the 'use server' soundoff actions file (smoke parity: same fakes, same verdicts), plus the write
// identity's own-site set now coming from viewer_scope_detachment_ids.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from './fake-supabase'

const periodLockState = vi.hoisted(() => vi.fn())
const adminState = vi.hoisted(() => ({ has: true, client: null as unknown }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dtr-scope')>()),
  periodLockState,
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => adminState.has,
  createAdminClient: () => adminState.client,
}))

import {
  deleteLockState, neighboursStillServed, detachmentNotServedOn, deleteRefusalReason, loadWriteIdentity,
} from '../delete-passes'
import type { WriteDeps, WriteIdentity, WriteRow } from '../staff-write-access'

const target = { id: 'so-1', guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-09-22T04:00:00Z' }
const cell = { detachmentId: 'd1', workDate: '2026-09-22' }
const depsFor = (cells: unknown): Parameters<typeof deleteLockState>[2] => ({
  anchorOf: async () => ({ workDate: '2026-09-22', anchorDetachmentId: 'd1' }),
  deleteCells: async () => cells,
}) as never

beforeEach(() => {
  periodLockState.mockReset().mockResolvedValue('open')
  adminState.has = true
})

describe('deleteLockState', () => {
  it('closed cell → closed', async () => {
    periodLockState.mockResolvedValue('closed')
    expect(await deleteLockState({}, target, depsFor([cell]))).toBe('closed')
  })
  it('open cell → open', async () => {
    expect(await deleteLockState({}, target, depsFor([cell]))).toBe('open')
  })
  it('unreadable cells (null) → unknown (fail closed)', async () => {
    expect(await deleteLockState({}, target, depsFor(null))).toBe('unknown')
  })
  it('an unreadable lock → unknown', async () => {
    periodLockState.mockResolvedValue('unknown')
    expect(await deleteLockState({}, target, depsFor([cell]))).toBe('unknown')
  })
})

describe('neighboursStillServed', () => {
  it('no service role → unreadable', async () => {
    adminState.has = false
    expect(await neighboursStillServed({}, target, 'delete')).toBe('unreadable')
  })
  it('an unreadable neighbourhood → unreadable', async () => {
    adminState.client = fakeSupabase({ tables: { guard_soundoffs: { select: { data: null, error: { message: 'x' } } } } }).client
    expect(await neighboursStillServed({}, target, 'delete')).toBe('unreadable')
  })
  it('no re-anchored neighbour → ok', async () => {
    adminState.client = fakeSupabase({ tables: { guard_soundoffs: { select: [{ data: [{ ...target }] }, { data: [] }, { data: [] }, { data: [] }] } } }).client
    expect(await neighboursStillServed({}, target, 'delete')).toBe('ok')
  })
})

describe('detachmentNotServedOn', () => {
  it('no detachment → served', async () => {
    expect(await detachmentNotServedOn({}, null, '2026-09-22')).toBe('served')
  })
  it('an unreadable store row → unreadable', async () => {
    const s = fakeSupabase({ tables: { detachments: { select: { data: null, error: { message: 'x' } } } } })
    expect(await detachmentNotServedOn(s.client, 'd1', '2026-09-22')).toBe('unreadable')
  })
  it('an active store → served', async () => {
    const s = fakeSupabase({ tables: { detachments: { select: { data: { status: 'active', end_date: null } } } } })
    expect(await detachmentNotServedOn(s.client, 'd1', '2026-09-22')).toBe('served')
  })
})

describe('deleteRefusalReason', () => {
  const identity: WriteIdentity = { userId: 'sa-1', active: true, roles: ['sa'], ownSiteIds: ['d1'] }
  const row: WriteRow = { ...target, submitted_by: 'guard-user', filed_on_behalf: false }
  const deps = (cells: unknown) => ({
    anchorOf: async () => ({ workDate: '2026-09-22', anchorDetachmentId: 'd1' }),
    covers: async () => false,
    deleteCells: async () => cells,
  }) as unknown as WriteDeps & Parameters<typeof deleteRefusalReason>[2]

  it('a neighbourhood cell at a foreign site → other-site', async () => {
    expect(await deleteRefusalReason(identity, row, deps([cell, { detachmentId: 'd-x', workDate: '2026-09-23' }]))).toBe('other-site')
  })
  it('an unreadable neighbourhood → unknown', async () => {
    expect(await deleteRefusalReason(identity, row, deps(null))).toBe('unknown')
  })
  it('no own-site edit right → null (the one fixed refusal)', async () => {
    expect(await deleteRefusalReason({ ...identity, ownSiteIds: [] }, row, deps([cell]))).toBeNull()
  })
})

describe('loadWriteIdentity — own-site set from viewer_scope_detachment_ids, for active staff only', () => {
  const session = () => fakeSupabase({ tables: {}, rpc: { viewer_scope_detachment_ids: { data: ['d1', 'd-store'], error: null } } })

  it('staff (sa) gets the rpc set', async () => {
    const s = session()
    expect(await loadWriteIdentity(s.client, 'u1', true, ['sa'])).toEqual({
      userId: 'u1', active: true, roles: ['sa'], ownSiteIds: ['d1', 'd-store'],
    })
    expect(s.rpcCalls.map((c) => c.fn)).toEqual(['viewer_scope_detachment_ids'])
  })
  it('a non-staff role gets [] and no rpc', async () => {
    const s = session()
    expect((await loadWriteIdentity(s.client, 'u1', true, ['guard'])).ownSiteIds).toEqual([])
    expect(s.rpcCalls).toHaveLength(0)
  })
  it('an inactive profile gets [] and no rpc', async () => {
    const s = session()
    expect((await loadWriteIdentity(s.client, 'u1', false, ['sa'])).ownSiteIds).toEqual([])
    expect(s.rpcCalls).toHaveLength(0)
  })
  it('an admin gets [] (admin right needs no site set) and no rpc', async () => {
    const s = session()
    expect((await loadWriteIdentity(s.client, 'u1', true, ['admin'])).ownSiteIds).toEqual([])
    expect(s.rpcCalls).toHaveLength(0)
  })
  it('a failed rpc fails closed to []', async () => {
    const s = fakeSupabase({ tables: {}, rpc: { viewer_scope_detachment_ids: { data: null, error: { message: 'x' } } } })
    expect((await loadWriteIdentity(s.client, 'u1', true, ['sa'])).ownSiteIds).toEqual([])
  })
})
