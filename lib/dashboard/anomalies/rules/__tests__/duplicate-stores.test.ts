import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/dashboard/duplicate-stores', () => ({ loadDuplicateStores: vi.fn() }))
import { loadDuplicateStores } from '@/lib/dashboard/duplicate-stores'
import { duplicateStoresRule, pairsToCardItems } from '../duplicate-stores'

const view = (a: string, b: string) => ({
  key: `${a}|${b}`,
  pair: { aId: a, bId: b, tier: 'possible' as const, score: 0.8, distanceKm: 0, reason: 'Very similar name, and 0 m away' },
  a: { id: a, name: `Store ${a}`, status: 'single_post', city: null, client_id: 'c', latitude: null, longitude: null, created_at: null },
  b: { id: b, name: `Store ${b}`, status: 'single_post', city: null, client_id: 'c', latitude: null, longitude: null, created_at: null },
})

describe('pairsToCardItems', () => {
  it('names a row "A ↔ B", links store A and carries the reason', () => {
    expect(pairsToCardItems([view('a', 'b')])).toEqual([{
      id: 'a|b', name: 'Store a ↔ Store b', href: '/dashboard/admin/clients/detachments/a',
      subText: 'Very similar name, and 0 m away', severity: 'warn',
    }])
  })
})

describe('duplicateStoresRule', () => {
  it('counts open pairs and warns', async () => {
    vi.mocked(loadDuplicateStores).mockResolvedValueOnce({ open: [view('a', 'b'), view('c', 'd')], dismissed: [], activity: new Map() })
    const r = await duplicateStoresRule.compute({ supabase: {} as never, today: '2026-10-08' })
    expect(r).toMatchObject({ key: 'duplicate-stores', count: 2, severity: 'warn', drillHref: '/dashboard/admin/anomalies/duplicate-stores', classification: 'operations' })
    expect(vi.mocked(loadDuplicateStores)).toHaveBeenCalledWith({}, { today: '2026-10-08', withActivity: false })
  })
  it('is ok with zero pairs', async () => {
    vi.mocked(loadDuplicateStores).mockResolvedValueOnce({ open: [], dismissed: [], activity: new Map() })
    expect(await duplicateStoresRule.compute({ supabase: {} as never, today: '2026-10-08' })).toMatchObject({ count: 0, severity: 'ok' })
  })
  it('reports unavailable when the loader throws', async () => {
    vi.mocked(loadDuplicateStores).mockRejectedValueOnce(new Error('boom'))
    expect(await duplicateStoresRule.compute({ supabase: {} as never, today: '2026-10-08' })).toMatchObject({ unavailable: true, count: 0 })
  })
  it('reports unavailable when the loader rejects with a raw PostgREST error object', async () => {
    vi.mocked(loadDuplicateStores).mockRejectedValueOnce({ code: '42501', message: 'permission denied' })
    expect(await duplicateStoresRule.compute({ supabase: {} as never, today: '2026-10-08' })).toMatchObject({ unavailable: true, count: 0 })
  })
})
