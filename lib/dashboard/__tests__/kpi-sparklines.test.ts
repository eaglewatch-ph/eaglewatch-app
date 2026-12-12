// lib/dashboard/__tests__/kpi-sparklines.test.ts
import { describe, it, expect, vi } from 'vitest'

// Mock the server-only module before importing the module under test
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))
vi.mock('@/lib/dashboard/auth', () => ({
  getAdminUserId: vi.fn(async () => 'test-admin-uid'),
}))

import { createClient } from '@/lib/supabase/server'
import { getKpiSparklines } from '@/lib/dashboard/actions/kpi-sparklines'

function makeSupabase(rows: { kpi_key: string; day: string; value: number | null }[]) {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        gte: vi.fn(() => ({
          order: vi.fn(async () => ({ data: rows, error: null })),
        })),
      })),
    })),
  }
}

describe('getKpiSparklines', () => {
  it('groups rows by kpi_key and preserves day order', async () => {
    const rows = [
      { kpi_key: 'idof_coverage_pct',   day: '2026-05-20', value: 80 },
      { kpi_key: 'idof_coverage_pct',   day: '2026-05-21', value: 85 },
      { kpi_key: 'active_workforce_count',     day: '2026-05-20', value: 500 },
      { kpi_key: 'active_workforce_count',     day: '2026-05-21', value: 510 },
      { kpi_key: 'active_workforce_count',     day: '2026-05-22', value: 520 },
    ]
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(makeSupabase(rows))

    const result = await getKpiSparklines()

    expect(result.idof_coverage_pct.sparkline).toEqual([80, 85])
    expect(result.active_workforce_count.sparkline).toEqual([500, 510, 520])
  })

  it('preserves nulls in the sparkline array', async () => {
    const rows = [
      { kpi_key: 'open_guard_requests_count', day: '2026-05-20', value: 3 },
      { kpi_key: 'open_guard_requests_count', day: '2026-05-21', value: null },
      { kpi_key: 'open_guard_requests_count', day: '2026-05-22', value: 5 },
    ]
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(makeSupabase(rows))

    const result = await getKpiSparklines()

    expect(result.open_guard_requests_count.sparkline).toEqual([3, null, 5])
  })

  it('latest is the most recent non-null value', async () => {
    const rows = [
      { kpi_key: 'soundoff_compliance_pct_mcdo_ps', day: '2026-05-20', value: 70 },
      { kpi_key: 'soundoff_compliance_pct_mcdo_ps', day: '2026-05-21', value: 75 },
      { kpi_key: 'soundoff_compliance_pct_mcdo_ps', day: '2026-05-22', value: null },
    ]
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(makeSupabase(rows))

    const result = await getKpiSparklines()

    // Latest non-null is the value from 2026-05-21
    expect(result.soundoff_compliance_pct_mcdo_ps.latest).toBe(75)
  })

  it('KPIs with no rows return { latest: null, sparkline: [] }', async () => {
    // Only one KPI has data; all other 5 should have empty defaults
    const rows = [
      { kpi_key: 'active_workforce_count', day: '2026-05-22', value: 500 },
    ]
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(makeSupabase(rows))

    const result = await getKpiSparklines()

    expect(result.idof_coverage_pct).toEqual({ latest: null, sparkline: [] })
    expect(result.soundoff_compliance_pct_mcdo_ps).toEqual({ latest: null, sparkline: [] })
    expect(result.open_guard_requests_count).toEqual({ latest: null, sparkline: [] })
    expect(result.sa_stores_overdue_count).toEqual({ latest: null, sparkline: [] })
    expect(result.manhour_deviation_wk_hrs).toEqual({ latest: null, sparkline: [] })
  })
})
