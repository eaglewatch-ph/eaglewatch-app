import { describe, it, expect } from 'vitest'
import { toLineItems } from '@/lib/dmc/line-items'
import type { DmcGuardRow } from '@/lib/dmc/types'

const DOC_ID = 'doc-uuid-1'

const baseGuard: DmcGuardRow = {
  guardId: 'guard-uuid-1',
  guardCode: 'EWI-001',
  last: 'Reyes',
  first: 'Juan',
  mi: 'D',
  shift: 'DS',
  byDate: { '2026-05-01': 8, '2026-05-02': null, '2026-05-03': 10 },
  reg: 18,
  ot: 2,
  total: 20,
}

describe('toLineItems', () => {
  it('returns one insert row per guard', () => {
    const result = toLineItems(DOC_ID, [baseGuard])
    expect(result).toHaveLength(1)
  })

  it('maps dmc_document_id correctly', () => {
    const [row] = toLineItems(DOC_ID, [baseGuard])
    expect(row.dmc_document_id).toBe(DOC_ID)
  })

  it('maps guard identity fields', () => {
    const [row] = toLineItems(DOC_ID, [baseGuard])
    expect(row.guard_id).toBe('guard-uuid-1')
    expect(row.guard_code).toBe('EWI-001')
    expect(row.last_name).toBe('Reyes')
    expect(row.first_name).toBe('Juan')
    expect(row.mi).toBe('D')
    expect(row.shift).toBe('DS')
  })

  it('maps reg / ot / total correctly', () => {
    const [row] = toLineItems(DOC_ID, [baseGuard])
    expect(row.reg).toBe(18)
    expect(row.ot).toBe(2)
    expect(row.total).toBe(20)
  })

  it('maps byDate → by_date (preserving null day-offs)', () => {
    const [row] = toLineItems(DOC_ID, [baseGuard])
    expect(row.by_date).toEqual({ '2026-05-01': 8, '2026-05-02': null, '2026-05-03': 10 })
  })

  it('handles multiple guards and preserves order', () => {
    const guard2: DmcGuardRow = {
      ...baseGuard,
      guardId: 'guard-uuid-2',
      guardCode: 'EWI-002',
      last: 'Santos',
      first: 'Maria',
      mi: 'L',
      shift: 'NS',
      byDate: { '2026-05-01': 8 },
      reg: 8,
      ot: 0,
      total: 8,
    }
    const result = toLineItems(DOC_ID, [baseGuard, guard2])
    expect(result).toHaveLength(2)
    expect(result[0].guard_code).toBe('EWI-001')
    expect(result[1].guard_code).toBe('EWI-002')
  })

  it('returns empty array for empty guards list', () => {
    expect(toLineItems(DOC_ID, [])).toEqual([])
  })

  it('uses a different documentId when provided', () => {
    const [row] = toLineItems('other-doc-uuid', [baseGuard])
    expect(row.dmc_document_id).toBe('other-doc-uuid')
  })
})
