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

/** A session client that records each read and answers per table (rows for the asked ids, or an error). */
function session(tables: Record<string, { rows?: object[]; error?: object }>) {
  const calls: Call[] = []
  h.client = {
    from(table: string) {
      const call: Call = { table, select: '', filters: [] }
      calls.push(call)
      const query: Record<string, unknown> = {
        select: (s: string) => ((call.select = s), query),
        range: async () => {
          const t = tables[table] ?? { rows: [] }
          return t.error ? { data: null, error: t.error, status: 500 } : { data: t.rows ?? [], error: null, status: 200 }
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
const asked = (calls: Call[]) => calls.map((c) => c.filters.find((f) => f[0] === 'in')![2])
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
      guard_soundoffs: { rows: [{ id: 'g1', detachment_id: 's1' }] },
    })
    const facts = await loadStoreFacts(TERRITORY_CLIENTS.mcdo, { isAdmin: false, ownEmployeeId: 'me' }, STORES, '2027-01-02')
    expect(asked(calls)).toEqual([['s1'], ['s1']])
    expect(facts).toEqual({
      scope: 'own',
      storeIds: ['s1'],
      lastInspection: { ok: true, byStore: { s1: '2027-01-01T01:00:00+00:00' } },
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
    expect(facts.lastInspection).toEqual({ ok: true, byStore: {} })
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
      byStore: { s1: '2027-01-01T02:00:00+00:00', s2: '2027-01-01T05:00:00+00:00' },
    })
    // s3 was not in the answer: unknown, so it is not among the answered stores.
    expect(facts.storeIds).toEqual(['s1', 's2'])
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
