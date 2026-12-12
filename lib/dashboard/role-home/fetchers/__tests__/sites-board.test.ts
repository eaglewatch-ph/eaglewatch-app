import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CoverageEntry } from '@/lib/detachments/coverage'

const getCoverageForDetachments = vi.fn()
vi.mock('@/lib/detachments/coverage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/detachments/coverage')>()),
  getCoverageForDetachments: (...a: unknown[]) => getCoverageForDetachments(...a),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-12' }))

import { summarizeSitesBoard, getSitesBoard } from '../sites-board'

function ownEntry(id: string, authorized: number, onDuty: number, extra: { memberIds?: string[]; subIds?: string[] } = {}): CoverageEntry {
  return { kind: 'own', detachmentId: id, mainId: id, memberIds: extra.memberIds ?? [id], subIds: extra.subIds ?? [], authorized, onDuty, incoming: 0 }
}
function pooledEntry(id: string, mainId: string, mainName: string, own: { authorized: number; onDuty: number }, pool: { authorized: number; onDuty: number }): CoverageEntry {
  return {
    kind: 'pooled', detachmentId: id, mainId, mainName,
    own: { ...own, incoming: 0 },
    pool: { ...pool, incoming: 0 },
  }
}

describe('summarizeSitesBoard', () => {
  it('classifies each site by coverageHealth and counts understaffed (gap>0)', () => {
    const out = summarizeSitesBoard([
      { id: 'a', name: 'Cyberpod', entry: ownEntry('a', 32, 35) },  // green
      { id: 'b', name: 'Santolan', entry: ownEntry('b', 8, 3) },    // red
      { id: 'c', name: 'Store 149', entry: ownEntry('c', 10, 6) },   // amber
    ])
    expect(out.sites.map((s) => [s.id, s.health, s.pooledWith])).toEqual([
      ['a', 'green', null], ['b', 'red', null], ['c', 'amber', null],
    ])
    expect(out.understaffedCount).toBe(2) // b + c have gap>0
    expect(out.total).toBe(3)
  })

  it('handles empty scope', () => {
    expect(summarizeSitesBoard([])).toEqual({ sites: [], understaffedCount: 0, total: 0 })
  })

  it('a sub is "pooled with" its main and never counted understaffed; the main carries the pooled verdict', () => {
    const r = summarizeSitesBoard([
      { id: 'm', name: 'M', entry: ownEntry('m', 8, 5, { memberIds: ['m', 's'], subIds: ['s'] }) },
      { id: 's', name: 'S', entry: pooledEntry('s', 'm', 'M', { authorized: 3, onDuty: 0 }, { authorized: 8, onDuty: 5 }) },
    ])
    expect(r.sites.find((s) => s.id === 's')).toMatchObject({ health: 'pooled', pooledWith: 'M', gap: 0 })
    expect(r.sites.find((s) => s.id === 'm')).toMatchObject({ health: 'amber', gap: 3, pooledWith: null })
    expect(r.understaffedCount).toBe(1)
    expect(r.total).toBe(2)
  })
})

describe('getSitesBoard — scope (spec §8)', () => {
  beforeEach(() => getCoverageForDetachments.mockReset())

  it('a viewer whose scope holds the sub but not its main sees "pooled with <main>" and never the pool\'s numbers', async () => {
    // The pool is 41 authorized / 9 on duty and badly short; the sub's own posts are 3 / 2.
    getCoverageForDetachments.mockResolvedValue(new Map([
      ['s', pooledEntry('s', 'm', 'Main Store', { authorized: 3, onDuty: 2 }, { authorized: 41, onDuty: 9 })],
    ]))
    const board = await getSitesBoard({}, [{ id: 's', name: 'Sub Store' }])
    expect(getCoverageForDetachments).toHaveBeenCalledWith({}, ['s'], '2026-10-12')
    expect(board.sites).toEqual([
      { id: 's', name: 'Sub Store', authorized: 3, onDuty: 2, health: 'pooled', gap: 0, pooledWith: 'Main Store' },
    ])
    expect(board.understaffedCount).toBe(0)
    const wire = JSON.stringify(board)
    expect(wire).not.toContain('41')
    expect(wire).not.toContain('"onDuty":9')
  })

  it('a requested id with no coverage entry reads as an empty own site, not a crash', async () => {
    getCoverageForDetachments.mockResolvedValue(new Map())
    const board = await getSitesBoard({}, [{ id: 'x', name: 'X' }])
    expect(board.sites).toEqual([{ id: 'x', name: 'X', authorized: 0, onDuty: 0, health: 'grey', gap: 0, pooledWith: null }])
  })

  it('an empty scope reads nothing', async () => {
    expect(await getSitesBoard({}, [])).toEqual({ sites: [], understaffedCount: 0, total: 0 })
    expect(getCoverageForDetachments).not.toHaveBeenCalled()
  })
})
