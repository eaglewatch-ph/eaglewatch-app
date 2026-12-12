import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchMonthlyScores, trendMonthKeys } from '../monthly-scores'

type RpcResult = { data: unknown; error: { message: string; code?: string } | null }

function fakeSupabase(result: RpcResult | Error) {
  const calls: { fn: string; args: Record<string, unknown> }[] = []
  const rpc = (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args })
    if (result instanceof Error) throw result
    return Promise.resolve(result)
  }
  return { client: { rpc }, calls }
}

afterEach(() => vi.restoreAllMocks())

describe('trendMonthKeys', () => {
  it('is six months, oldest first, ending with the month of today', () => {
    expect(trendMonthKeys('2026-11-05')).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'])
  })
  it('crosses a year boundary', () => {
    expect(trendMonthKeys('2027-02-10')).toEqual(['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02'])
  })
  it('does not overflow from a 31st into a short month', () => {
    expect(trendMonthKeys('2026-08-31')).toEqual(['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08'])
  })
})

describe('fetchMonthlyScores', () => {
  it('asks for rows since PHT midnight of the first day of the oldest month, across a year boundary', async () => {
    const { client, calls } = fakeSupabase({ data: [], error: null })
    await fetchMonthlyScores(client, { client: 'mcdo', today: '2027-02-10' })
    expect(calls).toHaveLength(1)
    expect(calls[0].fn).toBe('sp_inspection_monthly_scores')
    // 2026-09-01 00:00 PHT
    expect(calls[0].args).toEqual({
      p_client: 'mcdo', p_since: '2026-08-31T16:00:00.000Z',
      p_submitted_by: null, p_sa_id: null, p_store_id: null, p_from: null, p_to: null,
    })
  })

  it('passes the viewer scope through', async () => {
    const { client, calls } = fakeSupabase({ data: [], error: null })
    await fetchMonthlyScores(client, {
      client: 'planet_sports', today: '2026-11-05',
      scope: { submittedBy: 'u1', saId: 'sa1', storeId: 'st1', from: '2026-10-01T00:00:00.000Z', to: '2026-10-31T00:00:00.000Z' },
    })
    expect(calls[0].args).toMatchObject({
      p_client: 'planet_sports', p_since: '2026-05-31T16:00:00.000Z',
      p_submitted_by: 'u1', p_sa_id: 'sa1', p_store_id: 'st1', p_from: '2026-10-01T00:00:00.000Z', p_to: '2026-10-31T00:00:00.000Z',
    })
  })

  it('maps rows to month -> { avg, count }, accepting numeric strings and skipping unusable rows', async () => {
    const { client } = fakeSupabase({
      data: [
        { month: '2026-10', avg_score: 4.25, scored_count: 8 },
        { month: '2026-11', avg_score: '3.5', scored_count: '2' },
        { month: null, avg_score: 1, scored_count: 1 },
        { month: '2026-09', avg_score: null, scored_count: 0 },
      ],
      error: null,
    })
    expect(await fetchMonthlyScores(client, { client: 'mcdo', today: '2026-11-05' })).toEqual({
      '2026-10': { avg: 4.25, count: 8 },
      '2026-11': { avg: 3.5, count: 2 },
    })
  })

  it('no rows is an empty map, not a failure; non-array data is a failure', async () => {
    expect(await fetchMonthlyScores(fakeSupabase({ data: [], error: null }).client, { client: 'mcdo', today: '2026-11-05' })).toEqual({})
    expect(await fetchMonthlyScores(fakeSupabase({ data: null, error: null }).client, { client: 'mcdo', today: '2026-11-05' })).toBeUndefined()
  })

  it('fails safe: a read error logs a constant message (no .message) and returns undefined', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeSupabase({ data: null, error: { message: 'secret detail', code: '42501' } })
    expect(await fetchMonthlyScores(client, { client: 'mcdo', today: '2026-11-05' })).toBeUndefined()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe('[sp-monthly-scores] read failed')
    expect(JSON.stringify(spy.mock.calls[0])).not.toContain('secret detail')
  })

  it('fails safe: a thrown exception returns undefined and never propagates', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(fetchMonthlyScores(fakeSupabase(new Error('boom')).client, { client: 'mcdo', today: '2026-11-05' })).resolves.toBeUndefined()
    expect(spy.mock.calls[0][0]).toBe('[sp-monthly-scores] read failed')
  })
})
