import { describe, it, expect, vi } from 'vitest'
import {
  buildExpiryDays,
  sortExpiryItems,
  type ExpiryItem,
} from '../expiry-calendar-pure'

const TODAY = '2026-06-11' // a Thursday

const mocks = vi.hoisted(() => ({ docRows: [] as any[] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const q: any = {}
      for (const m of ['select', 'gte', 'lte', 'order', 'not', 'eq', 'in']) q[m] = () => q
      q.limit = async () => ({ data: table === 'employee_document_records' ? mocks.docRows : [], error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}) }))
vi.mock('@/lib/dashboard/rbac-visibility', () => ({ canSeeClassification: (_a: unknown, c: string) => c === 'operations' }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-06-11' }))
import { getExpiryCalendar } from '../expiry-calendar'

const item = (over: Partial<ExpiryItem> = {}): ExpiryItem => ({
  id: 'x1',
  source: 'document',
  date: TODAY,
  label: 'NBI Clearance',
  subject: 'Juan Cruz',
  href: '/dashboard/admin/deployment/expiring-files?window=7',
  ...over,
})

describe('buildExpiryDays', () => {
  it('returns exactly 7 consecutive days starting today', () => {
    const days = buildExpiryDays([], TODAY)
    expect(days).toHaveLength(7)
    expect(days[0].date).toBe('2026-06-11')
    expect(days[6].date).toBe('2026-06-17')
    expect(days[0].isToday).toBe(true)
    expect(days[1].isToday).toBe(false)
  })

  it('labels days with noon-UTC-anchored DOW + month-day', () => {
    const days = buildExpiryDays([], TODAY)
    expect(days[0].dowLabel).toBe('Thu')
    expect(days[0].dayLabel).toBe('Jun 11')
    expect(days[6].dowLabel).toBe('Wed')
    expect(days[6].dayLabel).toBe('Jun 17')
  })

  it('counts items per day per source', () => {
    const items: ExpiryItem[] = [
      item({ id: 'a', date: '2026-06-11', source: 'document' }),
      item({ id: 'b', date: '2026-06-11', source: 'document' }),
      item({ id: 'c', date: '2026-06-11', source: 'idof' }),
      item({ id: 'd', date: '2026-06-13', source: 'idof' }),
    ]
    const days = buildExpiryDays(items, TODAY)
    expect(days[0].docCount).toBe(2)
    expect(days[0].idofCount).toBe(1)
    expect(days[1].docCount).toBe(0)
    expect(days[2].idofCount).toBe(1)
  })
})

describe('sortExpiryItems', () => {
  it('sorts by date, then documents before idof, then subject A–Z', () => {
    const items: ExpiryItem[] = [
      item({ id: '1', date: '2026-06-13', source: 'idof', subject: 'Zeta Site' }),
      item({ id: '2', date: '2026-06-11', source: 'idof', subject: 'Alpha Site' }),
      item({ id: '3', date: '2026-06-11', source: 'document', subject: 'Pedro Reyes' }),
      item({ id: '4', date: '2026-06-11', source: 'document', subject: 'Ana Lim' }),
    ]
    expect(sortExpiryItems(items).map(i => i.id)).toEqual(['4', '3', '2', '1'])
  })

  it('does not mutate the input array', () => {
    const items = [item({ id: '1', date: '2026-06-13' }), item({ id: '2', date: '2026-06-11' })]
    sortExpiryItems(items)
    expect(items[0].id).toBe('1')
  })
})

describe('getExpiryCalendar documents', () => {
  it('leaves a resignation letter out: its date is a last working day, and the 7-day Records drill-down hides it too', async () => {
    const row = (id: string, key: string) => ({ id, expiry_date: '2026-06-12', employee_id: 'e1', document_types: { label: key, key }, employees: { full_name: 'Juan Cruz', status: 'on_duty' } })
    mocks.docRows = [row('r1', 'nbi_clearance'), row('r2', 'resignation_letter')]
    const data = await getExpiryCalendar()
    expect(data?.items.map((i) => i.id)).toEqual(['doc-r1'])
  })
})
