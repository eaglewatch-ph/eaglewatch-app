import { describe, it, expect, vi } from 'vitest'

// Query-boundary pins for the failed-load checks: a Supabase reply of { data: null, error: null, status: 0 } (network failure
// with no error object) must fail the read. Reverting a check makes the tab show an empty history instead of "couldn't load".
const state = vi.hoisted(() => ({ reply: { data: [] as unknown, error: null as unknown, status: 200 } }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'order', 'limit', 'range']) chain[m] = () => chain
      // dtr_entries pages are always good: the leave read is the only one under test in loadDutyHistory.
      chain.then = (ok: (v: unknown) => unknown) =>
        Promise.resolve(table === 'dtr_entries' ? { data: [], error: null, status: 200 } : state.reply).then(ok)
      return chain
    },
  })),
}))

import { listMovementHistoryYears, listMovementHistoryEvents } from '../movement-history/queries'
import { loadDutyHistory } from '../duty-history/queries'

const NETWORK_FAILURE = { data: null, error: null, status: 0 }
const EMPTY_OK = { data: [], error: null, status: 200 }

describe('movement history readers', () => {
  it('deny: a status-0 reply with no error throws from the years reader', async () => {
    state.reply = NETWORK_FAILURE
    await expect(listMovementHistoryYears('g1')).rejects.toThrow('did not reach the server')
  })
  it('deny: a status-0 reply with no error throws from the events reader', async () => {
    state.reply = NETWORK_FAILURE
    await expect(listMovementHistoryEvents('g1', 2026)).rejects.toThrow('did not reach the server')
  })
  it('allow: a genuinely empty 200 reply returns an empty list', async () => {
    state.reply = EMPTY_OK
    await expect(listMovementHistoryYears('g1')).resolves.toEqual([])
    await expect(listMovementHistoryEvents('g1', 2026)).resolves.toEqual([])
  })
})

describe('duty history loader', () => {
  it('deny: a status-0 leave-movements reply with no error throws, never an empty leave overlay', async () => {
    state.reply = NETWORK_FAILURE
    await expect(loadDutyHistory('g1', 2026)).rejects.toThrow('leave read did not reach the server')
  })
  it('allow: an empty 200 leave reply loads an empty history for the year', async () => {
    state.reply = EMPTY_OK
    const out = await loadDutyHistory('g1', 2026)
    expect(out.availableYears).toEqual([2026])
    expect(out.perDay).toEqual([])
  })
})
