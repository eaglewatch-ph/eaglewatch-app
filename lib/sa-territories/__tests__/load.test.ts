import { describe, expect, it, vi } from 'vitest'
import { resolveTerritoryClientId, shapeTerritoryData, TERRITORY_LOAD_ERROR, type TerritoryCurrentRow, type TerritoryHomeRow } from '../load'
import type { TerritoryViewer } from '../types'

let n = 0
const row = (over: Partial<TerritoryCurrentRow> = {}): TerritoryCurrentRow => {
  n += 1
  return {
    detachment_id: 'd1',
    store_name: 'Store 1',
    store_code: 'S1',
    status: 'operational',
    latitude: 14.5,
    longitude: 121,
    area: 'Luzon',
    city: 'Manila',
    store_region: 'NORTH',
    ds_id: `ds${n}`,
    ds_position: 'Security Assistant',
    sa_employee_id: 'e1',
    sa_name: 'Ana',
    sa_employee_type: 'sa',
    ...over,
  }
}
const noHolder = (over: Partial<TerritoryCurrentRow> = {}) =>
  row({ ds_id: null, ds_position: null, sa_employee_id: null, sa_name: null, sa_employee_type: null, ...over })
const home = (employee_id: string, over: Partial<TerritoryHomeRow> = {}): TerritoryHomeRow => ({
  employee_id,
  latitude: 14.1,
  longitude: 121.1,
  geocode_precision: 'rooftop',
  ...over,
})

const admin: TerritoryViewer = { isAdmin: true, ownEmployeeId: null, canSeeHomes: true }
const adminNoHr: TerritoryViewer = { isAdmin: true, ownEmployeeId: null, canSeeHomes: false }
const saViewer = (own: string | null): TerritoryViewer => ({ isAdmin: false, ownEmployeeId: own, canSeeHomes: own !== null })

describe('shapeTerritoryData classification', () => {
  it('an SA-position row held by an sa-type employee is clean and assigned', () => {
    const d = shapeTerritoryData([row()], [], adminNoHr)
    expect(d.stores).toHaveLength(1)
    expect(d.stores[0].assignee).toEqual({ kind: 'sa', employeeId: 'e1' })
    expect(d.stores[0].store).toMatchObject({
      detachmentId: 'd1',
      name: 'Store 1',
      storeCode: 'S1',
      lat: 14.5,
      lng: 121,
      area: 'Luzon',
      storeRegion: 'NORTH',
      saEmployeeIds: ['e1'],
      needsReview: false,
      needsReviewReason: null,
    })
  })

  it('a store with no assignment rows is unassigned (a single NULL-ds row)', () => {
    const d = shapeTerritoryData([noHolder()], [], adminNoHr)
    expect(d.stores[0].assignee).toEqual({ kind: 'unassigned' })
    expect(d.stores[0].store.needsReview).toBe(false)
    expect(d.sas).toEqual([])
  })

  it('a promoted non-sa employee in the SA position needs review', () => {
    const d = shapeTerritoryData([row({ sa_employee_type: 'supervisor' })], [], adminNoHr)
    expect(d.stores[0].assignee).toEqual({ kind: 'needs_review' })
    expect(d.stores[0].store.needsReview).toBe(true)
    expect(d.stores[0].store.needsReviewReason).toMatch(/not an SA/i)
  })

  it('two SA-position rows need review', () => {
    const d = shapeTerritoryData([row(), row({ sa_employee_id: 'e2', sa_name: 'Ben' })], [], adminNoHr)
    expect(d.stores[0].assignee).toEqual({ kind: 'needs_review' })
    expect(d.stores[0].store.needsReviewReason).toMatch(/2 SA/)
    expect(d.stores[0].store.saEmployeeIds).toEqual(['e1', 'e2'])
  })

  it('an sa-type employee under another position needs review, even with no SA-position row', () => {
    const d = shapeTerritoryData([row({ ds_position: 'Detachment Commander' })], [], adminNoHr)
    expect(d.stores[0].assignee).toEqual({ kind: 'needs_review' })
    expect(d.stores[0].store.needsReviewReason).toMatch(/another position/i)
    expect(d.stores[0].store.saEmployeeIds).toEqual([])
  })

  it('a clean SA row plus an sa-type row under another position needs review', () => {
    const d = shapeTerritoryData(
      [row(), row({ ds_position: 'Assistant Detachment Commander', sa_employee_id: 'e2', sa_name: 'Ben' })],
      [],
      adminNoHr,
    )
    expect(d.stores[0].assignee).toEqual({ kind: 'needs_review' })
  })

  it('an SA-position row with no employee needs review', () => {
    const d = shapeTerritoryData([row({ sa_employee_id: null, sa_name: null, sa_employee_type: null })], [], adminNoHr)
    expect(d.stores[0].assignee).toEqual({ kind: 'needs_review' })
  })

  it('a non-sa employee under a non-SA position is not an SA row at all', () => {
    // The SQL never returns it, but if it did it must not change the verdict.
    const d = shapeTerritoryData(
      [row(), row({ ds_position: 'Detachment Commander', sa_employee_id: 'e9', sa_employee_type: 'dc' })],
      [],
      adminNoHr,
    )
    expect(d.stores[0].assignee).toEqual({ kind: 'sa', employeeId: 'e1' })
  })

  it('groups rows per store and keeps the first-seen store order', () => {
    const d = shapeTerritoryData(
      [
        row({ detachment_id: 'd1' }),
        row({ detachment_id: 'd1', sa_employee_id: 'e2', sa_name: 'Ben' }),
        noHolder({ detachment_id: 'd2', store_name: 'Store 2' }),
      ],
      [],
      adminNoHr,
    )
    expect(d.stores.map((s) => s.store.detachmentId)).toEqual(['d1', 'd2'])
  })
})

describe('shapeTerritoryData unmapped stores', () => {
  it('counts stores without coordinates and keeps them in the list', () => {
    const d = shapeTerritoryData(
      [
        row({ detachment_id: 'd1' }),
        noHolder({ detachment_id: 'd2', latitude: null, longitude: null }),
        row({ detachment_id: 'd3', latitude: 14, longitude: null, sa_employee_id: 'e2' }),
      ],
      [],
      adminNoHr,
    )
    expect(d.unmappedCount).toBe(2)
    expect(d.stores).toHaveLength(3)
    expect(d.stores[1].store).toMatchObject({ lat: null, lng: null })
    expect(d.stores[2].store).toMatchObject({ lat: null, lng: null })
  })

  it('counts a store once however many assignment rows it has', () => {
    const d = shapeTerritoryData(
      [row({ latitude: null, longitude: null }), row({ latitude: null, longitude: null, sa_employee_id: 'e2' })],
      [],
      adminNoHr,
    )
    expect(d.unmappedCount).toBe(1)
  })
})

describe('shapeTerritoryData SAs and the privacy projection', () => {
  const rows = [
    row({ detachment_id: 'd1', sa_employee_id: 'e1', sa_name: 'Ana' }),
    row({ detachment_id: 'd2', sa_employee_id: 'e2', sa_name: 'Ben' }),
    row({ detachment_id: 'd3', sa_employee_id: 'e1', sa_name: 'Ana' }),
  ]
  const homes = [home('e1'), home('e2', { latitude: 15, longitude: 120.5, geocode_precision: 'approximate' })]

  it('lists each SA once with an admin seeing every home, approximate flagged', () => {
    const d = shapeTerritoryData(rows, homes, admin, null, null, 'all')
    expect(d.sas.map((s) => s.employeeId)).toEqual(['e1', 'e2'])
    expect(d.sas[0]).toMatchObject({ name: 'Ana', employeeType: 'sa', home: { lat: 14.1, lng: 121.1, approximate: false } })
    expect(d.sas[1].home).toEqual({ lat: 15, lng: 120.5, approximate: true })
    expect(d.viewer).toEqual(admin)
  })

  it.each(['range', 'manual'])('treats %s precision as precise', (p) => {
    const d = shapeTerritoryData(rows, [home('e1', { geocode_precision: p })], admin, null, null, 'all')
    expect(d.sas[0].home?.approximate).toBe(false)
  })

  it.each([null, 'approximate', 'something-new'])('treats precision %s as approximate', (p) => {
    const d = shapeTerritoryData(rows, [home('e1', { geocode_precision: p })], admin, null, null, 'all')
    expect(d.sas[0].home?.approximate).toBe(true)
  })

  it('an SA viewer keeps only their own home; other SAs have none (km unknown)', () => {
    const d = shapeTerritoryData(rows, homes, saViewer('e2'))
    expect(d.sas.find((s) => s.employeeId === 'e1')?.home).toBeNull()
    expect(d.sas.find((s) => s.employeeId === 'e2')?.home).not.toBeNull()
    expect(JSON.stringify(d)).not.toContain('14.1')
  })

  it('an SA viewer with no employee row sees no homes even if some were passed in', () => {
    const d = shapeTerritoryData(rows, homes, saViewer(null))
    expect(d.sas.every((s) => s.home === null)).toBe(true)
  })

  it('an admin without the human-resources view sees no homes at all', () => {
    const d = shapeTerritoryData(rows, homes, adminNoHr)
    expect(d.sas.every((s) => s.home === null)).toBe(true)
    expect(JSON.stringify(d)).not.toContain('121.1')
  })

  it('#1796: an admin without the human-resources view sees only their own home, like an SA', () => {
    const adminOwn: TerritoryViewer = { isAdmin: true, ownEmployeeId: 'e2', canSeeHomes: true }
    const d = shapeTerritoryData(rows, homes, adminOwn, null, new Set(['e1', 'e2', 'free']), 'own')
    expect(d.sas.find((s) => s.employeeId === 'e2')?.home).toEqual({ lat: 15, lng: 120.5, approximate: true })
    // deny: the read returned e1's home too (the RPC gives an admin-tier actor every SA home); it must not reach the client.
    expect(d.sas.find((s) => s.employeeId === 'e1')?.home).toBeNull()
    expect(JSON.stringify(d)).not.toContain('14.1')
    expect(d.otherHomes).toEqual({})
    expect(d.viewer.isAdmin).toBe(true)
  })

  it('#1796: an admin without the human-resources view and no employee row gets no homes', () => {
    const adminNone: TerritoryViewer = { isAdmin: true, ownEmployeeId: null, canSeeHomes: false }
    const d = shapeTerritoryData(rows, homes, adminNone, null, null, 'own')
    expect(d.sas.every((s) => s.home === null)).toBe(true)
    expect(JSON.stringify(d)).not.toContain('120.5')
  })

  it('ignores homes with missing coordinates and homes for employees not in the list', () => {
    const d = shapeTerritoryData(
      rows,
      [home('e1', { latitude: null as unknown as number }), home('stranger')],
      admin,
    )
    expect(d.sas[0].home).toBeNull()
    expect(d.sas).toHaveLength(2)
  })

  it('R1-B4: an admin editor with the human-resources view also gets the homes of pickable SAs who cover no store yet', () => {
    const d = shapeTerritoryData(
      rows,
      [...homes, home('free', { latitude: 16, longitude: 120, geocode_precision: 'rooftop' })],
      admin,
      null,
      new Set(['free', 'e1']),
      'all',
    )
    expect(d.otherHomes).toEqual({ free: { lat: 16, lng: 120, approximate: false } })
    expect(d.sas.map((s) => s.employeeId)).toEqual(['e1', 'e2'])
  })

  it('R2-F2: an admin without the proposal editor (no pickable SA ids) gets no other homes', () => {
    const extra = [...homes, home('free', { latitude: 16.5, longitude: 120.25 })]
    const d = shapeTerritoryData(rows, extra, admin, null, null, 'all')
    expect(d.otherHomes).toEqual({})
    expect(JSON.stringify(d)).not.toContain('16.5')
  })

  it('R2-F2: only the pickable free SAs come through, not every free SA with a home', () => {
    const extra = [...homes, home('free', { latitude: 16.5, longitude: 120.25 }), home('gone', { latitude: 17.7, longitude: 119.9 })]
    const d = shapeTerritoryData(rows, extra, admin, null, new Set(['free']), 'all')
    expect(Object.keys(d.otherHomes)).toEqual(['free'])
    expect(JSON.stringify(d)).not.toContain('17.7')
  })

  it('R1-B4: other homes never reach an SA viewer or an admin without the human-resources view', () => {
    const extra = [...homes, home('free', { latitude: 16.5, longitude: 120.25 })]
    for (const v of [saViewer('e2'), saViewer(null), adminNoHr]) {
      const d = shapeTerritoryData(rows, extra, v, null, new Set(['free']))
      expect(d.otherHomes).toEqual({})
      expect(JSON.stringify(d)).not.toContain('16.5')
    }
  })

  it('returns plain JSON-serialisable data', () => {
    const d = shapeTerritoryData(rows, homes, admin, null, null, 'all')
    expect(JSON.parse(JSON.stringify(d))).toEqual(d)
  })
})

// A thenable stand-in for supabase.from('clients').select('id').eq('name', …).limit(2).
function clientsFake(result: { data: { id: string }[] | null; error: unknown }) {
  const calls: { table?: string; col?: string; eq?: [string, unknown]; limit?: number } = {}
  const chain = {
    select: (col: string) => ((calls.col = col), chain),
    eq: (c: string, v: unknown) => ((calls.eq = [c, v]), chain),
    limit: (n: number) => ((calls.limit = n), Promise.resolve(result)),
  }
  return { calls, client: { from: (t: string) => ((calls.table = t), chain) } }
}

describe("resolveTerritoryClientId('mcdo')", () => {
  it('returns the single McDonalds client id, looked up by name (not the production uuid)', async () => {
    const { client, calls } = clientsFake({ data: [{ id: 'local-mcdo-id' }], error: null })
    await expect(resolveTerritoryClientId(client, 'mcdo')).resolves.toBe('local-mcdo-id')
    expect(calls).toMatchObject({ table: 'clients', col: 'id', eq: ['name', 'McDonalds'], limit: 2 })
  })

  it.each([
    ['no client row', { data: [], error: null }],
    ['a null result', { data: null, error: null }],
    ['two client rows', { data: [{ id: 'a' }, { id: 'b' }], error: null }],
    ['a read error', { data: null, error: { message: 'boom' } }],
  ])('fails closed with the fixed retry message on %s', async (_label, result) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = clientsFake(result)
    await expect(resolveTerritoryClientId(client, 'mcdo')).rejects.toThrow(TERRITORY_LOAD_ERROR)
    // Logs a code only, never the row or error text.
    expect(JSON.stringify(spy.mock.calls)).not.toContain('boom')
    spy.mockRestore()
  })
})

describe('resolveTerritoryClientId', () => {
  it('looks the Planet Sports client up by its own name, not the McDonalds one (a wrong name would load another client\'s stores)', async () => {
    const { client, calls } = clientsFake({ data: [{ id: 'local-ps-id' }], error: null })
    await expect(resolveTerritoryClientId(client, 'planet_sports')).resolves.toBe('local-ps-id')
    expect(calls).toMatchObject({ table: 'clients', col: 'id', eq: ['name', 'Planet Sports'], limit: 2 })
  })

  it.each([
    ['no client row', { data: [], error: null }],
    ['two client rows', { data: [{ id: 'a' }, { id: 'b' }], error: null }],
  ])('fails closed with the fixed retry message on %s', async (_label, result) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = clientsFake(result)
    await expect(resolveTerritoryClientId(client, 'planet_sports')).rejects.toThrow(TERRITORY_LOAD_ERROR)
    spy.mockRestore()
  })
})

describe('shapeTerritoryData the viewer\'s own SA entry', () => {
  const own = { id: 'e7', fullName: ' Zed ', employeeType: 'sa' }
  const ownRows = [row({ detachment_id: 'd1', sa_employee_id: 'e1', sa_name: 'Ana' })]

  it('keeps an SA\'s own home when they have no eligible assignment', () => {
    const d = shapeTerritoryData(ownRows, [home('e7'), home('e1')], saViewer('e7'), own)
    const mine = d.sas.find((s) => s.employeeId === 'e7')
    expect(mine).toMatchObject({ name: 'Zed', employeeType: 'sa', home: { lat: 14.1, lng: 121.1, approximate: false } })
    expect(d.sas.find((s) => s.employeeId === 'e1')?.home).toBeNull()
  })

  it('does not duplicate an SA who already has assignment rows', () => {
    const d = shapeTerritoryData(ownRows, [home('e1')], saViewer('e1'), { id: 'e1', fullName: 'Ana B', employeeType: 'sa' })
    expect(d.sas.filter((s) => s.employeeId === 'e1')).toHaveLength(1)
    expect(d.sas[0].name).toBe('Ana')
  })

  it('adds nothing when the home is not visible, missing, or the viewer is not an sa-type employee', () => {
    expect(shapeTerritoryData(ownRows, [], saViewer('e7'), own).sas.map((s) => s.employeeId)).toEqual(['e1'])
    expect(
      shapeTerritoryData(ownRows, [home('e7')], { isAdmin: false, ownEmployeeId: 'e7', canSeeHomes: false }, own).sas,
    ).toHaveLength(1)
    expect(
      shapeTerritoryData(ownRows, [home('e7')], saViewer('e7'), { ...own, employeeType: 'supervisor' }).sas,
    ).toHaveLength(1)
  })

  it('falls back to a placeholder name', () => {
    const d = shapeTerritoryData([], [home('e7')], saViewer('e7'), { ...own, fullName: null })
    expect(d.sas[0].name).toBe('Unknown SA')
  })
})
