import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

// The Planet Sports Detachment inspection list must sort by the generated
// `inspected_at` (the visit, for a dated row), not `submitted_at`: a report
// filed days after the visit would otherwise sit at its filing time and the
// list would disagree with payroll and the Other Detachments list (#2325).

let tableData: Record<string, unknown> = {}
const calls: { table: string; method: string; args: unknown[] }[] = []

vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: true, roles: [] })) }))
vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })) }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))

function client() {
  return {
    from: (table: string) => {
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => res({ data: tableData[table] ?? null, error: null })
          }
          return (...args: unknown[]) => { calls.push({ table, method: String(prop), args }); return chain }
        },
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-17T00:00:00Z') }))
vi.mock('@/lib/soundoff/ps-det-sites', () => ({
  PS_DET_PAUSED_HINT: '',
  PS_DET_PAUSED_MESSAGE: '',
  isNewInspectionPaused: () => false,
  loadOperationalPsDetachments: vi.fn(async () => ({ options: [], error: false })),
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))
vi.mock('@/components/reports/inspection/DetInspectionDashboard', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspectionsPsDet: vi.fn() }))

import PSInspectionDetListPage from '../page'

type El = ReactElement<Record<string, unknown>>

function findSection(node: unknown): El | null {
  if (Array.isArray(node)) {
    for (const n of node) { const f = findSection(n); if (f) return f }
    return null
  }
  if (!node || typeof node !== 'object' || !('props' in node)) return null
  const el = node as El
  if (typeof el.type === 'function' && el.type.name === 'DashboardSection') return el
  return findSection(el.props?.children) ?? findSection(el.props?.fallback)
}

beforeEach(() => {
  calls.length = 0
  tableData = {
    profiles: { roles: ['admin'], status: 'active' },
    sa_inspections_planet_sports_det: [],
  }
})

describe('Planet Sports Detachment inspection list — visit order', () => {
  it('reads the visit columns and orders by the generated inspected_at, then id', async () => {
    const section = findSection(await PSInspectionDetListPage())
    expect(section).not.toBeNull()
    await (section!.type as (p: unknown) => Promise<El>)(section!.props)
    const det = calls.filter((c) => c.table === 'sa_inspections_planet_sports_det')
    const select = det.find((c) => c.method === 'select')!.args[0] as string
    for (const col of ['inspected_at', 'visit_date', 'end_date', 'time_in', 'time_out']) expect(select).toContain(col)
    expect(det.filter((c) => c.method === 'order').map((c) => c.args[0])).toEqual(['inspected_at', 'id'])
  })
})
