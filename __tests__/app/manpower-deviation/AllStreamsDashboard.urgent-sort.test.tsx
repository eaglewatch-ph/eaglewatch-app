import { describe, it, expect } from 'vitest'
import { sortUrgent } from '@/app/dashboard/admin/manhour/manpower-deviation/AllStreamsDashboard'

const rows = [
  { id: '1', stream: 'extensions' as const, daysPending: 3, label: 'A' },
  { id: '2', stream: 'unmanned'   as const, daysPending: 7, label: 'B' },
  { id: '3', stream: 'undertime'  as const, daysPending: 1, label: 'C' },
  { id: '4', stream: 'extensions' as const, daysPending: 5, label: 'D' },
  { id: '5', stream: 'unmanned'   as const, daysPending: 2, label: 'E' },
  { id: '6', stream: 'extensions' as const, daysPending: 8, label: 'F' },
]

describe('sortUrgent', () => {
  it('returns top 5 by daysPending DESC', () => {
    const top = sortUrgent(rows, 5)
    expect(top).toHaveLength(5)
    expect(top.map((r) => r.id)).toEqual(['6', '2', '4', '1', '5'])
  })

  it('limits output to N', () => {
    expect(sortUrgent(rows, 2)).toHaveLength(2)
  })

  it('returns fewer when input has fewer', () => {
    expect(sortUrgent(rows.slice(0, 2), 5)).toHaveLength(2)
  })

  it('does not mutate the input array', () => {
    const original = rows.slice()
    sortUrgent(rows, 3)
    expect(rows).toEqual(original)
  })
})
