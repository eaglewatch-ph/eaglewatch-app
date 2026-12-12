import { describe, expect, it } from 'vitest'
import { dedupePaperTrail } from './load-paper-trail-suggestions'

const row = (reported_by: string | null, id: string | null, received_by: string | null) => ({
  reported_by, reported_by_employee_id: id, received_by,
})

describe('dedupePaperTrail', () => {
  it('returns empty lists for no rows', () => {
    expect(dedupePaperTrail([])).toEqual({ reporters: [], receivers: [] })
  })

  it('keeps most-recent-first order and dedupes reporters by employee id', () => {
    const out = dedupePaperTrail([
      row('Ana Cruz', 'e1', null),
      row('Dan Nilda', 'e2', null),
      row('Ana M. Cruz', 'e1', null), // same employee, older spelling
    ])
    expect(out.reporters).toEqual([
      { employeeId: 'e1', name: 'Ana Cruz' },
      { employeeId: 'e2', name: 'Dan Nilda' },
    ])
  })

  it('dedupes typed names case- and space-insensitively when there is no employee id', () => {
    const out = dedupePaperTrail([
      row('Col.  Dela Rosa', null, 'Maria Santos'),
      row('col. dela rosa ', null, 'MARIA  santos'),
    ])
    expect(out.reporters).toEqual([{ employeeId: null, name: 'Col. Dela Rosa' }])
    expect(out.receivers).toEqual([{ employeeId: null, name: 'Maria Santos' }])
  })

  it('does not merge an employee-id reporter with a same-named typed reporter', () => {
    const out = dedupePaperTrail([row('Ana Cruz', 'e1', null), row('Ana Cruz', null, null)])
    expect(out.reporters).toHaveLength(2)
  })

  it('skips blank and whitespace-only names', () => {
    const out = dedupePaperTrail([row('  ', 'e1', ''), row(null, null, '   '), row('Ben', null, 'Cy')])
    expect(out.reporters).toEqual([{ employeeId: null, name: 'Ben' }])
    expect(out.receivers).toEqual([{ employeeId: null, name: 'Cy' }])
  })

  it('caps each list at 6', () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(`Reporter ${i}`, null, `Receiver ${i}`))
    const out = dedupePaperTrail(rows)
    expect(out.reporters.map((r) => r.name)).toEqual(Array.from({ length: 6 }, (_, i) => `Reporter ${i}`))
    expect(out.receivers).toHaveLength(6)
  })
})
