// lib/idof/__tests__/waiting-on-accounting-count.test.ts
//
// The Waiting on Accounting tab's pill must equal the row count of that tab's ledger. A recording
// stand-in for the PostgREST builder shows the count query adds exactly the same predicates, on the same base rows.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown[]]>,
  result: { count: 7, error: null, status: 200 } as { count: number | null; error: unknown; status?: number } | 'throw',
}))
vi.mock('@/lib/supabase/server', () => {
  const builder: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
          state.result === 'throw' ? reject(new Error('boom')) : resolve(state.result)
      }
      return (...args: unknown[]) => { state.calls.push([prop, args]); return builder }
    },
  })
  return { createClient: async () => ({ from: (t: string) => { state.calls.push(["from", [t]]); return builder } }) }
})
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { countIdofWaitingOnAccounting, WAITING_COUNT_SELECT } from '../waiting-on-accounting-count'
import { applyHistoryFilters } from '../history-query'
import { parseHistoryFilters } from '../history-filters'

const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
beforeEach(() => {
  state.calls = []
  state.result = { count: 7, error: null, status: 200 }
  errorLog.mockClear()
})

/** The conditions the Waiting on Accounting tab's ledger adds on its own (the filter chain, minus the select/order it also builds). */
function ledgerPredicates(): Array<[string, unknown[]]> {
  const calls: Array<[string, unknown[]]> = []
  const q: any = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => { calls.push([prop, args]); return q } })
  applyHistoryFilters(q, parseHistoryFilters({ waiting: '1' }), '2026-11-05')
  return calls
}

describe('countIdofWaitingOnAccounting', () => {
  it('counts idof_entries by HEAD + exact, on the History Log base rows (inner detachment join)', async () => {
    await countIdofWaitingOnAccounting()
    expect(state.calls[0]).toEqual(['from', ['idof_entries']])
    expect(state.calls[1]).toEqual(['select', [WAITING_COUNT_SELECT, { count: 'exact', head: true }]])
    expect(WAITING_COUNT_SELECT).toContain('detachments!inner')
  })

  it('applies exactly the predicates the ?waiting=1 ledger filter applies (7-day PHT cutoff, not yet acknowledged)', async () => {
    await countIdofWaitingOnAccounting()
    const predicates = state.calls.slice(2)
    expect(predicates).toEqual(ledgerPredicates())
    expect(predicates).toEqual([
      ['lte', ['accounting_informed_at', '2026-10-29']],
      ['is', ['accounting_confirmed_at', null]],
    ])
  })

  it('returns the count, a real zero included, without logging', async () => {
    expect(await countIdofWaitingOnAccounting()).toBe(7)
    state.result = { count: 0, error: null, status: 200 }
    expect(await countIdofWaitingOnAccounting()).toBe(0)
    expect(errorLog).not.toHaveBeenCalled()
  })

  it.each([
    ['errored', { count: null, error: { code: '500' }, status: 500 }],
    ['never reached the server', { count: null, error: null, status: 0 }],
  ] as const)('a read that %s is null (UNKNOWN, never 0) and logged', async (_n, res) => {
    state.result = res
    expect(await countIdofWaitingOnAccounting()).toBeNull()
    expect(errorLog).toHaveBeenCalledTimes(1)
  })

  it('a throw is null (UNKNOWN) and logged', async () => {
    state.result = 'throw'
    expect(await countIdofWaitingOnAccounting()).toBeNull()
    expect(errorLog).toHaveBeenCalledTimes(1)
  })
})
