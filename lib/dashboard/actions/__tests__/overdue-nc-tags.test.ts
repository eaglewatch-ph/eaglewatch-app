// getOverdueNcTagsData: each top-3 row shows days PAST THE TARGET DATE (same number as the NC tags page's
// "Overdue · Nd" chip and the card's "Days Overdue" CSV column), not days since the tag was made.
// Synthetic rows through a mocked fetchAllRows; the clock is pinned (PHT day 2026-12-10).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state: { rows: Record<string, unknown>[] } = { rows: [] }

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-10' }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => state.rows }))

import { getOverdueNcTagsData } from '../overdue-nc-tags'

const row = (id: string, tag_date: string, target_date: string) => ({
  id, employee_id: `e-${id}`, tag_date, target_date,
  label: { label: 'Late report' },
  employee: { full_name: `Guard ${id}`, guard_code: null },
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-10T04:00:00Z')) // 12:00 PHT
})
afterEach(() => { vi.useRealTimers() })

describe('getOverdueNcTagsData (days past target, not days since tag)', () => {
  it('a tag made 30 days ago but due 3 days ago shows 3d / ok', async () => {
    state.rows = [row('a', '2026-11-10', '2026-12-07')]
    const r = await getOverdueNcTagsData()
    expect(r.items[0].rightLabel).toBe('3d')
    expect(r.items[0].rightSeverity).toBe('ok')
  })

  it('keeps the 7 / 14 day thresholds on days past target', async () => {
    state.rows = [
      row('a', '2026-12-01', '2026-12-03'), // 7 days past
      row('b', '2026-12-01', '2026-11-26'), // 14 days past
    ]
    const r = await getOverdueNcTagsData()
    expect(r.items.map(i => [i.rightLabel, i.rightSeverity])).toEqual([['7d', 'warn'], ['14d', 'danger']])
  })
})
