import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
const loadGuardCoverage = vi.fn()
vi.mock('@/lib/mcdo-stores/coverage-load', () => ({ loadGuardCoverage: (...a: unknown[]) => loadGuardCoverage(...a) }))

import { loadReconcileData } from '@/lib/mcdo-stores/reconcile-data'
import { UNAVAILABLE_COVERAGE } from '@/lib/mcdo-stores/coverage'

type Row = Record<string, unknown>
function builder(rows: Row[]) {
  const b: any = {
    select: () => b, eq: () => b, in: () => b, not: () => b, is: () => b, order: () => b,
    range: async (from: number, to: number) => ({ data: rows.slice(from, to + 1), error: null, status: 200 }),
  }
  return b
}
const det = (id: string) => ({ id, name: `Det ${id}`, status: 'operational', city: null, area: null, latitude: null, longitude: null, store_code: null })
const client = () => ({
  from: (t: string) => builder(t === 'detachments' ? [det('d1'), det('d2')] : []),
})
const opts = { today: '2026-11-13', nowIso: '2026-11-13T04:00:00Z' }
const REAL = { posted: 3, postedNames: ['A'], onShift: 1, lastSoundoffDate: null }

beforeEach(() => { loadGuardCoverage.mockReset() })

describe('loadReconcileData guard coverage', () => {
  it('default path reads coverage, uses it, and marks the payload as loaded', async () => {
    loadGuardCoverage.mockResolvedValue(new Map([['d1', REAL]]))
    const out = await loadReconcileData(client(), opts)
    expect(loadGuardCoverage).toHaveBeenCalledTimes(1)
    expect(out.coverageLoaded).toBe(true)
    expect(out.rows.find((r) => r.detachment.id === 'd1')?.coverage).toEqual(REAL)
    expect(out.rows.find((r) => r.detachment.id === 'd2')?.coverage).toEqual(UNAVAILABLE_COVERAGE)
  })

  it('a coverage throw still yields unavailable coverage (never zero) and the page renders', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadGuardCoverage.mockRejectedValue(new Error('boom'))
    const out = await loadReconcileData(client(), opts)
    expect(out.coverageLoaded).toBe(true)
    expect(out.rows).toHaveLength(2)
    for (const r of out.rows) expect(r.coverage).toEqual(UNAVAILABLE_COVERAGE)
  })

  it('{ coverage: false } never calls loadGuardCoverage, marks the payload, and carries the unavailable placeholder', async () => {
    const out = await loadReconcileData(client(), { ...opts, coverage: false })
    expect(loadGuardCoverage).not.toHaveBeenCalled()
    expect(out.coverageLoaded).toBe(false)
    expect(out.rows).toHaveLength(2)
    for (const r of out.rows) expect(r.coverage).toEqual(UNAVAILABLE_COVERAGE)
  })
})

describe('stores linked outside the McDo read (#2259)', () => {
  it('lists a store whose detachment is not among the McDo detachments instead of dropping it', async () => {
    const mk = (id: string, detachment_id: string | null) => ({ id, store_code: 'C-' + id, store_name: 'Store ' + id, region: null, pc: null, agency: 'Eaglewatch', detachment_id, closed_at: null })
    const c = {
      from: (t: string) => builder(t === 'detachments' ? [det('d1')] : t === 'mcdo_stores' ? [mk('s1', 'd1'), mk('s2', 'elsewhere'), mk('s3', null)] : []),
    }
    loadGuardCoverage.mockResolvedValue(new Map())
    const out = await loadReconcileData(c, opts)
    expect(out.linkedRows.map((r) => r.store.id)).toEqual(['s1'])
    expect(out.report.storesLinkedElsewhere.map((s) => s.id)).toEqual(['s2'])
    expect(out.unlinkedStores.map((s) => s.id)).toEqual(['s3'])
  })
})

describe('roving post store lists', () => {
  const mk = (id: string, detachment_id: string | null, closed_at: string | null = null) => ({ id, store_code: 'C-' + id, store_name: 'Store ' + id, region: null, pc: null, agency: 'Eaglewatch', detachment_id, closed_at })
  const c = () => ({
    from: (t: string) => builder(
      t === 'detachments' ? [det('d1'), det('d2')]
        : t === 'mcdo_stores' ? [mk('s1', 'd9'), mk('s2', null), mk('s3', null, '2026-01-01T00:00:00Z')]
          : t === 'mcdo_detachment_recon' ? [{ detachment_id: 'd1', classification: 'roving', note: null }, { detachment_id: 'd2', classification: 'franchise', note: null }]
            : t === 'mcdo_roving_stores' ? [{ detachment_id: 'd1', mcdo_store_id: 's1' }, { detachment_id: 'd1', mcdo_store_id: 's3' }]
              : []),
  })

  it('a roving card carries its listed stores, including one linked to its own post and a closed one (failure caught: the list reusing the unlinked-store pool)', async () => {
    loadGuardCoverage.mockResolvedValue(new Map())
    const out = await loadReconcileData(c(), opts)
    const roving = out.report.classified.find((r) => r.detachment.id === 'd1')!
    expect(roving.rovingStores?.map((s) => s.id)).toEqual(['s1', 's3'])
    expect(out.report.classified.find((r) => r.detachment.id === 'd2')!.rovingStores).toBeUndefined()
  })

  it('openStores holds every open store, linked or not, and no closed one', async () => {
    loadGuardCoverage.mockResolvedValue(new Map())
    const out = await loadReconcileData(c(), opts)
    expect(out.openStores.map((s) => s.id)).toEqual(['s1', 's2'])
  })
})
