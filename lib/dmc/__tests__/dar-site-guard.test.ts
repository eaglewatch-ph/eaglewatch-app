import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  result: { data: [], error: null } as { data: unknown; error: unknown },
  calls: [] as unknown[][],
  throwOnCreate: false,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    if (h.throwOnCreate) throw new Error('no service key')
    return {
      rpc: (...args: unknown[]) => {
        h.calls.push(['rpc', ...args])
        const q = {
          order: (c: string) => { h.calls.push(['order', c]); return q },
          limit: (n: number) => { h.calls.push(['limit', n]); return Promise.resolve(h.result) },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(h.result).then(res, rej),
        }
        return q
      },
    }
  },
}))

import { darOwnedRefusal, darOwnedText, darWholePeriodRefusal, isDarOwnedError } from '../dar-site-guard'
import { formatDatePHT } from '@/lib/datetime/pht'

beforeEach(() => { h.result = { data: [], error: null }; h.calls = []; h.throwOnCreate = false })

describe('darOwnedRefusal', () => {
  it('returns null when no date in the range is owned', async () => {
    expect(await darOwnedRefusal('d1', { from: '2026-10-01', to: '2026-10-15' })).toBeNull()
  })

  it('asks dar_owned_dates for the one site and range, earliest date first', async () => {
    await darOwnedRefusal('d1', { from: '2026-10-01', to: '2026-10-15' })
    expect(h.calls).toEqual([
      ['rpc', 'dar_owned_dates', { p_detachment_ids: ['d1'], p_from: '2026-10-01', p_to: '2026-10-15' }],
      ['order', 'work_date'],
      ['limit', 1],
    ])
  })

  it('names the first owned date in the DAR pointer', async () => {
    h.result = { data: [{ detachment_id: 'd1', work_date: '2026-10-08' }, { detachment_id: 'd1', work_date: '2026-10-09' }], error: null }
    const msg = await darOwnedRefusal('d1', { from: '2026-10-01', to: '2026-10-15' })
    expect(msg).toBe(`This site records hours in the DAR. Open the DAR for ${formatDatePHT('2026-10-08')} to change them.`)
    expect(msg).toBe(darOwnedText('2026-10-08'))
  })

  it('fails closed when the ownership read errors', async () => {
    h.result = { data: null, error: { message: 'boom' } }
    expect(await darOwnedRefusal('d1', { from: '2026-10-08', to: '2026-10-08' })).toBe('Could not check this site’s DAR setting. Try again.')
  })

  it('fails closed when the admin client cannot be created', async () => {
    h.throwOnCreate = true
    expect(await darOwnedRefusal('d1', { from: '2026-10-08', to: '2026-10-08' })).toBe('Could not check this site’s DAR setting. Try again.')
  })
})

describe('darWholePeriodRefusal (add-guard: refuse only when EVERY date is owned)', () => {
  const rows = (...d: string[]) => d.map((work_date) => ({ detachment_id: 'd1', work_date }))
  const R = { from: '2026-10-06', to: '2026-10-08' }
  it('allows the add when only some dates are owned (mid-period switch)', async () => {
    h.result = { data: rows('2026-10-08'), error: null }
    expect(await darWholePeriodRefusal('d1', R)).toBeNull()
    h.result = { data: rows('2026-10-07', '2026-10-08'), error: null }
    expect(await darWholePeriodRefusal('d1', R)).toBeNull()
  })
  it('allows the add when no date is owned', async () => {
    expect(await darWholePeriodRefusal('d1', R)).toBeNull()
  })
  it('refuses when every date in the range is owned, pointing at the first day', async () => {
    h.result = { data: rows('2026-10-06', '2026-10-07', '2026-10-08'), error: null }
    expect(await darWholePeriodRefusal('d1', R)).toBe(darOwnedText('2026-10-06'))
  })
  it('does not count a repeated date twice', async () => {
    h.result = { data: rows('2026-10-08', '2026-10-08', '2026-10-08'), error: null }
    expect(await darWholePeriodRefusal('d1', R)).toBeNull()
  })
  it('asks dar_owned_dates for the whole range of the one site', async () => {
    await darWholePeriodRefusal('d1', R)
    expect(h.calls[0]).toEqual(['rpc', 'dar_owned_dates', { p_detachment_ids: ['d1'], p_from: '2026-10-06', p_to: '2026-10-08' }])
  })
  it('fails closed on an RPC error, a malformed response and a client that cannot be created', async () => {
    const FAILED = 'Could not check this site’s DAR setting. Try again.'
    h.result = { data: null, error: { message: 'boom' } }
    expect(await darWholePeriodRefusal('d1', R)).toBe(FAILED)
    h.result = { data: null, error: null }
    expect(await darWholePeriodRefusal('d1', R)).toBe(FAILED)
    h.throwOnCreate = true
    expect(await darWholePeriodRefusal('d1', R)).toBe(FAILED)
  })
})

describe('isDarOwnedError', () => {
  const guardMsg = 'This site records hours in the DAR. Change them in the DAR.'
  it('matches only the database guard refusal', () => {
    expect(isDarOwnedError({ code: '42501', message: guardMsg })).toBe(true)
    expect(isDarOwnedError({ code: '42501', message: 'permission denied for table dtr_entries' })).toBe(false)
    expect(isDarOwnedError({ code: '23505', message: guardMsg })).toBe(false)
    expect(isDarOwnedError(null)).toBe(false)
    expect(isDarOwnedError(undefined)).toBe(false)
  })
})
