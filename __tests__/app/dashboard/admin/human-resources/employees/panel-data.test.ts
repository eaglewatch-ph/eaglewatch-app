import { describe, it, expect } from 'vitest'
import { sortRecentActivity } from '@/app/dashboard/admin/human-resources/employees/list/panel-data-helpers'

describe('sortRecentActivity', () => {
  it('puts flagged before pending', () => {
    const items = [
      { status: 'pending' as const, date: '2026-06-01' },
      { status: 'flagged' as const, date: '2026-05-30' },
    ]
    const sorted = sortRecentActivity(items)
    expect(sorted[0].status).toBe('flagged')
  })

  it('puts needs_review between flagged and pending', () => {
    const items = [
      { status: 'pending' as const, date: '2026-06-01' },
      { status: 'needs_review' as const, date: '2026-06-01' },
      { status: 'flagged' as const, date: '2026-06-01' },
    ]
    const sorted = sortRecentActivity(items)
    expect(sorted.map((i) => i.status)).toEqual(['flagged', 'needs_review', 'pending'])
  })

  it('sorts by date descending within the same status', () => {
    const items = [
      { status: 'pending' as const, date: '2026-05-01' },
      { status: 'pending' as const, date: '2026-06-01' },
    ]
    const sorted = sortRecentActivity(items)
    expect(sorted[0].date).toBe('2026-06-01')
  })

  it('puts completed items after active ones', () => {
    const items = [
      { status: 'approved' as const, date: '2026-06-03' },
      { status: 'pending' as const, date: '2026-06-01' },
    ]
    const sorted = sortRecentActivity(items)
    expect(sorted[0].status).toBe('pending')
  })

  it('does not mutate the input', () => {
    const items = [
      { status: 'pending' as const, date: '2026-06-01' },
      { status: 'flagged' as const, date: '2026-06-02' },
    ]
    const copy = [...items]
    sortRecentActivity(items)
    expect(items).toEqual(copy)
  })
})
