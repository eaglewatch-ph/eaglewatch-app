import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// getDetachmentSoundoffCompliance7d: the role + scope gates run first, then the figure comes from the SQL function
// soundoff_starts_vs_posts through the admin client (demand_snapshots RLS admits only the admin tier and supervisors).
// The window is 7 PHT days including today: at 01:30 PHT the UTC day is still yesterday.
const gate = vi.hoisted(() => ({ order: [] as string[], allowed: null as string[] | null }))
const rpcCalls = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>)
const rpcResult = vi.hoisted(() => ({ value: { data: [] as unknown, error: null as unknown } }))
const errors = vi.hoisted(() => [] as unknown[][])

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: async () => { gate.order.push('role'); return { userId: 'u1', isAdmin: false } },
}))
vi.mock('@/lib/dtr-scope', () => ({
  getAccessibleDetachmentIds: async () => { gate.order.push('scope'); return gate.allowed },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => { gate.order.push('rpc'); rpcCalls.push([fn, args]); return rpcResult.value },
  }),
}))

import { getDetachmentSoundoffCompliance7d } from '../soundoff-compliance'

const row = (posts: number, started: number, on_soundoff = true, is_sub = false) => ({ data: [{ detachment_id: 'd1', posts, started, on_soundoff, is_sub }], error: null })

beforeEach(() => {
  rpcCalls.length = 0
  gate.order.length = 0
  errors.length = 0
  gate.allowed = null
  rpcResult.value = row(10, 7)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-09T17:30:00Z')) // 01:30 PHT 10-10
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a) })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('getDetachmentSoundoffCompliance7d', () => {
  it('asks for the 7 PHT days ending today, for this one detachment', async () => {
    await getDetachmentSoundoffCompliance7d('d1')
    expect(rpcCalls).toEqual([['soundoff_starts_vs_posts', { p_detachment_ids: ['d1'], p_from: '2026-10-04', p_to: '2026-10-10' }]])
  })

  it('runs the role gate, then the scope gate, before reading anything', async () => {
    await getDetachmentSoundoffCompliance7d('d1')
    expect(gate.order).toEqual(['role', 'scope', 'rpc'])
  })

  it('an out-of-scope detachment returns null without calling the function', async () => {
    gate.allowed = ['someone-else']
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBeNull()
    expect(rpcCalls).toEqual([])
  })

  it('an in-scope detachment (non-admin) reads the figure', async () => {
    gate.allowed = ['d1']
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBe(70)
  })

  it('a site that is not on sound-off returns null, not 0', async () => {
    rpcResult.value = row(10, 0, false)
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBeNull()
  })

  it('a sub-detachment (latest snapshot pooled under another) returns null, never a verdict', async () => {
    rpcResult.value = row(10, 7, true, true)
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBeNull()
  })

  it('no posts in the window returns null', async () => {
    rpcResult.value = row(0, 0)
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBeNull()
  })

  it('an on-sound-off store with posts and no starts reads 0', async () => {
    rpcResult.value = row(14, 0)
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBe(0)
  })

  it('rounds to a whole percent (bigint columns may arrive as strings)', async () => {
    rpcResult.value = row(3, 2) // 66.67
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBe(67)
    rpcResult.value = { data: [{ detachment_id: 'd1', posts: '7', started: '1', on_soundoff: true }], error: null } // 14.29
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBe(14)
  })

  it('an empty result returns null', async () => {
    rpcResult.value = { data: [], error: null }
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBeNull()
  })

  it('an rpc error returns null and logs a constant message with only the allowlisted id and code', async () => {
    rpcResult.value = { data: null, error: { code: '42501', message: 'free text that must not be logged' } }
    expect(await getDetachmentSoundoffCompliance7d('d1')).toBeNull()
    expect(errors).toEqual([['[soundoff-compliance] 7d read failed', { detachmentId: 'd1', code: '42501' }]])
  })
})
