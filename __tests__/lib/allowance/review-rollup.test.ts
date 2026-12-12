import { describe, test, expect } from 'vitest'
import { rollUpByClient, buildClientRollups, type RollupInputRow, type RollupSourceRow, type ReviewFilters } from '@/lib/allowance/review-filters'

// Each row is a different person unless the test names one (employee_id), so "rows" and "people" agree by default.
let seq = 0
// A row's pool_key defaults to its own detachment (an unpooled site).
function row(partial: Partial<RollupInputRow>): RollupInputRow {
  return {
    detachment_id: 'det-1',
    pool_key: partial.detachment_id ?? 'det-1',
    employee_id: `emp-${++seq}`,
    client_id: 'c-1',
    client_name: 'Acme',
    standard: null,
    client_subsidized: null,
    agency_subsidized: null,
    total_actual: null,
    excess_lacking: null,
    ...partial,
  }
}

describe('rollUpByClient', () => {
  test('groups rows by client_id and sums amounts', () => {
    const result = rollUpByClient([
      row({ client_id: 'c-1', client_name: 'Acme', detachment_id: 'd1', client_subsidized: '100', agency_subsidized: '200', total_actual: 300, excess_lacking: 50 }),
      row({ client_id: 'c-1', client_name: 'Acme', detachment_id: 'd2', client_subsidized: '150', agency_subsidized: '250', total_actual: 400, excess_lacking: -30 }),
      row({ client_id: 'c-2', client_name: 'Beta', detachment_id: 'd3', client_subsidized: '500', agency_subsidized: '0', total_actual: 500, excess_lacking: 100 }),
    ])

    expect(result).toHaveLength(2)
    const acme = result.find((r) => r.client_id === 'c-1')!
    expect(acme.client_name).toBe('Acme')
    expect(acme.detachment_count).toBe(2)
    expect(acme.supervisor_count).toBe(2)
    expect(acme.total_client).toBe(250)
    expect(acme.total_agency).toBe(450)
    expect(acme.total_actual).toBe(700)
    expect(acme.total_excess).toBe(20)
  })

  test('sums numeric standard values; "Pro-Rated" contributes 0', () => {
    const result = rollUpByClient([
      row({ client_id: 'c-1', standard: '1000' }),
      row({ client_id: 'c-1', standard: 'Pro-Rated' }),
      row({ client_id: 'c-1', standard: null }),
      row({ client_id: 'c-1', standard: '2000' }),
    ])
    expect(result[0].total_standard).toBe(3000)
  })

  test('null and non-numeric amounts treated as 0', () => {
    const result = rollUpByClient([
      row({ client_id: 'c-1', client_subsidized: null, agency_subsidized: 'oops', total_actual: null, excess_lacking: null }),
    ])
    expect(result[0].total_client).toBe(0)
    expect(result[0].total_agency).toBe(0)
    expect(result[0].total_actual).toBe(0)
    expect(result[0].total_excess).toBe(0)
  })

  test('counts unique detachments per client (not total rows)', () => {
    const result = rollUpByClient([
      row({ client_id: 'c-1', detachment_id: 'd1' }),
      row({ client_id: 'c-1', detachment_id: 'd1' }),  // same detachment, 2 different supervisors
      row({ client_id: 'c-1', detachment_id: 'd2' }),
    ])
    expect(result[0].detachment_count).toBe(2)
    expect(result[0].supervisor_count).toBe(3)
  })

  test('rows with null client_id grouped under a single "Unassigned" bucket', () => {
    const result = rollUpByClient([
      row({ client_id: null, client_name: '', total_actual: 100 }),
      row({ client_id: null, client_name: '', total_actual: 200 }),
    ])
    expect(result).toHaveLength(1)
    expect(result[0].client_id).toBeNull()
    expect(result[0].client_name).toBe('(Unassigned)')
    expect(result[0].total_actual).toBe(300)
  })

  test('sorts clients by total_client desc', () => {
    const result = rollUpByClient([
      row({ client_id: 'a', client_name: 'A', client_subsidized: '100' }),
      row({ client_id: 'b', client_name: 'B', client_subsidized: '300' }),
      row({ client_id: 'c', client_name: 'C', client_subsidized: '200' }),
    ])
    expect(result.map((r) => r.client_id)).toEqual(['b', 'c', 'a'])
  })

  test('empty input returns empty array', () => {
    expect(rollUpByClient([])).toEqual([])
  })
})

// "# Sup." counts PEOPLE once per pool (main + its subs), not assignment rows — the same "one person across the pool" rule
// pool-scope.ts applies to sibling lists (R2). A plain detachment is its own pool. Display only: the money columns don't move.
describe('rollUpByClient supervisor_count — each person once per pool', () => {
  const mainRow = (emp: string) => row({ detachment_id: 'main', pool_key: 'main', employee_id: emp })
  const subRow = (det: string, emp: string) => row({ detachment_id: det, pool_key: 'main', employee_id: emp })

  test('one DC assigned on the main and both subs counts once', () => {
    const [c] = rollUpByClient([mainRow('dc'), subRow('s1', 'dc'), subRow('s2', 'dc')])
    expect(c.supervisor_count).toBe(1)
    expect(c.detachment_count).toBe(3)   // detachments are still counted one by one
  })

  test('two people across one pool count twice, however many detachments each is on', () => {
    const [c] = rollUpByClient([mainRow('a'), subRow('s1', 'a'), subRow('s1', 'b'), subRow('s2', 'b')])
    expect(c.supervisor_count).toBe(2)
  })

  test('the key is pool membership, not allowance pooling: a reliever (pool: null) on the main and a sub counts once', () => {
    const reliever = (det: string) => ({ ...row({ detachment_id: det, pool_key: 'main', employee_id: 'sr' }), pool: null })
    expect(rollUpByClient([reliever('main'), reliever('s1')])[0].supervisor_count).toBe(1)
  })

  test('the same person at two separate (unpooled) detachments counts once per detachment', () => {
    const [c] = rollUpByClient([row({ detachment_id: 'd1', employee_id: 'x' }), row({ detachment_id: 'd2', employee_id: 'x' })])
    expect(c.supervisor_count).toBe(2)
  })

  test('a duplicate assignment row of one person at one detachment counts once', () => {
    expect(rollUpByClient([row({ detachment_id: 'd1', employee_id: 'x' }), row({ detachment_id: 'd1', employee_id: 'x' })])[0].supervisor_count).toBe(1)
  })

  test('pools are counted per client bucket and money is unchanged', () => {
    const rows = [
      { ...mainRow('dc'), client_subsidized: '100', total_actual: 100 },
      { ...subRow('s1', 'dc'), client_subsidized: '50', total_actual: 50 },
      row({ client_id: 'c-2', client_name: 'Beta', detachment_id: 'b1', employee_id: 'dc', client_subsidized: '10', total_actual: 10 }),
    ]
    const out = rollUpByClient(rows)
    expect(out.map((c) => [c.client_id, c.supervisor_count, c.total_client, c.total_actual])).toEqual([['c-1', 1, 150, 150], ['c-2', 1, 10, 10]])
  })

  test('buildClientRollups: a filter keeping only sub rows still counts their people once', () => {
    const f: ReviewFilters = { tab: 'by-client', clientId: null, city: 'makati', position: null, nonzeroOnly: false, asOf: '2026-10-19' }
    const src = (r: RollupInputRow, city: string): RollupSourceRow => ({ ...r, city, position: 'Detachment Commander' })
    const { visible } = buildClientRollups([src(mainRow('dc'), 'Pasig'), src(subRow('s1', 'dc'), 'Makati'), src(subRow('s2', 'dc'), 'Makati')], f)
    expect(visible[0].supervisor_count).toBe(1)
  })
})
