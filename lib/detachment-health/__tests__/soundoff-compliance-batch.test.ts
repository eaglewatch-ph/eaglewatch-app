import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// getDetachmentsSoundoffCompliance7d: the batch form behind the supervisor sound-off card. Same gates and window as the
// per-store reader, but ONE soundoff_starts_vs_posts call for every store, and the same figure per store.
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

import { getDetachmentSoundoffCompliance7d, getDetachmentsSoundoffCompliance7d } from '../soundoff-compliance'
import { soundoffPctFromRow, type SoundoffStartsVsPostsRow } from '../soundoff-pct'

type R = SoundoffStartsVsPostsRow & { detachment_id: string }
const r = (detachment_id: string, posts: number | string, started: number | string, on_soundoff = true, is_sub?: boolean): R =>
  ({ detachment_id, posts, started, on_soundoff, ...(is_sub === undefined ? {} : { is_sub }) })

// Every shape the function can return: normal, rounding, string bigints, zero posts, off sound-off, sub, zero starts.
const MIXED: R[] = [
  r('a', 10, 7), r('b', 3, 2), r('c', '7', '1'), r('d', 0, 0), r('e', 10, 0, false), r('f', 10, 7, true, true), r('g', 14, 0), r('h', 4, 4),
]

// The derivation as the per-store reader wrote it before the shared function (kept verbatim as the reference).
function legacy(row: R | undefined): number | null {
  if (!row || row.is_sub || !row.on_soundoff) return null
  const posts = Number(row.posts)
  if (!(posts > 0)) return null
  return Math.round((100 * Number(row.started)) / posts)
}

beforeEach(() => {
  rpcCalls.length = 0
  gate.order.length = 0
  errors.length = 0
  gate.allowed = null
  rpcResult.value = { data: MIXED, error: null }
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-09T17:30:00Z')) // 01:30 PHT 10-10
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a) })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('getDetachmentsSoundoffCompliance7d', () => {
  it('reads many stores with ONE function call, over the 7 PHT days ending today', async () => {
    const ids = Array.from({ length: 320 }, (_, i) => `det-${i}`)
    rpcResult.value = { data: [], error: null }
    await getDetachmentsSoundoffCompliance7d(ids)
    expect(rpcCalls).toEqual([['soundoff_starts_vs_posts', { p_detachment_ids: ids, p_from: '2026-10-04', p_to: '2026-10-10' }]])
  })

  it('runs the role gate, then the scope gate, before reading anything', async () => {
    await getDetachmentsSoundoffCompliance7d(['a'])
    expect(gate.order).toEqual(['role', 'scope', 'rpc'])
  })

  it('per-store results equal the per-store reader for every shape of row', async () => {
    const batch = await getDetachmentsSoundoffCompliance7d(MIXED.map((x) => x.detachment_id))
    for (const row of MIXED) {
      rpcResult.value = { data: [row], error: null }
      expect(batch[row.detachment_id], row.detachment_id).toBe(await getDetachmentSoundoffCompliance7d(row.detachment_id))
      expect(batch[row.detachment_id], row.detachment_id).toBe(legacy(row))
    }
    expect(batch).toEqual({ a: 70, b: 67, c: 14, d: null, e: null, f: null, g: 0, h: 100 })
  })

  it('a store the function returns no row for comes back null', async () => {
    rpcResult.value = { data: [r('a', 10, 7)], error: null }
    expect(await getDetachmentsSoundoffCompliance7d(['a', 'missing'])).toEqual({ a: 70, missing: null })
  })

  it('stores outside the caller scope are not read and come back null', async () => {
    gate.allowed = ['a', 'b']
    const out = await getDetachmentsSoundoffCompliance7d(['a', 'b', 'c'])
    expect(rpcCalls[0][1].p_detachment_ids).toEqual(['a', 'b'])
    expect(out).toEqual({ a: 70, b: 67, c: null })
  })

  it('no store in scope makes no call at all', async () => {
    gate.allowed = ['someone-else']
    expect(await getDetachmentsSoundoffCompliance7d(['a'])).toEqual({ a: null })
    expect(rpcCalls).toEqual([])
  })

  it('an rpc error returns null for every store and logs once, with a constant message, the count and the code', async () => {
    rpcResult.value = { data: null, error: { code: '42501', message: 'free text that must not be logged' } }
    expect(await getDetachmentsSoundoffCompliance7d(['a', 'b'])).toEqual({ a: null, b: null })
    expect(errors).toEqual([['[soundoff-compliance] 7d batch read failed', { count: 2, code: '42501' }]])
  })
})

describe('soundoffPctFromRow', () => {
  it('gives no verdict for no row, a sub, an off-system store or no posts', () => {
    expect(soundoffPctFromRow(undefined)).toBeNull()
    expect(soundoffPctFromRow(null)).toBeNull()
    expect(soundoffPctFromRow(r('x', 10, 7, true, true))).toBeNull()
    expect(soundoffPctFromRow(r('x', 10, 7, false))).toBeNull()
    expect(soundoffPctFromRow(r('x', 0, 0))).toBeNull()
  })
})
