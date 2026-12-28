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

const day = (report_date: string, uir_count: number, shift: string) =>
  ({ guard_id: 'g1', detachment_id: 'd1', store_id: null, report_date, uir_count, shift })

// The lacking days come from the shortfall view; v_uir_deviations supplies only the flagged reports.
const TABLES: Record<string, unknown[]> = {
  v_uir_shortfall_daily: [day('2026-10-01', 0, 'NS'), day('2026-10-02', 1, 'DS'), day('2026-10-04', 1, 'DS'), day('2026-10-05', 2, 'DS'), day('2026-10-06', 0, 'DS')],
  v_uir_deviations: [
    { guard_id: 'g1', detachment_id: 'd1', store_id: null, deviation_date: '2026-10-03', kind: 'rejected', uir_id: 'uir-1', uir_count: null, deviation_at: null, shift: null },
  ],
}

function stub(countError: { message: string } | null = null) {
  const thenable = (result: unknown) => {
    const chain: any = new Proxy({}, {
      get: (_, prop) => prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain,
    })
    return chain
  }
  return {
    from: (table: string) => thenable({ data: TABLES[table] ?? [], error: null }),
    // uir_guard_day_counts: the any-site count. No row for 10-06: a start the viewer cannot see cancels that day.
    rpc: () => thenable(countError
      ? { data: null, error: countError }
      : { data: ([['01', 0], ['02', 1], ['04', 2], ['05', 1]] as const).map(([d, uir_count]) => ({ guard_id: 'g1', duty_date: `2026-10-${d}`, uir_count })), error: null }),
  } as never
}

const load = (countError: { message: string } | null = null) => loadDeviationsForGuard({
  supabase: stub(countError), guardId: 'g1', periodStart: '2026-10-01', periodEnd: '2026-10-31', viewerCanOpenInspection: true,
  rowScopedStreaks: false,
})

describe('loadDeviationsForGuard — lacking badge', () => {
  it('sets badgeLabel only on lacking rows', async () => {
    const res = await load()
    const byDate = Object.fromEntries(res.uir.map((r) => [r.date, r]))
    expect(byDate['2026-10-01'].badgeLabel).toBe('No UIR')
    expect(byDate['2026-10-02'].badgeLabel).toBe('1 of 2 UIRs')
    expect(byDate['2026-10-03']).not.toHaveProperty('badgeLabel')
  })

  // Issue 411: a UIR (or a night shift) at another SA's site is invisible to the view, so the verdict is taken from the any-site count.
  it('drops a day the view counts short but which is complete at any site, and lists one the view counts complete but is short', async () => {
    const res = await load()
    const byDate = Object.fromEntries(res.uir.map((r) => [r.date, r]))
    expect(byDate).not.toHaveProperty('2026-10-04')
    expect(byDate['2026-10-05']).toMatchObject({ kind: 'lacking', badgeLabel: '1 of 2 UIRs', detail: '1 of 2 filed', shift: 'DS' })
    expect(res.loadError).toBeNull()
  })

  it('leaves out a day the function returns no row for, never lists it on the view\'s own count', async () => {
    const res = await load()
    expect(res.uir.map((r) => r.date)).not.toContain('2026-10-06')
  })

  it('a failed count read is a fatal load error, never the view\'s uncorrected list', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await load({ message: 'boom' })
    spy.mockRestore()
    expect(res.uir).toEqual([])
    expect(res.loadError).toMatchObject({ fatal: true, sources: ['UIR deviations'] })
  })
})
