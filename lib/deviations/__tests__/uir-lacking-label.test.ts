import { describe, it, expect, vi } from 'vitest'
import { uirLackingLabel, UIR_LABELS } from '../labels'

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: [], error: null }) }),
}))

import { loadDeviationsForGuard } from '../load-for-guard'

describe('uirLackingLabel', () => {
  it('names the reason: 0/null = No UIR, 1 = 1 of 2 UIRs, anything else = Lacking', () => {
    expect(uirLackingLabel(0)).toBe('No UIR')
    expect(uirLackingLabel(null)).toBe('No UIR')
    expect(uirLackingLabel(1)).toBe('1 of 2 UIRs')
    expect(uirLackingLabel(2)).toBe('Lacking')
    expect(uirLackingLabel(5)).toBe('Lacking')
  })

  it('keeps the kind-level label for the filter chips', () => {
    expect(UIR_LABELS.lacking).toBe('Lacking')
  })
})

const UIR_ROWS = [
  { guard_id: 'g1', detachment_id: 'd1', store_id: null, deviation_date: '2026-10-01', kind: 'lacking', uir_id: null, uir_count: 0, deviation_at: null, shift: 'NS' },
  { guard_id: 'g1', detachment_id: 'd1', store_id: null, deviation_date: '2026-10-02', kind: 'lacking', uir_id: null, uir_count: 1, deviation_at: null, shift: 'DS' },
  { guard_id: 'g1', detachment_id: 'd1', store_id: null, deviation_date: '2026-10-03', kind: 'rejected', uir_id: 'uir-1', uir_count: null, deviation_at: null, shift: null },
]

function stub() {
  return {
    from: (table: string) => {
      const result = { data: table === 'v_uir_deviations' ? UIR_ROWS : [], error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain,
      })
      return chain
    },
  } as never
}

describe('loadDeviationsForGuard — lacking badge', () => {
  it('sets badgeLabel only on lacking rows', async () => {
    const res = await loadDeviationsForGuard({
      supabase: stub(), guardId: 'g1', periodStart: '2026-10-01', periodEnd: '2026-10-31', viewerCanOpenInspection: true,
      rowScopedStreaks: false,
    })
    const byDate = Object.fromEntries(res.uir.map((r) => [r.date, r]))
    expect(byDate['2026-10-01'].badgeLabel).toBe('No UIR')
    expect(byDate['2026-10-02'].badgeLabel).toBe('1 of 2 UIRs')
    expect(byDate['2026-10-03']).not.toHaveProperty('badgeLabel')
  })
})
