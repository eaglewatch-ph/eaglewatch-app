import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'

const rates = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ readSupportRates: rates.read }))
vi.mock('@/lib/allowance/tiers', () => ({
  loadActiveTiers: async () => [{ version: 1, effective_from: '2020-01-01', effective_to: null, threshold: 0, amount: 1000, per_guard_addl: 0 }],
}))

import { comparisonDay, loadOrderFacts } from '../facts'

type Rows = Record<string, Record<string, unknown>[]>
/** Answers every read of a table with its rows; `eq` / `in` filters on a column the rows carry are applied. */
const client = (tables: Rows) => ({
  from(table: string) {
    let rows = tables[table] ?? []
    const q: Record<string, unknown> = {}
    const chain = () => q
    Object.assign(q, {
      select: chain, order: chain, is: chain, lte: chain, or: chain,
      in: (column: string, values: unknown[]) => { rows = rows.filter((r) => values.includes(r[column])); return q },
      eq: (column: string, value: unknown) => { rows = rows.filter((r) => r[column] === value); return q },
      range: (from: number, to: number) => Promise.resolve({ data: rows.slice(from, to + 1), error: null, status: 200 }),
    })
    return q
  },
})

const detachment = (id: string) => ({ id, name: `Site ${id}`, status: 'operational', parent_detachment_id: null, end_date: null })
const assigned = (detachment_id: string, employee_id: string, position: string) => ({
  id: `${detachment_id}-${employee_id}`, detachment_id, employee_id, position, shift: 'DS', promotion_order_label: null,
  employees: { full_name: `Sample, ${employee_id}`, status: 'on_duty', is_placeholder: false },
})
const tables: Rows = {
  detachments: [detachment('a'), detachment('b')],
  detachment_supervisors: [assigned('a', 'e1', 'Security Assistant'), assigned('b', 'e2', 'Security Assistant'), assigned('b', 'e3', 'CCTV')],
}

beforeEach(() => { rates.read.mockReset(); rates.read.mockResolvedValue({}) })

describe('loadOrderFacts', () => {
  // A Security Assistant would be printed on an order, or a site with nobody to print would ask for one.
  it('lists no site that has only Security Assistants, and leaves them off a site that has a CCTV', async () => {
    const facts = await loadOrderFacts(client(tables), 'all', '2026-12-30')
    expect(facts.sites.map((s) => [s.id, s.lines.map((l) => l.position)])).toEqual([['b', ['CCTV']]])
  })

  // A lost rate read would freeze an order with blank amounts.
  it('throws when the support rates do not answer', async () => {
    rates.read.mockResolvedValue(null)
    await expect(loadOrderFacts(client(tables), 'all', '2026-12-30')).rejects.toThrow('support role rates')
  })
})

// A pool whose headcount differs by weekday would turn its signed orders amber every weekend.
describe('comparisonDay', () => {
  const line = (sat: number) => ({
    post_type: 'permanent', start_date: null, end_date: null,
    sun_ds_count: 2, mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: sat,
  }) as unknown as IdofEntry

  it('is today for a headcount that is the same every day', () => {
    expect(comparisonDay([line(2)], '2026-12-23', '2026-12-26')).toBe('2026-12-26')
  })

  it('is the latest day with the weekday the order was made on, when the days differ', () => {
    // Made on a Wednesday, read on a Saturday: the Wednesday before.
    expect(comparisonDay([line(3)], '2026-12-16', '2026-12-26')).toBe('2026-12-23')
  })
})
