import { describe, it, expect } from 'vitest'
import { buildOverdueSections } from './overdue-sections'
import type { OverdueRow } from './loader'

function rows(n: number, status: OverdueRow['status']): OverdueRow[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${status}-${i}`, email: null, accountIds: [], accountEmails: [], guardName: `Guard ${i}`, guardCode: null,
    detachmentId: null, detachmentName: null, lastSubmittedAt: null, daysOverdue: null, lastNudgedAt: null,
    emailFailed: false, status, employeeId: null,
  })) as unknown as OverdueRow[]
}

const overdue = (s: ReturnType<typeof buildOverdueSections>) => s.find((x) => x.taxonomy.id === 'overdue')!

describe('buildOverdueSections page size', () => {
  const all = rows(40, 'overdue')

  it('defaults to 15 rows a page when ?per_page= is absent or not an allowed choice', () => {
    expect(overdue(buildOverdueSections(all, {}, null)).rows).toHaveLength(15)
    expect(overdue(buildOverdueSections(all, { per_page: '7' }, null)).rows).toHaveLength(15)
    expect(overdue(buildOverdueSections(all, { per_page: 'abc' }, null)).perPage).toBe(15)
  })

  it('honours a picked size and carries it in the Next link', () => {
    const s = overdue(buildOverdueSections(all, { per_page: '25' }, null))
    expect(s.rows).toHaveLength(25)
    expect(s.nextHref).toContain('per_page=25')
    expect(s.nextHref).toContain('overdue_page=2')
  })

  it('clamps a page past the end to the last real page', () => {
    const s = overdue(buildOverdueSections(all, { overdue_page: '99' }, null))
    expect(s.page).toBe(3)
    expect(s.rows).toHaveLength(10)
    expect(s.nextHref).toBeNull()
  })

  it('carries the applied guard search in the Next and Prev links', () => {
    const s = overdue(buildOverdueSections(all, { q: 'guard 1', overdue_page: '2' }, null))
    expect(new URLSearchParams(s.nextHref ?? '').get('q')).toBe('guard 1')
    expect(new URLSearchParams(s.prevHref ?? '').get('q')).toBe('guard 1')
  })
})
