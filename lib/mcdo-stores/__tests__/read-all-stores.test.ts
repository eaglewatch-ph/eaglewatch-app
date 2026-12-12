import { describe, expect, it, vi } from 'vitest'

// The store table passes PostgREST's 1,000-row cap, so every full-table reader pages through fetchAllRows.
// These tests drive the real readers against a fake client that honours .range() and caps pages at 1,000,
// and prove (1) all pages are collected, (2) a read error surfaces as a throw, never an empty list.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))

import { getReconCounts, loadReconcileData } from '@/lib/mcdo-stores/reconcile-data'
import { loadUirStatsOptions } from '@/lib/uir-stats/options'
import { loadCiStatsOptions } from '@/lib/ci-stats/options'

type Row = Record<string, unknown>

// Minimal thenable query builder: .select/.eq/.in/.not/.order are no-ops, .range slices and caps at 1,000.
function builder(rows: Row[], error: { message: string } | null = null, orders?: string[]) {
  const b: any = {
    select: () => b, eq: () => b, in: () => b, not: () => b, is: () => b,
    order: (col: string) => { orders?.push(col); return b },
    range: async (from: number, to: number) => (error
      ? { data: null, error, status: 400 }
      : { data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null, status: 200 }),
    then: (res: (v: unknown) => unknown) => res(error
      ? { data: null, error, status: 400 }
      : { data: rows.slice(0, 1000), error: null, status: 200 }),
  }
  return b
}

function client(tables: Record<string, { rows: Row[]; error?: { message: string } | null }>, orders?: string[]) {
  return { from: (t: string) => builder(tables[t]?.rows ?? [], tables[t]?.error ?? null, orders) }
}

const manyStores = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({
  id: `s${String(i).padStart(5, '0')}`, store_code: `C${i}`, store_name: `Store ${i}`, region: i % 2 ? 'NORTH' : 'SOUTH',
  pc: `PC${i % 3}`, agency: null, detachment_id: i % 2 ? `d${i}` : null, closed_at: null,
}))

describe('full-table mcdo_stores readers page past 1,000 rows', () => {
  it('getReconCounts counts every linked store, not just the first page', async () => {
    const stores = manyStores(2500)
    // d2499 is linked by a store beyond the first 1,000 linked rows; a truncated read would not see it.
    const dets = [{ id: 'd1', status: 'operational' }, { id: 'd2499', status: 'operational' }]
    const c = client({ detachments: { rows: dets }, mcdo_stores: { rows: stores.filter((s) => s.detachment_id) }, mcdo_detachment_recon: { rows: [] } })
    const out = await getReconCounts(c)
    expect(out.activeLinked).toBe(2)
  })

  it('getReconCounts counts every active detachment and classification past the first 1,000', async () => {
    const dets = Array.from({ length: 1050 }, (_, i) => ({ id: `d${String(i).padStart(5, '0')}`, status: 'operational' }))
    const recon = Array.from({ length: 1020 }, (_, i) => ({ detachment_id: `d${String(i).padStart(5, '0')}` }))
    const c = client({ detachments: { rows: dets }, mcdo_stores: { rows: [] }, mcdo_detachment_recon: { rows: recon } })
    expect(await getReconCounts(c)).toEqual({ activeTotal: 1050, activeLinked: 0, activeResolved: 1020, activeFranchise: 0 })
  })

  // Catches: a franchise post counted as "missing a code" (or dropped from the franchise tile) because the counts only read detachment_id.
  it('a franchise post is resolved and in activeFranchise, not missing a code (both count readers)', async () => {
    const dets = [{ id: 'd1', status: 'operational', name: 'One' }, { id: 'd2', status: 'operational', name: 'Two' }, { id: 'd4', status: 'operational', name: 'Four' }]
    const recon = [
      { detachment_id: 'd1', classification: 'franchise', note: null },
      { detachment_id: 'd2', classification: 'roving', note: null },
      { detachment_id: 'd9', classification: 'franchise', note: null }, // a post outside the active set: not counted
    ]
    const tables = { detachments: { rows: dets }, mcdo_stores: { rows: [] }, mcdo_detachment_recon: { rows: recon } }
    const want = { activeTotal: 3, activeLinked: 0, activeResolved: 2, activeFranchise: 1 }
    expect(await getReconCounts(client(tables))).toEqual(want)
    const full = await loadReconcileData(client(tables), { today: '2026-11-13', nowIso: '2026-11-13T04:00:00Z', coverage: false })
    expect(full.counts).toEqual(want)
  })

  it('getReconCounts throws on a detachment or classification read error instead of reporting zeros', async () => {
    const ok = { rows: [] }
    const bad = { rows: [], error: { message: 'boom' } }
    await expect(getReconCounts(client({ detachments: bad, mcdo_stores: ok, mcdo_detachment_recon: ok }))).rejects.toThrow('boom')
    await expect(getReconCounts(client({ detachments: ok, mcdo_stores: ok, mcdo_detachment_recon: bad }))).rejects.toThrow('boom')
  })

  it('getReconCounts throws on a store read error instead of reporting 0 linked', async () => {
    const c = client({ detachments: { rows: [] }, mcdo_stores: { rows: [], error: { message: 'boom' } }, mcdo_detachment_recon: { rows: [] } })
    await expect(getReconCounts(c)).rejects.toThrow('boom')
  })

  it('loadReconcileData sees every unlinked store and throws on a read error', async () => {
    const stores = manyStores(2500)
    const c = client({ detachments: { rows: [] }, mcdo_stores: { rows: stores }, mcdo_detachment_recon: { rows: [] } })
    const out = await loadReconcileData(c, { today: '2026-11-13', nowIso: '2026-11-13T04:00:00Z' })
    expect(out.unlinkedStores).toHaveLength(1250) // even i (unlinked); would be 500 if truncated at 1,000
    const bad = client({ detachments: { rows: [] }, mcdo_stores: { rows: [], error: { message: 'boom' } }, mcdo_detachment_recon: { rows: [] } })
    await expect(loadReconcileData(bad, { today: '2026-11-13', nowIso: '2026-11-13T04:00:00Z' })).rejects.toThrow('boom')
  })

  it('loadUirStatsOptions and loadCiStatsOptions collect every region/PC and throw on a read error', async () => {
    // Region/PC values only appear after row 1,000, so a truncated read would drop them.
    const rows: Row[] = [
      ...Array.from({ length: 1200 }, () => ({ region: 'NORTH', pc: 'PC1' })),
      { region: 'VISMIN', pc: 'PC-LATE' },
    ]
    const tables = {
      clients: { rows: [] }, detachments: { rows: [] }, detachment_supervisors: { rows: [] },
      sa_critical_incidents: { rows: [] }, mcdo_stores: { rows },
    }
    const uir = await loadUirStatsOptions(client(tables), { isAdmin: false, storeIds: [], detachmentIds: [] })
    expect(uir.regions).toEqual(['NORTH', 'VISMIN'])
    expect(uir.pcs).toContain('PC-LATE')
    const ci = await loadCiStatsOptions(client(tables), false)
    expect(ci.regions).toEqual(['NORTH', 'VISMIN'])
    expect(ci.pcs).toContain('PC-LATE')

    const bad = { ...tables, mcdo_stores: { rows: [], error: { message: 'boom' } } }
    await expect(loadUirStatsOptions(client(bad), { isAdmin: false, storeIds: [], detachmentIds: [] })).rejects.toThrow('boom')
    await expect(loadCiStatsOptions(client(bad), false)).rejects.toThrow('boom')
  })

  it('pages are ordered by the id tiebreak (unique order, h17)', async () => {
    const orders: string[] = []
    const c = client({ detachments: { rows: [] }, mcdo_stores: { rows: manyStores(3) }, mcdo_detachment_recon: { rows: [] } }, orders)
    await loadReconcileData(c, { today: '2026-11-13', nowIso: '2026-11-13T04:00:00Z' })
    expect(orders).toContain('id')
  })
})
