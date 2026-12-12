import { describe, it, expect, vi } from 'vitest'

// Owner decision 2026-10-06: the Non-Compliance pages still admit supervisors,
// but a supervisor who is not also an SA can no longer open the McDonald's /
// Planet Sports inspection detail pages. The loader leaves the flagged
// inspection rows without an href for that viewer; other rows keep their links.

const row = (over: Record<string, unknown>) => ({
  category: 'uir', kind: 'rejected', row_key: 'k', row_uid: 'u', guard_id: 'g1', guard_name: 'Guard One', guard_code: 'C1',
  detachment_id: 'd1', detachment_name: 'Store One', sa_id: null, sa_name: null, row_date: '2026-10-01', row_at: null,
  shift: null, duty_streak_days: null, off_streak_days: null, streak_start_evidence: null, uir_id: null, uir_count: null,
  inspection_id: null, ...over,
})
const VIEW = {
  totals: { attendance: 0, uir: 1, inspection: 1 },
  kind_counts: { attendance: {}, uir: { rejected: 1 }, inspection: { haircut: 1 } },
  leaders: { attendance: {}, uir: {}, inspection: {} },
  duty_warnings: [],
  pages: {
    attendance: { total: 0, rows: [] },
    uir: {
      total: 1,
      rows: [row({ kind: 'rejected', row_key: 'uir-rejected:uir-1:2026-10-01', row_uid: 'uir:rejected:uir-1', uir_id: 'uir-1' })],
    },
    inspection: {
      total: 1,
      rows: [row({
        category: 'inspection', kind: 'haircut', row_key: 'insp-haircut:insp-1', row_uid: 'insp:haircut:insp-1',
        inspection_id: 'insp-1', row_at: '2026-10-01T02:00:00Z',
      })],
    },
  },
}
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))

function stub() {
  return {
    from: (table: string) => {
      const data = table === 'detachments' ? [{ id: 'd1', name: 'Store One' }] : []
      const result = { data, error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : () => chain,
      })
      return chain
    },
    rpc: async (name: string) => ({
      data: name === 'non_compliance_view' ? VIEW : name === 'non_compliance_actions' ? {} : null,
      error: null,
    }),
  } as never
}

import { loadNonComplianceData } from '../noncompliance-loader'

// The view is cached per viewer: a different viewer per case keeps them independent.
let n = 0
const base = () => ({
  userId: `u${++n}`, isAdmin: true, isSA: false,
  clientName: 'McDonalds' as const, clientKind: 'mcdonalds' as const,
  periodStart: '2026-10-01', periodEnd: '2026-10-31',
})

describe('loadNonComplianceData — inspection links', () => {
  it('links the flagged inspection for a viewer who can open it', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), viewerCanOpenInspection: true })
    expect(res.pages.inspection.rows).toHaveLength(1)
    expect(res.pages.inspection.rows[0].href).toBe('/dashboard/reports/securityassistant/mcdonalds/inspection/insp-1')
  })

  it('leaves the inspection row without an href for a viewer who cannot open it', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), viewerCanOpenInspection: false })
    expect(res.pages.inspection.rows).toHaveLength(1)
    expect(res.pages.inspection.rows[0].href).toBeUndefined()
  })

  it('keeps the UIR link for a viewer who cannot open inspections', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), viewerCanOpenInspection: false })
    expect(res.pages.uir.rows[0].href).toBe('/dashboard/reports/securityassistant/uir/uir-1')
  })
})
