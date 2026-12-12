import { describe, it, expect, vi } from 'vitest'

// Owner decision 2026-10-06: a supervisor who is not also an SA can no longer
// open the McDonald's / Planet Sports inspection detail pages, but the employee
// Deviations page still admits them. The loader must therefore leave the
// inspection rows WITHOUT an href for such a viewer (the client then renders
// text, not a link that 404s). Attendance / UIR rows keep their links.

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: [], error: null }) }),
}))

const INSPECTION_ROWS = [
  {
    id: 'insp-mcdo', client_kind: 'mcdonalds', guard_id: 'g1', guard_name: null,
    detachment_id: 'd1', sa_id: null, submitted_at: '2026-10-01T02:00:00Z',
    haircut_flagged: true, uniform_flagged: false, bearing_low: false,
    attitude_low: false, logbook_flagged: false, sec_procedures_low: false,
  },
  {
    id: 'insp-ps', client_kind: 'planet-sports', guard_id: 'g1', guard_name: null,
    detachment_id: 'd1', sa_id: null, submitted_at: '2026-10-02T02:00:00Z',
    haircut_flagged: false, uniform_flagged: true, bearing_low: false,
    attitude_low: false, logbook_flagged: false, sec_procedures_low: false,
  },
]
// 00:30 PHT on 2026-11-16 = 16:30 UTC on 11-15: a UTC date slice files it a day early.
const EARLY_PHT_ROW = {
  id: 'insp-early', client_kind: 'mcdonalds', guard_id: 'g1', guard_name: null,
  detachment_id: 'd1', sa_id: null, submitted_at: '2026-11-15T16:30:00Z',
  haircut_flagged: true, uniform_flagged: false, bearing_low: false,
  attitude_low: false, logbook_flagged: false, sec_procedures_low: false,
}
const UIR_ROWS = [
  { guard_id: 'g1', detachment_id: 'd1', store_id: null, deviation_date: '2026-10-01', kind: 'rejected', uir_id: 'uir-1', uir_count: null, deviation_at: null, shift: null },
]

function stub(inspectionRows: unknown[] = INSPECTION_ROWS, calls: Array<[string, ...unknown[]]> = []) {
  return {
    from: (table: string) => {
      const data = table === 'v_inspection_deviations' ? inspectionRows
        : table === 'v_uir_deviations' ? UIR_ROWS
        : []
      const result = { data, error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : (...args: unknown[]) => {
              if (table === 'v_inspection_deviations') calls.push([prop as string, ...args])
              return chain
            },
      })
      return chain
    },
  } as never
}

import { loadDeviationsForGuard } from '../load-for-guard'

const base = { guardId: 'g1', periodStart: '2026-10-01', periodEnd: '2026-10-31' }

describe('loadDeviationsForGuard — inspection links', () => {
  it('links the flagged inspections for a viewer who can open them', async () => {
    const res = await loadDeviationsForGuard({ supabase: stub(), ...base, viewerCanOpenInspection: true, rowScopedStreaks: false })
    const hrefs = Object.fromEntries(res.inspection.map((r) => [r.id, r.href]))
    expect(hrefs['insp-haircut:insp-mcdo']).toBe('/dashboard/reports/securityassistant/mcdonalds/inspection/insp-mcdo')
    expect(hrefs['insp-uniform:insp-ps']).toBe('/dashboard/reports/securityassistant/planet-sports/inspection/insp-ps')
  })

  it('leaves the inspection rows without an href for a viewer who cannot open them', async () => {
    const res = await loadDeviationsForGuard({ supabase: stub(), ...base, viewerCanOpenInspection: false, rowScopedStreaks: false })
    expect(res.inspection).toHaveLength(2)
    for (const r of res.inspection) expect(r.href).toBeUndefined()
  })

  it('keeps the UIR link for a viewer who cannot open inspections', async () => {
    const res = await loadDeviationsForGuard({ supabase: stub(), ...base, viewerCanOpenInspection: false, rowScopedStreaks: false })
    expect(res.uir[0].href).toBe('/dashboard/reports/securityassistant/uir/uir-1')
  })

  // Production failure: an inspection submitted 00:00-08:00 PHT showed on the previous day.
  it('dates an inspection by its Philippine day, not its UTC day', async () => {
    const res = await loadDeviationsForGuard({ supabase: stub([EARLY_PHT_ROW]), ...base, periodStart: '2026-11-01', periodEnd: '2026-11-30', viewerCanOpenInspection: true, rowScopedStreaks: false })
    expect(res.inspection.map((r) => r.date)).toEqual(['2026-11-16'])
  })

  // Production failure: an inclusive 23:59:59.999 bound drops a row in the last sub-millisecond of the period's final day.
  it('bounds the inspection query exclusively at the next Philippine midnight', async () => {
    const calls: Array<[string, ...unknown[]]> = []
    await loadDeviationsForGuard({ supabase: stub(INSPECTION_ROWS, calls), ...base, viewerCanOpenInspection: true, rowScopedStreaks: false })
    expect(calls).toContainEqual(['gte', 'submitted_at', '2026-09-30T16:00:00.000Z'])
    expect(calls).toContainEqual(['lt', 'submitted_at', '2026-10-31T16:00:00.000Z'])
    expect(calls.some(([m]) => m === 'lte')).toBe(false)
  })
})
