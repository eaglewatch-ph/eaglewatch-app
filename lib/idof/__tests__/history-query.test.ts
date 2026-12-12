// lib/idof/__tests__/history-query.test.ts
//
// The History Log's filters are applied in the server query. A recording stand-in for the PostgREST
// builder (every method returns itself and logs its call) shows exactly which conditions each filter adds.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown[]]>,
  detachmentsError: null as { message: string } | null,
}))
vi.mock('@/lib/supabase/admin', () => {
  const makeBuilder = (table: string): any => {
    const builder: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') {
          const error = table === 'detachments' ? state.detachmentsError : null
          return (resolve: (v: unknown) => void) => resolve({ data: error ? null : [], count: 0, error })
        }
        return (...args: unknown[]) => { state.calls.push([prop, args]); return builder }
      },
    })
    return builder
  }
  return { createAdminClient: () => ({ from: (table: string) => makeBuilder(table) }) }
})

import { applyHistoryFilters, loadIdofHistory } from '../history-query'
import { parseHistoryFilters } from '../history-filters'

const TODAY = '2026-11-05'

/** A recorder that stands in for the query builder, so applyHistoryFilters can be run on its own. */
function recorder() {
  const calls: Array<[string, unknown[]]> = []
  const q: any = new Proxy({}, {
    get: (_t, prop: string) => (...args: unknown[]) => { calls.push([prop, args]); return q },
  })
  return { q, calls }
}
const apply = (params: Record<string, string>, today = TODAY) => {
  const r = recorder()
  applyHistoryFilters(r.q, parseHistoryFilters(params), today)
  return r.calls
}

beforeEach(() => { state.calls.length = 0; state.detachmentsError = null })

describe('applyHistoryFilters — Waiting on Accounting', () => {
  it('adds both conditions: sent on or before today-7, and not acknowledged', () => {
    expect(apply({ waiting: '1' })).toEqual([
      ['lte', ['accounting_informed_at', '2026-10-29']],
      ['is', ['accounting_confirmed_at', null]],
    ])
  })

  it('adds nothing when the filter is off', () => {
    expect(apply({})).toEqual([])
  })

  it('7 days ago is included (lte on the cutoff) and 6 days ago is excluded, in PHT calendar days', () => {
    const [, [, cutoff]] = apply({ waiting: '1' })[0] as [string, [string, string]]
    expect('2026-10-29' <= cutoff).toBe(true) // exactly 7 days before 2026-11-05
    expect('2026-10-30' <= cutoff).toBe(false) // 6 days before
    expect('2026-10-28' <= cutoff).toBe(true) // older still waits
  })

  it('the cutoff follows the PHT date it is given, across a year end', () => {
    expect(apply({ waiting: '1' }, '2026-01-03')[0]).toEqual(['lte', ['accounting_informed_at', '2025-12-27']])
  })

  it('combines with the other filters instead of replacing them', () => {
    const calls = apply({ waiting: '1', flagged: '1', type: 'increase' })
    expect(calls.map(([m, a]) => `${m}:${a[0]}`)).toEqual([
      'eq:request_type',
      'not:flag_missing_data_reason',
      'lte:accounting_informed_at',
      'is:accounting_confirmed_at',
    ])
  })
})

describe('loadIdofHistory', () => {
  it('runs the Waiting on Accounting conditions in the server query, using the caller’s PHT today', async () => {
    await loadIdofHistory(parseHistoryFilters({ waiting: '1' }), 1, 25, TODAY)
    expect(state.calls).toContainEqual(['lte', ['accounting_informed_at', '2026-10-29']])
    expect(state.calls).toContainEqual(['is', ['accounting_confirmed_at', null]])
    expect(state.calls).toContainEqual(['range', [0, 24]])
  })

  it('does not filter on accounting dates without the param', async () => {
    await loadIdofHistory(parseHistoryFilters({}), 1, 25, TODAY)
    expect(state.calls.some(([m, a]) => m === 'lte' && a[0] === 'accounting_informed_at')).toBe(false)
  })

  it('ends the order with a unique id key, so same start_date + created_at rows cannot swap between pages (h17)', async () => {
    await loadIdofHistory(parseHistoryFilters({}), 2, 25, TODAY)
    const orders = state.calls.filter(([m]) => m === 'order')
    expect(orders).toEqual([
      ['order', ['start_date', { ascending: false }]],
      ['order', ['created_at', { ascending: false }]],
      ['order', ['id', { ascending: false }]],
    ])
  })

  it('throws when the detachment-name search read fails, instead of looking like "no matches" (h19)', async () => {
    state.detachmentsError = { message: 'boom' }
    await expect(loadIdofHistory(parseHistoryFilters({ q: 'mcdo' }), 1, 25, TODAY)).rejects.toThrow(
      /loadIdofHistory.*boom/,
    )
  })
})
