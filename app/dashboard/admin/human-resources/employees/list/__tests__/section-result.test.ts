import { describe, expect, it } from 'vitest'
import type { EmployeeRow } from '../employee-config'
import { failAllSections, sectionFromReads } from '../section-result'

const toRow = (r: { id: string }) => ({ id: r.id }) as EmployeeRow

describe('employees list section shaping', () => {
  it('a failed rows read or a failed head-count marks the section loadFailed, never an empty "0 employees"', () => {
    // Before: both errors were ignored, so a database blip showed an empty table and "0".
    const rowsErr = sectionFromReads('all', 1, { data: null, error: { code: '57014' } }, { count: 5 }, toRow)
    expect(rowsErr).toMatchObject({ loadFailed: true, rows: [], totalRows: 0 })
    const countErr = sectionFromReads('all', 2, { data: [{ id: 'a' }] }, { count: null, error: { code: '57014' } }, toRow)
    expect(countErr).toMatchObject({ loadFailed: true, rows: [], totalRows: 0, page: 2 })
    // A reply with rows but no count and no error must not become a successful "0" that hides the rows.
    const noCount = sectionFromReads('all', 1, { data: [{ id: 'a' }], error: null }, { count: null, error: null }, toRow)
    expect(noCount).toMatchObject({ loadFailed: true, rows: [], totalRows: 0 })
  })

  it('allow: healthy reads give the rows and the total, with no loadFailed flag', () => {
    const ok = sectionFromReads('all', 1, { data: [{ id: 'a' }], error: null }, { count: 41, error: null }, toRow)
    expect(ok.loadFailed).toBeUndefined()
    expect(ok.totalRows).toBe(41)
    expect(ok.rows).toHaveLength(1)
  })

  it('a cohort facet whose loader failed marks every section failed, not empty', () => {
    // Before: the null cohort set collapsed to zero rows and read "no employees match".
    const out = failAllSections([{ sectionId: 'all', rows: [], totalRows: 0, page: 1 }])
    expect(out.every((s) => s.loadFailed)).toBe(true)
  })
})
