import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'

const rates = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ readSupportRates: rates.read }))
const tier = vi.hoisted(() => ({ threshold: 0, amount: 1000 }))
vi.mock('@/lib/allowance/tiers', () => ({
  loadActiveTiers: async () => [{ version: 1, effective_from: '2020-01-01', effective_to: null, per_guard_addl: 0, ...tier }],
}))

import { comparisonDay, loadOrderFacts } from '../facts'
import { buildOrderLines } from '../lines'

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

describe('loadOrderFacts, people and pools', () => {
  // Someone who has left would be printed on a new order.
  it('leaves off a person who is permanently out', async () => {
    const gone = assigned('b', 'e4', 'Supervisor')
    gone.employees.status = 'resigned'
    const facts = await loadOrderFacts(client({ ...tables, detachment_supervisors: [...tables.detachment_supervisors, gone] }), ['b'], '2026-12-30')
    expect(facts.sites[0].lines.map((l) => l.employeeId)).toEqual(['e3'])
  })

  // A sub's order would print the amount of its own few guards, not of the pool its supervisor is judged on.
  it('gives a sub the standard of the whole pool', async () => {
    Object.assign(tier, { threshold: 21, amount: 3000 })
    const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    const posts = (detachment_id: string, n: number) => ({
      id: detachment_id, detachment_id, post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
      ...Object.fromEntries(days.flatMap((d) => [[`${d}_ds_count`, n], [`${d}_ns_count`, n]])),
    })
    const pool: Rows = {
      detachments: [detachment('m'), { ...detachment('s'), parent_detachment_id: 'm' }, { ...detachment('t'), parent_detachment_id: 'm' }],
      detachment_supervisors: ['m', 's', 't'].map((d) => assigned(d, 'dc', 'Detachment Commander')),
      idof_entries: [posts('s', 8), posts('t', 5)],
    }
    const facts = await loadOrderFacts(client(pool), ['s'], '2026-12-30')
    expect(facts.standardFor(['s'], 'dc', '2026-12-30')).toBe('3000.00')
    Object.assign(tier, { threshold: 0, amount: 1000 })
  })
})

describe('loadOrderFacts, a sub-only order', () => {
  // The standard would be printed over the amount recorded for someone counted on the main.
  it('prints what is recorded on the main, and the standard only with nothing recorded there', async () => {
    Object.assign(tier, { amount: 3000 })
    const pool: Rows = {
      detachments: [detachment('m'), { ...detachment('s'), parent_detachment_id: 'm' }],
      detachment_supervisors: ['m', 's'].map((d) => assigned(d, 'dc', 'Detachment Commander')),
      idof_entries: [{
        id: 'p', detachment_id: 's', post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
        ...Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].flatMap((d) => [[`${d}_ds_count`, 8], [`${d}_ns_count`, 8]])),
      }],
    }
    const recorded = { id: 'r1', detachment_id: 'm', employee_id: 'dc', client_subsidized: '2700', agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2025-01-01' }
    const printed = async (rows: Rows) => {
      const facts = await loadOrderFacts(client(rows), ['s'], '2026-12-30')
      return buildOrderLines(facts.sites, (ids, id) => facts.standardFor(ids, id, '2026-12-30')).printed
    }
    expect(await printed({ ...pool, detachment_supervisor_allowance: [recorded] })).toEqual([expect.objectContaining({ amount: '2700.00', source: 'recorded' })])
    expect(await printed(pool)).toEqual([expect.objectContaining({ amount: '3000.00', source: 'standard' })])
    Object.assign(tier, { amount: 1000 })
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
