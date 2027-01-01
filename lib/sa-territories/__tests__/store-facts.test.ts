import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const h = vi.hoisted(() => ({ client: null as unknown, admin: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: h.admin }))

import { TERRITORY_CLIENTS } from '../clients'
import { loadStoreFacts } from '../store-facts'
import type { ClassifiedStore, StoreAssignee } from '../types'

const cs = (id: string, assignee: StoreAssignee): ClassifiedStore => ({
  assignee,
  store: {
    detachmentId: id, name: id, storeCode: null, status: 'operational', lat: null, lng: null, area: null, city: null,
    storeRegion: null, saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [], needsReview: false,
    needsReviewReason: null,
  },
})
const STORES = [cs('s1', { kind: 'sa', employeeId: 'me' }), cs('s2', { kind: 'sa', employeeId: 'other' }), cs('s3', { kind: 'unassigned' })]

type Call = { table: string; select: string; filters: unknown[][] }

/** A session client that records each read and answers per table: the rows its filters keep, or an error. */
function session(tables: Record<string, { rows?: object[]; error?: object; afterRead?: () => void }>) {
  const calls: Call[] = []
  h.client = {
    from(table: string) {
      const call: Call = { table, select: '', filters: [] }
      calls.push(call)
      // `in` and `is` are applied, so a read that drops one of them answers rows it should not.
      const keeps = (row: Record<string, unknown>) =>
        call.filters.every(([op, col, value]) => {
          if (op === 'in') return (value as unknown[]).includes(row[col as string])
          if (op === 'is') return (row[col as string] ?? null) === value
          return true
        })
      const query: Record<string, unknown> = {
        select: (s: string) => ((call.select = s), query),
        range: async () => {
          const t = tables[table] ?? { rows: [] }
          if (t.error) return { data: null, error: t.error, status: 500 }
          // Copies, so a change made after this read does not rewrite what it already answered.
          const data = (t.rows ?? []).filter((r) => keeps(r as Record<string, unknown>)).map((r) => ({ ...r }))
          t.afterRead?.()
          return { data, error: null, status: 200 }
        },
      }
      for (const op of ['in', 'is', 'eq', 'gte', 'lte', 'order', 'limit']) {
        query[op] = (...args: unknown[]) => (call.filters.push([op, ...args]), query)
      }
      return query
    },
  }
  return calls
}
/** The ids of every read that names some. */
const asked = (calls: Call[]) => calls.flatMap((c) => c.filters.filter((f) => f[0] === 'in').map((f) => f[2]))
const detRow = (id: string, sp: string | null, det: string | null) => ({
  id, sp: sp ? [{ inspected_at: sp }] : [], det: det ? [{ inspected_at: det }] : [],
})
const admin = { isAdmin: true, ownEmployeeId: null }

beforeEach(() => {
  h.admin.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadStoreFacts', () => {
  it('an SA asks only for their own stores, and the payload names no other store', async () => {
    const calls = session({
      detachments: { rows: [detRow('s1', '2027-01-01T01:00:00+00:00', null)] },
      stores: { rows: [{ id: 'st1', detachment_id: 's1' }, { id: 'st2', detachment_id: 's2' }] },
      guard_soundoffs: {
        rows: [
          { id: 'g1', detachment_id: 's1' },
          { id: 'g2', detachment_id: 's2' },
          { id: 'g3', detachment_id: null, store_id: 'st2', type: 'day_off' },
        ],
      },
    })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, { isAdmin: false, ownEmployeeId: 'me' }, STORES, '2027-01-02')
    expect(asked(calls)).toEqual([['s1'], ['s1']])
    expect(facts).toEqual({
      scope: 'own',
      storeIds: ['s1'],
      lastInspection: { ok: true, storeIds: ['s1'], byStore: { s1: '2027-01-01T01:00:00+00:00' } },
      soundoffsToday: { ok: true, byStore: { s1: 1 } },
    })
    expect(JSON.stringify(facts)).not.toMatch(/s2|s3/)
    // A supervisor-SA can read others' visits: "Your last inspection" must count only their own.
    expect(calls[0].filters).toEqual(expect.arrayContaining([['eq', 'sp.sa_id', 'me'], ['eq', 'det.sa_id', 'me']]))
    expect(h.admin).not.toHaveBeenCalled()
  })

  it('an admin asks for every store, each read limited to live rows and to today in Manila', async () => {
    const calls = session({
      detachments: { rows: STORES.map((c) => detRow(c.store.detachmentId, null, null)) },
      guard_soundoffs: { rows: [{ id: 'g1', detachment_id: 's2' }, { id: 'g2', detachment_id: 's2' }] },
    })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.planet_sports, admin, STORES, '2027-01-02')
    expect(asked(calls)).toEqual([['s1', 's2', 's3'], ['s1', 's2', 's3']])
    expect(facts.soundoffsToday).toEqual({ ok: true, byStore: { s2: 2 } })
    expect(facts.lastInspection).toEqual({ ok: true, storeIds: ['s1', 's2', 's3'], byStore: {} })
    const [inspections, soundoffs] = calls
    // The client's own two tables, through their foreign keys.
    expect(inspections.select).toContain('sp:sa_inspections_planet_sports_sp!sa_inspections_planet_sports_sp_store_id_fkey(')
    expect(inspections.select).toContain('det:sa_inspections_planet_sports_det!sa_inspections_planet_sports_det_detachment_id_fkey(')
    expect(inspections.filters).toEqual(expect.arrayContaining([['is', 'sp.deleted_at', null], ['is', 'det.deleted_at', null]]))
    expect(soundoffs.filters).toEqual(
      expect.arrayContaining([
        ['is', 'deleted_at', null],
        ['gte', 'submitted_at', '2027-01-01T16:00:00.000Z'],
        ['lte', 'submitted_at', '2027-01-02T15:59:59.999Z'],
      ]),
    )
    expect(soundoffs.select).not.toContain('status')
    expect(inspections.filters.some((f) => f[0] === 'eq')).toBe(false)
    expect(h.admin).not.toHaveBeenCalled()
  })

  it('the newest of the two tables wins, compared as instants', async () => {
    session({
      detachments: {
        rows: [
          // 09:00 Manila is before 02:00 UTC, though it sorts after it as text.
          detRow('s1', '2027-01-01T09:00:00+08:00', '2027-01-01T02:00:00+00:00'),
          detRow('s2', '2027-01-01T05:00:00+00:00', '2026-12-01T00:00:00+00:00'),
        ],
      },
    })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, admin, STORES, '2027-01-02')
    expect(facts.lastInspection).toEqual({
      ok: true,
      // s3 was not in the answer: its inspection is unknown, not "never".
      storeIds: ['s1', 's2'],
      byStore: { s1: '2027-01-01T02:00:00+00:00', s2: '2027-01-01T05:00:00+00:00' },
    })
    // The inspection gap must not hide s3's sound-off count.
    expect(facts.storeIds).toEqual(['s1', 's2', 's3'])
  })

  // A Day-Off filed with no post carries only the guard's home store: counted by detachment alone, that store reads "None yet".
  it("counts a no-post Day-Off under its home store's site, each filing once", async () => {
    const rows = [
      // Hosted at s1 by a guard whose home store is at s2: s1's only.
      { id: 'g1', detachment_id: 's1', store_id: 'st2', type: 'sound_off' },
      { id: 'g2', detachment_id: 's1', store_id: 'st1', type: 'day_off' },
      { id: 'g3', detachment_id: null, store_id: 'st1', type: 'day_off' },
      { id: 'g4', detachment_id: null, store_id: 'st1b', type: 'day_off' },
      { id: 'g5', detachment_id: null, store_id: 'st2', type: 'day_off' },
      { id: 'g6', detachment_id: null, store_id: 'st2', type: 'sound_off' },
    ]
    const stores = [{ id: 'st1', detachment_id: 's1' }, { id: 'st1b', detachment_id: 's1' }, { id: 'st2', detachment_id: 's2' }]
    const calls = session({ stores: { rows: stores }, guard_soundoffs: { rows } })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, admin, STORES, '2027-01-02')
    expect(facts.soundoffsToday).toEqual({ ok: true, byStore: { s1: 4, s2: 1 } })
    // One read of today's filings: a second, filtered one could miss a filing edited between the two.
    expect(calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(1)

    // Half a count is not a count.
    session({ stores: { error: { code: '42501', message: 'x' } }, guard_soundoffs: { rows } })
    expect((await loadStoreFacts(TERRITORY_CLIENTS.mcdo, admin, STORES, '2027-01-02')).soundoffsToday).toEqual({ ok: false })
  })

  // Read as "at a post" and "with no post" in turn, a Day-Off given its post in between is in neither, and the store loses it.
  it('counts a Day-Off that gains its post while the facts are being read', async () => {
    const filing = { id: 'g1', detachment_id: null as string | null, store_id: 'st1', type: 'day_off' }
    session({
      stores: { rows: [{ id: 'st1', detachment_id: 's1' }] },
      guard_soundoffs: { rows: [filing], afterRead: () => (filing.detachment_id = 's1') },
    })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, admin, STORES, '2027-01-02')
    expect(facts.soundoffsToday).toEqual({ ok: true, byStore: { s1: 1 } })
  })

  // The read pages by offset: a filing arriving between two pages shifts the rows, and one comes back a second time.
  it('counts a filing the pages repeat only once', async () => {
    const filing = { id: 'g1', detachment_id: 's1' }
    session({ guard_soundoffs: { rows: [filing, filing] } })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, admin, STORES, '2027-01-02')
    expect(facts.soundoffsToday).toEqual({ ok: true, byStore: { s1: 1 } })
  })

  it('a failed inspection read is not "never", and leaves the sound-offs working', async () => {
    session({ detachments: { error: { code: '42501', message: 'x' } }, guard_soundoffs: { rows: [{ id: 'g1', detachment_id: 's3' }] } })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, admin, STORES, '2027-01-02')
    expect(facts.lastInspection).toEqual({ ok: false })
    expect(facts.soundoffsToday).toEqual({ ok: true, byStore: { s3: 1 } })
    expect(facts.storeIds).toEqual(['s1', 's2', 's3'])
    expect(console.error).toHaveBeenCalledWith('[sa-territories] read failed', { kind: 'inspections', code: '42501' })
  })
})
