import { beforeEach, describe, expect, it, vi } from 'vitest'

// The dashboard card counts today's Beyond 12 reports. Supervisor-filed rows carry their own clock moments and detachment; old
// guard-filed rows carry start/end times and the guard's current detachment.

let rows: unknown[] = []
const selects: string[] = []
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-15' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['eq', 'order', 'limit']) c[m] = () => c
      c.select = (cols: string) => { selects.push(cols); return c }
      c.then = (res: (v: unknown) => unknown) => res({ data: rows, error: null })
      return c
    },
  }),
}))

import { getBeyond12HourBreachesData } from '../beyond-12-hour-breaches'

const base = { incident_date: '2026-11-15', review_status: 'pending', created_at: '2026-11-15T01:00:00Z' }

beforeEach(() => { rows = []; selects.length = 0 })

describe('getBeyond12HourBreachesData', () => {
  it('selects the new columns and the report\'s own detachment (qualified embeds)', async () => {
    await getBeyond12HourBreachesData()
    expect(selects[0]).toContain('filed_via')
    expect(selects[0]).toContain('regular_end_at')
    expect(selects[0]).toContain('time_out_at')
    expect(selects[0]).toContain('detachment:detachments!detachment_id(name)')
    expect(selects[0]).toContain('guard:employees!guard_id(')
  })

  it('mixes supervisor and old guard rows: durations and detachments come from the right source, count unchanged', async () => {
    rows = [
      {
        ...base, id: 'sup-1', filed_via: 'supervisor', start_time: null, end_time: null,
        regular_end_at: '2026-11-14T23:00:00Z', time_out_at: '2026-11-14T23:34:00Z',
        detachment: { name: 'Report Detachment' },
        guard: { id: 'g1', full_name: 'SG Cruz, Ramon', detachment: { id: 'd2', name: 'Guard Current Detachment' } },
      },
      {
        ...base, id: 'old-1', filed_via: 'guard', start_time: '19:00:00', end_time: '07:30:00',
        regular_end_at: null, time_out_at: null, detachment: null,
        guard: { id: 'g2', full_name: 'SG Garcia, Leo', detachment: { id: 'd3', name: 'Old Row Detachment' } },
      },
      { ...base, id: 'sup-2', filed_via: 'supervisor', start_time: null, end_time: null, regular_end_at: null, time_out_at: null, detachment: { name: 'Report Detachment' }, guard: null },
    ]
    const card = await getBeyond12HourBreachesData()
    expect(card.heroNum).toBe(3)
    expect(card.items.map((i) => [i.id, i.subText, i.rightLabel])).toEqual([
      ['sup-1', 'Report Detachment', '34 min'],
      ['old-1', 'Old Row Detachment', '12h 30m'],
      ['sup-2', 'Report Detachment', '—'],
    ])
  })
})
