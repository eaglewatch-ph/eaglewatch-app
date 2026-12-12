import { describe, it, expect, vi, beforeEach } from 'vitest'

// "Nudge all stalled" above the 200 cap: the tail must be reachable on a second click. The first 200 (oldest
// first, a stable order) go out and are then in cooldown; the cap is applied AFTER dropping cooled-down ids.

const db = vi.hoisted(() => ({
  stalled: [] as { id: string; filed_at: string; action_taken: null; voided_at: null }[],
  nudgedAt: new Map<string, string>(),
  orders: [] as string[],
  gte: [] as string[],
  call: 0,
}))
const nudgeCaseCore = vi.fn()

type Row = Record<string, unknown>
function builder(table: string) {
  const orders: { col: string }[] = []
  const q = {
    select: () => q,
    is: () => q,
    lt: () => q,
    gte: (col: string) => { db.gte.push(col); return q },
    order: (col: string) => { orders.push({ col }); db.orders.push(col); return q },
    eq: () => q,
    maybeSingle: async () => ({ data: { full_name: 'Admin' } }),
    // Awaited directly (no range) it resolves the whole set, like a plain PostgREST read.
    then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => resolve().then(ok, bad),
    range: async (from: number, to: number) => ({ data: all().slice(from, to + 1), error: null }),
  }
  function all(): Row[] {
      let rows: Row[]
      if (table === 'ias_records') {
        rows = [...db.stalled]
        if (orders.length === 0) {
          // No ORDER BY: Postgres may return any order. Model that with a different rotation per call.
          db.call += 1
          const k = (db.call * 97) % rows.length
          rows = [...rows.slice(k), ...rows.slice(0, k)]
        } else {
          rows.sort((a, b) => String(a.filed_at).localeCompare(String(b.filed_at)) || String(a.id).localeCompare(String(b.id)))
        }
      } else {
        rows = [...db.nudgedAt.keys()].map((id) => ({ id: `n-${id}`, ias_record_id: id }))
      }
      return rows
  }
  async function resolve() { return { data: all(), error: null } }
  return q
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: async () => ({ ok: true, access: { userId: 'u1' } }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: [] }) }))
vi.mock('@/lib/notifications/templates', () => ({ buildDisciplineNudgeEmail: vi.fn(), buildDisciplineNudgeDigestEmail: vi.fn() }))
vi.mock('@/lib/discipline/nudge-core', () => ({
  nudgeCaseCore: (...a: unknown[]) => nudgeCaseCore(...a),
  emailDisciplineRecipients: vi.fn(),
  resolveDisciplineRecipients: async () => ['r1'],
  NUDGE_KIND: 'discipline_nudge',
  APP_URL: 'https://example.test',
}))

import { nudgeAllStalledCases } from '../nudge-actions'
import { NUDGE_BULK_CAP, NUDGE_OVER_CAP_REASON } from '../lib/nudge-cap'

const TOTAL = NUDGE_BULK_CAP + 50
const idOf = (i: number) => `ias-${String(i).padStart(3, '0')}`

beforeEach(() => {
  db.stalled = Array.from({ length: TOTAL }, (_, i) => ({
    id: idOf(i), filed_at: `2026-01-01T00:${String(i % 60).padStart(2, '0')}:00Z`, action_taken: null, voided_at: null,
  }))
  db.nudgedAt = new Map()
  db.orders = []
  db.gte = []
  db.call = 0
  nudgeCaseCore.mockReset()
  nudgeCaseCore.mockImplementation(async (_sb: unknown, a: { iasId: string }) => {
    if (db.nudgedAt.has(a.iasId)) return { ok: false, reason: 'Already nudged in the last 12h.' }
    db.nudgedAt.set(a.iasId, 'now')
    return { ok: true, facts: { iasId: a.iasId, guardName: 'G', blotter: null } }
  })
})

describe('nudgeAllStalledCases above the cap', () => {
  it('first click nudges 200 and reports the other 50 as not sent', async () => {
    const res = await nudgeAllStalledCases()
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.nudged).toHaveLength(NUDGE_BULK_CAP)
    expect(res.skipped).toHaveLength(50)
    expect(res.skipped.every((s) => s.reason === NUDGE_OVER_CAP_REASON)).toBe(true)
  })

  it('reads the stalled set in a stable unique order (oldest filed first, id as the tiebreak)', async () => {
    await nudgeAllStalledCases()
    expect(db.orders).toContain('filed_at')
    expect(db.orders).toContain('id')
    const first = db.stalled.slice().sort((a, b) => a.filed_at.localeCompare(b.filed_at) || a.id.localeCompare(b.id)).slice(0, NUDGE_BULK_CAP).map((r) => r.id)
    expect(nudgeCaseCore.mock.calls.map((c) => (c[1] as { iasId: string }).iasId)).toEqual(first)
  })

  it('a second click reaches the remaining 50: cooled-down ids no longer eat the cap', async () => {
    const one = await nudgeAllStalledCases()
    const two = await nudgeAllStalledCases()
    expect(one.ok && two.ok).toBe(true)
    if (!one.ok || !two.ok) return
    expect(two.nudged).toHaveLength(50)
    expect(new Set([...one.nudged, ...two.nudged]).size).toBe(TOTAL) // every stalled case nudged once
    expect(two.skipped.filter((s) => s.reason === NUDGE_OVER_CAP_REASON)).toEqual([]) // nothing cut this time
    expect(two.skipped).toHaveLength(NUDGE_BULK_CAP) // the 200 still cooling down are reported, not hidden
    expect(db.gte).toContain('nudged_at')
  })

  it('a third click has nothing left to send', async () => {
    await nudgeAllStalledCases()
    await nudgeAllStalledCases()
    nudgeCaseCore.mockClear()
    const three = await nudgeAllStalledCases()
    expect(three.ok && three.nudged).toEqual([])
    expect(nudgeCaseCore).not.toHaveBeenCalled()
  })
})
