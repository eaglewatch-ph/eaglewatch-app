import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: vi.fn() }))
vi.mock('@/lib/detachments/served-on', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/detachments/served-on')>()),
  loadClosedPeriods: vi.fn(),
}))

import { ScopeReadError } from '@/lib/export/scope-read'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadClosedPeriods } from '@/lib/detachments/served-on'
import {
  resolveHistoryDetachmentIds, applySoundoffWindow, loadAssignedDetachmentIds, loadClientHistoryDetachments, NO_MATCH_DET_ID,
  loadCoverageDetachmentIds, loadHistoryScopeDetachmentIds,
} from './history-filter'

const NONE = NO_MATCH_DET_ID

const clientDetachments = [
  { id: 'd1', client_id: 'c1' }, { id: 'd2', client_id: 'c1' }, { id: 'd3', client_id: 'c2' },
]
const base = { clientDetachments, saDetachmentIds: null, scopedDetachmentIds: null }

describe('resolveHistoryDetachmentIds (the Sound-off History page rule)', () => {
  it('admin, no filters → unconstrained', () => {
    expect(resolveHistoryDetachmentIds(base)).toBeNull()
  })
  it('det wins over client', () => {
    expect(resolveHistoryDetachmentIds({ ...base, det: 'd3', client: 'c1' })).toEqual(['d3'])
  })
  it('client → its detachments; an unknown client → no-match', () => {
    expect(resolveHistoryDetachmentIds({ ...base, client: 'c1' })).toEqual(['d1', 'd2'])
    expect(resolveHistoryDetachmentIds({ ...base, client: 'nope' })).toEqual([NONE])
  })
  it('sa alone → the SA’s detachments; an SA with none → no-match', () => {
    expect(resolveHistoryDetachmentIds({ ...base, saDetachmentIds: ['d2', 'd3'] })).toEqual(['d2', 'd3'])
    expect(resolveHistoryDetachmentIds({ ...base, saDetachmentIds: [] })).toEqual([NONE])
  })
  it('sa ∩ client; disjoint → no-match', () => {
    expect(resolveHistoryDetachmentIds({ ...base, client: 'c1', saDetachmentIds: ['d2', 'd3'] })).toEqual(['d2'])
    expect(resolveHistoryDetachmentIds({ ...base, client: 'c2', saDetachmentIds: ['d1'] })).toEqual([NONE])
  })

  describe('scoped viewer (SA / supervisor)', () => {
    const scoped = { ...base, scopedDetachmentIds: ['d1', 'd2'] }
    it('no filters → exactly their assignments', () => {
      expect(resolveHistoryDetachmentIds(scoped)).toEqual(['d1', 'd2'])
    })
    it('a foreign det / client / sa is intersected away, never widening', () => {
      expect(resolveHistoryDetachmentIds({ ...scoped, det: 'd3' })).toEqual([NONE])
      expect(resolveHistoryDetachmentIds({ ...scoped, client: 'c2' })).toEqual([NONE])
      expect(resolveHistoryDetachmentIds({ ...scoped, saDetachmentIds: ['d3'] })).toEqual([NONE])
      expect(resolveHistoryDetachmentIds({ ...scoped, saDetachmentIds: ['d2', 'd3'] })).toEqual(['d2'])
      expect(resolveHistoryDetachmentIds({ ...scoped, client: 'c1', det: 'd3' })).toEqual([NONE])
    })
    it('a scoped viewer with no assignments gets no-match, not everything', () => {
      expect(resolveHistoryDetachmentIds({ ...base, scopedDetachmentIds: [] })).toEqual([NONE])
    })
    it('their own det passes', () => {
      expect(resolveHistoryDetachmentIds({ ...scoped, det: 'd1' })).toEqual(['d1'])
    })
  })
})

describe('applySoundoffWindow', () => {
  it('applies PHT-day bounds (the 00:00 PHT start is 16:00Z the day before)', () => {
    const calls: Array<[string, string, string]> = []
    const q = {
      gte: (c: string, v: string) => { calls.push(['gte', c, v]); return q },
      lte: (c: string, v: string) => { calls.push(['lte', c, v]); return q },
    }
    applySoundoffWindow(q, '2026-10-02', '2026-10-03')
    expect(calls).toEqual([
      ['gte', 'submitted_at', '2026-10-01T16:00:00.000Z'],
      ['lte', 'submitted_at', '2026-10-03T15:59:59.999Z'],
    ])
  })
  it('skips absent bounds', () => {
    const q = { gte: () => { throw new Error('no') }, lte: () => { throw new Error('no') } }
    expect(applySoundoffWindow(q, null, undefined)).toBe(q)
  })
})

describe('loadAssignedDetachmentIds (viewer_scope_detachment_ids: own ∪ head clients ∪ store assignments)', () => {
  const rpcWith = (res: { data?: unknown; error?: unknown }) => ({ rpc: vi.fn(async () => res) })

  // history_scope_includes_store_assignment_only_sa
  it('returns the rpc rows deduped — a store-assignment-only detachment included', async () => {
    const sb = rpcWith({ data: ['d-own', 'd-store-assigned', 'd-own'], error: null })
    expect(await loadAssignedDetachmentIds(sb, 'u1')).toEqual(['d-own', 'd-store-assigned'])
    expect(sb.rpc).toHaveBeenCalledWith('viewer_scope_detachment_ids')
  })

  it('an rpc error throws ScopeReadError (never "no assignments")', async () => {
    await expect(loadAssignedDetachmentIds(rpcWith({ data: null, error: { message: 'boom' } }), 'u1'))
      .rejects.toBeInstanceOf(ScopeReadError)
  })

  it('a non-array answer throws ScopeReadError', async () => {
    await expect(loadAssignedDetachmentIds(rpcWith({ data: null, error: null }), 'u1')).rejects.toBeInstanceOf(ScopeReadError)
  })

  it('an empty array is genuinely "none" → []', async () => {
    expect(await loadAssignedDetachmentIds(rpcWith({ data: [], error: null }), 'u1')).toEqual([])
  })
})

describe('loadClientHistoryDetachments — a long From..To window', () => {
  // Terminated store, last day 2026-10-31, closed 2026-08-01..2026-09-09 (the first 40 days of the window), so it is served
  // again only from 2026-09-10: day 41 of a 92-day window. A 31-day slice walk would have stopped before reaching it.
  const store = { id: 'd1', client_id: 'c1', status: 'terminated', end_date: '2026-10-31' }
  const closure = { id: 'x1', detachment_id: 'd1', closed_from: '2026-08-01', closed_to: '2026-09-09' }
  const win = { from: '2026-08-01', to: '2026-10-31' }

  beforeEach(() => {
    vi.mocked(fetchAllRows).mockResolvedValue([store])
    vi.mocked(loadClosedPeriods).mockResolvedValue([closure])
  })

  it('keeps a store served only after the first 31 days of the window', async () => {
    expect(await loadClientHistoryDetachments({}, 'c1', win)).toEqual([{ id: 'd1', client_id: 'c1' }])
  })

  it('drops it when the closure covers the whole long window', async () => {
    vi.mocked(loadClosedPeriods).mockResolvedValue([{ ...closure, closed_to: '2026-12-31' }])
    expect(await loadClientHistoryDetachments({}, 'c1', win)).toEqual([])
  })
})

describe('coverage in the History read scope (batch C, R2-5)', () => {
  // viewer_scope_detachment_ids → the assigned (own-site) set; viewer_coverage_detachment_ids → coverage.
  const rpcWith = (res: { data?: unknown; error?: unknown }, assigned: string[] = ['d-own']) => ({
    rpc: vi.fn(async (fn: string) => (fn === 'viewer_scope_detachment_ids' ? { data: assigned, error: null } : res)),
  })

  it('reads viewer_coverage_detachment_ids and dedupes', async () => {
    const sb = rpcWith({ data: ['d-cov', 'd-cov', 'd-own'], error: null })
    expect(await loadCoverageDetachmentIds(sb)).toEqual(['d-cov', 'd-own'])
    expect(sb.rpc).toHaveBeenCalledWith('viewer_coverage_detachment_ids')
  })

  it('a failed read throws (fail closed), it never reads as "no coverage"', async () => {
    await expect(loadCoverageDetachmentIds(rpcWith({ data: null, error: { message: 'boom' } }))).rejects.toBeInstanceOf(ScopeReadError)
  })

  it('the scope is assignments ∪ coverage, and "assigned" (the own-site set) never includes coverage', async () => {
    const out = await loadHistoryScopeDetachmentIds(rpcWith({ data: ['d-cov'], error: null }), 'u1')
    expect(out.assigned).toEqual(['d-own'])
    expect(out.coverage).toEqual(['d-cov'])
    expect([...out.scoped].sort()).toEqual(['d-cov', 'd-own'])
  })

  it('a coverer with no ordinary assignment is scoped to the covered stores only', async () => {
    const sb = rpcWith({ data: ['d-cov'], error: null }, [])
    expect((await loadHistoryScopeDetachmentIds(sb, 'u1')).scoped).toEqual(['d-cov'])
  })
})
