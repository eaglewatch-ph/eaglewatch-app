import { describe, it, expect, vi } from 'vitest'

// The profile's history loaders must treat a reply that never reached the server ({ data: null, error: null, status: 0 }) as an
// unsuccessful read, not as an empty history. Reverting the readFailed checks would show an empty tab / a false "0 reports".
const state = vi.hoisted(() => ({
  byTable: {} as Record<string, { data: unknown; error: unknown; status: number }>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'gte', 'lte', 'order', 'in', 'range']) chain[m] = () => chain
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(state.byTable[table]).then(ok)
      return chain
    },
  })),
}))

import { listMovementHistoryYears, listMovementHistoryEvents } from '../movement-history/queries'
import { loadDutyHistory } from '../duty-history/queries'
import { accessibilityStatusFailed } from '../read-status'

const NETWORK_LOSS = { data: null, error: null, status: 0 }
const EMPTY_OK = { data: [], error: null, status: 200 }

describe('movement history reads', () => {
  it('throws when the reply never reached the server', async () => {
    state.byTable = { guard_movement_reports: NETWORK_LOSS }
    await expect(listMovementHistoryYears('g1')).rejects.toThrow()
    await expect(listMovementHistoryEvents('g1', 2026)).rejects.toThrow()
  })
  it('an empty list with status 200 is a legitimate empty history', async () => {
    state.byTable = { guard_movement_reports: EMPTY_OK }
    await expect(listMovementHistoryYears('g1')).resolves.toEqual([])
    await expect(listMovementHistoryEvents('g1', 2026)).resolves.toEqual([])
  })
})

describe('duty history leave read', () => {
  it('throws when only the leave reply never reached the server', async () => {
    state.byTable = { dtr_entries: EMPTY_OK, guard_movement_reports: NETWORK_LOSS }
    await expect(loadDutyHistory('g1', 2026)).rejects.toThrow()
  })
  it('no leave rows with status 200 loads normally', async () => {
    state.byTable = { dtr_entries: EMPTY_OK, guard_movement_reports: EMPTY_OK }
    await expect(loadDutyHistory('g1', 2026)).resolves.toMatchObject({ availableYears: [2026] })
  })
})

describe('accessibilityStatusFailed', () => {
  const emp = { error: null, status: 200 }
  it('a head count with no count is unavailable, not zero reports', () => {
    expect(accessibilityStatusFailed(emp, { error: null, status: 200, count: null })).toBe(true)
  })
  it('a count of 0 with status 200 is a successful zero', () => {
    expect(accessibilityStatusFailed(emp, { error: null, status: 200, count: 0 })).toBe(false)
  })
  it('an unreachable employee or count read is unavailable', () => {
    expect(accessibilityStatusFailed({ error: null, status: 0 }, { error: null, status: 200, count: 0 })).toBe(true)
    expect(accessibilityStatusFailed(emp, { error: null, status: 0, count: 0 })).toBe(true)
  })
})
