import { describe, it, expect } from 'vitest'
import { applyOptimisticMoves } from '@/components/admin/queue-page/optimistic-sections'
import type { OptimisticMove } from '@/components/admin/queue-page/optimistic-sections'

type Row = { id: string; status: string; name: string }

// Minimal SectionPayload-shaped fixtures (only the fields the fn reads).
function section(id: string, rows: Row[], totalRows = rows.length) {
  return {
    taxonomy: { id, label: id, tone: 'pending' as const },
    rows,
    totalRows,
    page: 1,
    perPage: 20,
    prevHref: null,
    nextHref: null,
  }
}

const getRowId = (r: Row) => r.id
const applyStatus = (r: Row, to: string): Row => ({ ...r, status: to })

describe('applyOptimisticMoves', () => {
  it('returns server sections unchanged when there are no moves', () => {
    const sections = [section('pending', [{ id: 'a', status: 'pending', name: 'A' }])]
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, [], getRowId, applyStatus)
    expect(out).toEqual(sections)
    expect(syncingRowIds.size).toBe(0)
  })

  it('relocates a row to a visible target section, patches its status, prepends it, and marks it syncing', () => {
    const sections = [
      section('pending', [
        { id: 'a', status: 'pending', name: 'A' },
        { id: 'b', status: 'pending', name: 'B' },
      ]),
      section('acknowledged', [{ id: 'c', status: 'acknowledged', name: 'C' }]),
    ]
    const moves: OptimisticMove[] = [{ rowId: 'a', to: 'acknowledged' }]
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)

    const pending = out.find((s) => s.taxonomy.id === 'pending')!
    const ack = out.find((s) => s.taxonomy.id === 'acknowledged')!
    expect(pending.rows.map((r) => r.id)).toEqual(['b'])
    expect(pending.totalRows).toBe(1) // 2 - 1
    expect(ack.rows.map((r) => r.id)).toEqual(['a', 'c']) // prepended
    expect(ack.rows[0].status).toBe('acknowledged') // patched
    expect(ack.totalRows).toBe(2) // 1 + 1
    expect(syncingRowIds.has('a')).toBe(true)
  })

  it('removes a row when target has no visible section (count -1, no add, not syncing-in-target)', () => {
    const sections = [section('pending', [{ id: 'a', status: 'pending', name: 'A' }])]
    const moves: OptimisticMove[] = [{ rowId: 'a', to: 'deployed' }] // no deployed section here
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)
    const pending = out.find((s) => s.taxonomy.id === 'pending')!
    expect(pending.rows.map((r) => r.id)).toEqual([])
    expect(pending.totalRows).toBe(0)
    expect(syncingRowIds.has('a')).toBe(false) // no visible target to dim
  })

  it('removes a row on a null target (Delete)', () => {
    const sections = [section('pending', [{ id: 'a', status: 'pending', name: 'A' }])]
    const moves: OptimisticMove[] = [{ rowId: 'a', to: null }]
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)
    expect(out[0].rows).toEqual([])
    expect(out[0].totalRows).toBe(0)
    expect(syncingRowIds.has('a')).toBe(false)
  })

  it('floors totalRows at 0 when the source count is already 0', () => {
    const sections = [section('pending', [{ id: 'a', status: 'pending', name: 'A' }], 0)]
    const moves: OptimisticMove[] = [{ rowId: 'a', to: null }]
    const { sections: out } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)
    expect(out[0].totalRows).toBe(0) // not -1
  })

  it('is a no-op for a move whose rowId is not in any server section', () => {
    const sections = [section('pending', [{ id: 'a', status: 'pending', name: 'A' }])]
    const moves: OptimisticMove[] = [{ rowId: 'zzz', to: 'acknowledged' }]
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)
    expect(out[0].rows.map((r) => r.id)).toEqual(['a'])
    expect(out[0].totalRows).toBe(1)
    expect(syncingRowIds.size).toBe(0)
  })

  it('applies multiple concurrent moves correctly', () => {
    const sections = [
      section('pending', [
        { id: 'a', status: 'pending', name: 'A' },
        { id: 'b', status: 'pending', name: 'B' },
      ]),
      section('flagged', []),
      section('acknowledged', []),
    ]
    const moves: OptimisticMove[] = [
      { rowId: 'a', to: 'acknowledged' },
      { rowId: 'b', to: 'flagged' },
    ]
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)
    expect(out.find((s) => s.taxonomy.id === 'pending')!.rows).toEqual([])
    expect(out.find((s) => s.taxonomy.id === 'flagged')!.rows.map((r) => r.id)).toEqual(['b'])
    expect(out.find((s) => s.taxonomy.id === 'acknowledged')!.rows.map((r) => r.id)).toEqual(['a'])
    expect(syncingRowIds.has('a')).toBe(true)
    expect(syncingRowIds.has('b')).toBe(true)
  })

  it('last move wins for placement when the same rowId moves twice', () => {
    const sections = [
      section('pending', [{ id: 'a', status: 'pending', name: 'A' }]),
      section('flagged', []),
      section('acknowledged', []),
    ]
    const moves: OptimisticMove[] = [
      { rowId: 'a', to: 'flagged' },
      { rowId: 'a', to: 'acknowledged' },
    ]
    const { sections: out, syncingRowIds } = applyOptimisticMoves(sections, moves, getRowId, applyStatus)
    expect(out.find((s) => s.taxonomy.id === 'flagged')!.rows).toEqual([])
    expect(out.find((s) => s.taxonomy.id === 'acknowledged')!.rows.map((r) => r.id)).toEqual(['a'])
    expect(syncingRowIds.has('a')).toBe(true)
  })

  it('does not mutate the input sections array or rows', () => {
    const rowA = { id: 'a', status: 'pending', name: 'A' }
    const sections = [section('pending', [rowA]), section('acknowledged', [])]
    const snapshot = JSON.parse(JSON.stringify(sections))
    applyOptimisticMoves(sections, [{ rowId: 'a', to: 'acknowledged' }], getRowId, applyStatus)
    expect(sections).toEqual(snapshot) // unchanged
    expect(rowA.status).toBe('pending') // original row not patched in place
  })

  // Catches: a flagged back-to-duty request vanishing into the 'Other' flagged list (two sections share the status).
  it('sectionFor routes a row moved to a status into the section it names, not the section whose id is that status', () => {
    const sections = [
      section('rbtd_pending', [{ id: 'a', status: 'pending', name: 'A' }]),
      section('rbtd_flagged', []),
      section('flagged', []),
    ]
    const { sections: out } = applyOptimisticMoves(
      sections, [{ rowId: 'a', to: 'flagged' }], getRowId, applyStatus, (_row, to) => `rbtd_${to}`,
    )
    expect(out.find((s) => s.taxonomy.id === 'rbtd_flagged')!.rows.map((r) => r.id)).toEqual(['a'])
    expect(out.find((s) => s.taxonomy.id === 'rbtd_flagged')!.rows[0].status).toBe('flagged') // applyStatus still gets the STATUS
    expect(out.find((s) => s.taxonomy.id === 'flagged')!.rows).toEqual([])
  })

  // Catches: other shell pages changing behaviour (no sectionFor ⇒ target = status id).
  it('without sectionFor the row lands in the section whose id is the status', () => {
    const sections = [section('pending', [{ id: 'a', status: 'pending', name: 'A' }]), section('flagged', [])]
    const { sections: out } = applyOptimisticMoves(sections, [{ rowId: 'a', to: 'flagged' }], getRowId, applyStatus)
    expect(out.find((s) => s.taxonomy.id === 'flagged')!.rows.map((r) => r.id)).toEqual(['a'])
  })
})
