import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Calendar reader. A transfer has no end date, so every approved transfer ever filed used to pass the window filter:
// it showed as an empty guard row, inflated "guards · bars", and used up the 500-row cap oldest-first.
const rec = vi.hoisted(() => ({ calls: [] as Array<[string, ...unknown[]]>, result: { data: [] as unknown[], error: null as unknown } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (...a: unknown[]) => {
      rec.calls.push(['from', ...a])
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'lte', 'gte', 'or', 'order', 'limit']) q[m] = (...b: unknown[]) => { rec.calls.push([m, ...b]); return q }
      q.then = (res: (v: unknown) => unknown) => Promise.resolve(rec.result).then(res)
      return q
    },
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-12' }))

import CalendarTab from '@/components/admin/queue-page/CalendarTab'
import { CALENDAR_CAP, getCalendarData, inCalendarWindow } from '../calendar-data'
import CalendarBranch from '../CalendarBranch'

const row = (over: Record<string, unknown>) => ({
  id: 'r', request_type: 'vacation_leave', start_date: '2026-12-14', end_date: '2026-12-16', reason: null,
  subject_guard_id: 'g1', detachment_id: 'd1', employees: { full_name: 'Juan Dela Cruz', guard_code: 'G1' }, detachments: { name: 'Det One' }, ...over,
})
const called = (m: string) => rec.calls.filter(([n]) => n === m)

describe('calendar reader window', () => {
  beforeEach(() => { rec.calls = []; rec.result = { data: [], error: null } })

  it('an old approved transfer is not in the Calendar (no empty guard row)', async () => {
    rec.result = { data: [row({ id: 'old', request_type: 'transfer', start_date: '2026-03-01', end_date: null, subject_guard_id: 'old-guard' }), row({ id: 'vl' })], error: null }
    const data = await getCalendarData(null, 30)
    expect(data.rows.map((r) => r.guard_id)).toEqual(['g1'])
    // The SQL filter keeps old transfers out of the read too, so they cannot use up the cap.
    const or = String(called('or')[0][1])
    expect(or).toContain('and(request_type.eq.transfer,start_date.gte.2026-12-12)')
    expect(or).not.toContain('end_date.is.null')
  })

  it('allow: a transfer dated inside the horizon and a running leave both show', async () => {
    rec.result = { data: [row({ id: 't', request_type: 'transfer', start_date: '2026-12-20', end_date: null, subject_guard_id: 'g2' }), row({ id: 'vl', start_date: '2026-12-01', end_date: '2026-12-13' })], error: null }
    const data = await getCalendarData(null, 30)
    expect(data.rows.map((r) => r.guard_id).sort()).toEqual(['g1', 'g2'])
  })

  it('the request-type filter reaches the read', async () => {
    await getCalendarData('d9', 30, 'transfer')
    expect(called('eq')).toEqual(expect.arrayContaining([['eq', 'request_type', 'transfer'], ['eq', 'detachment_id', 'd9']]))
  })

  it('says so when more than the cap matched, and keeps only the first rows', async () => {
    rec.result = { data: Array.from({ length: CALENDAR_CAP + 1 }, (_, i) => row({ id: `r${i}`, subject_guard_id: `g${i}` })), error: null }
    const data = await getCalendarData(null, 30)
    expect(data.truncated).toBe(true)
    expect(data.rows).toHaveLength(CALENDAR_CAP)
    rec.result = { data: [row({})], error: null }
    expect((await getCalendarData(null, 30)).truncated).toBe(false)
  })

  it('orders by start date then id, so the first rows at the cap are the same on every read', async () => {
    await getCalendarData(null, 30)
    expect(called('order').map(([, col]) => col)).toEqual(['start_date', 'id'])
  })

  it('a failed read throws instead of drawing an empty calendar', async () => {
    rec.result = { data: null as never, error: { message: 'boom' } }
    await expect(getCalendarData(null, 30)).rejects.toThrow()
  })

  it('inCalendarWindow: transfers by their one date, leave by overlap', () => {
    const end = '2026-01-10'
    const t = (start_date: string) => ({ request_type: 'transfer', start_date, end_date: null })
    expect(inCalendarWindow(t('2026-01-05'), '2026-01-01', end)).toBe(true)
    expect(inCalendarWindow(t('2025-12-31'), '2026-01-01', end)).toBe(false)
    expect(inCalendarWindow(t('2026-01-11'), '2026-01-01', end)).toBe(false)
    expect(inCalendarWindow({ request_type: 'vacation_leave', start_date: '2025-12-20', end_date: '2026-01-01' }, '2026-01-01', end)).toBe(true)
    expect(inCalendarWindow({ request_type: 'vacation_leave', start_date: '2025-12-20', end_date: '2025-12-31' }, '2026-01-01', end)).toBe(false)
  })
})

// The row's site link put a DETACHMENT id into the store edit page (/master-lists/stores/<store id>), so it always ended on "not found".
describe('calendar site link', () => {
  beforeEach(() => { rec.calls = []; rec.result = { data: [row({})], error: null } })

  // The element the server component returned: find the grid it hands its rows to.
  const gridRows = (node: unknown): { href?: string }[] | null => {
    if (Array.isArray(node)) return node.reduce<{ href?: string }[] | null>((found, n) => found ?? gridRows(n), null)
    if (!node || typeof node !== 'object') return null
    const el = node as { type?: unknown; props?: { children?: unknown; config?: { rows: { href?: string }[] } } }
    return el.type === CalendarTab ? el.props!.config!.rows : gridRows(el.props?.children)
  }

  it('goes to the detachment page', async () => {
    const tree = await CalendarBranch({ detachmentId: null, daysAhead: 30 })
    expect(gridRows(tree)!.map((r) => r.href)).toEqual(['/dashboard/admin/clients/detachments/d1'])
  })
})
