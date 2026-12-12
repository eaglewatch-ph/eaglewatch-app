import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  months: { data: [] as unknown, error: null as unknown },
  rpc: { data: [{ month: '2026-11', doc_key: 'nbi_clearance', expired_count: 4 }] as unknown, error: null as unknown },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async () => h.rpc,
    from: () => ({ select: () => ({ gte: async () => h.months }) }),
  }),
}))

import { loadExpiredHistory } from '../queries'

beforeEach(() => {
  h.rpc = { data: [{ month: '2026-11', doc_key: 'nbi_clearance', expired_count: 4 }], error: null }
  h.months = { data: [], error: null }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadExpiredHistory list markers', () => {
  it('maps detail_status to detailMonths for frozen months, ignoring a NULL (pre-list) marker', async () => {
    h.months = {
      data: [
        { month: '2026-10-01', frozen_at: '2026-11-01T00:20:00Z', detail_status: null },
        { month: '2026-11-01', frozen_at: '2026-12-01T00:20:00Z', detail_status: 'complete' },
      ],
      error: null,
    }
    const data = await loadExpiredHistory('2026-12-05')
    expect(data?.detailMonths).toEqual({ '2026-11': 'complete' })
  })

  it('a frozen month from 2026-11 with no list status is repairable, an earlier one is not [catches: a month frozen by the old body having no repair button]', async () => {
    h.months = {
      data: [
        { month: '2026-10-01', frozen_at: '2026-11-01T00:20:00Z', detail_status: null },
        { month: '2026-11-01', frozen_at: '2026-12-01T00:20:00Z', detail_status: null },
      ],
      error: null,
    }
    const data = await loadExpiredHistory('2026-12-05')
    expect(data?.detailMonths).toEqual({ '2026-11': 'unavailable' })
  })

  it('a failed months read still renders the table with no links [catches: a months-read error blanking the card, or links to unchecked lists]', async () => {
    h.months = { data: null, error: { message: 'boom' } }
    const data = await loadExpiredHistory('2026-12-05')
    expect(data).not.toBeNull()
    expect(data?.detailMonths).toEqual({})
    expect(data?.frozenMonths).toEqual({})
  })
})
