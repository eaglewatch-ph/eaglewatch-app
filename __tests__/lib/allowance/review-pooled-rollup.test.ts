import { describe, it, expect } from 'vitest'
import { buildClientRollups, type RollupSourceRow, type ReviewFilters } from '@/lib/allowance/review-filters'

const f = (over: Partial<ReviewFilters> = {}): ReviewFilters => ({ tab: 'by-client', clientId: null, city: null, position: null, nonzeroOnly: false, asOf: '2026-10-14', ...over })
// Omega DC: judged on the main (Pasig); ₱2,700 typed on the sub row (Makati). Pools share client/area, NOT city.
const main: RollupSourceRow = { detachment_id: 'omega', pool_key: 'omega', employee_id: 'dc', client_id: 'c1', client_name: 'Omega Corp', city: 'Pasig', position: 'Detachment Commander',
  standard: '3000', client_subsidized: null, agency_subsidized: null, total_actual: 2700, excess_lacking: -300, attributed_client: 2700, attributed_agency: null }
const sub: RollupSourceRow = { detachment_id: 's36', pool_key: 'omega', employee_id: 'dc', client_id: 'c1', client_name: 'Omega Corp', city: 'Makati', position: 'Detachment Commander',
  standard: null, client_subsidized: '2700', agency_subsidized: null, total_actual: null, excess_lacking: null, attributed_client: null, attributed_agency: null }
const money = (c: { total_client: number; total_agency: number; total_actual: number; total_standard: number; total_excess: number }) =>
  [c.total_client, c.total_agency, c.total_actual, c.total_standard, c.total_excess]

describe('pool-aware roll-up filtering (E-R4)', () => {
  it('no filter: the pool\'s money counted once, Client + Agency = Total', () => {
    const [c] = buildClientRollups([main, sub], f()).visible
    expect(money(c)).toEqual([2700, 0, 2700, 3000, -300])
    expect(c.supervisor_count).toBe(1)   // the DC on the main and the sub is one person
  })
  it('a filter that keeps only the MAIN keeps the sub-held money with it (no Client 0 vs Total 2,700 mismatch)', () => {
    const [c] = buildClientRollups([main, sub], f({ city: 'pasig' })).visible
    expect(money(c)).toEqual([2700, 0, 2700, 3000, -300])
  })
  it('a filter that keeps only the SUB keeps none of it — still internally consistent', () => {
    const [c] = buildClientRollups([main, sub], f({ city: 'makati' })).visible
    expect(money(c)).toEqual([0, 0, 0, 0, 0])
    expect(c.total_client + c.total_agency).toBe(c.total_actual)
  })
  it('the non-zero toggle drops the sub-only population', () => {
    expect(buildClientRollups([main, sub], f({ city: 'makati', nonzeroOnly: true })).visible).toEqual([])
  })
  it('plain rows keep the legacy path (own stored strings)', () => {
    const plain: RollupSourceRow = { ...main, attributed_client: undefined, attributed_agency: undefined, client_subsidized: '100', agency_subsidized: '50', total_actual: 150 }
    expect(money(buildClientRollups([plain], f()).visible[0]).slice(0, 3)).toEqual([100, 50, 150])
  })
})
