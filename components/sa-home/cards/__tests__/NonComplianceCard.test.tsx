// The SA home Non-compliance card sums the database's per-table totals plus the duty warnings, over the same scope the report
// page resolves (head-client widening included), and says "—" — never a zero — when the view could not be read. The REAL
// loader runs here; only the Supabase client is a stub.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

let supabase: unknown
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => supabase }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))

import NonComplianceCard from '../NonComplianceCard'

type Rpc = (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>
const rpcCalls: Array<[string, Record<string, unknown>]> = []

function stub(rpc: Rpc) {
  return {
    from: (table: string) => {
      const data =
        table === 'detachments' ? [
          { id: 'd1', name: 'Store One', clients: { id: 'c-mcdo' } },
          { id: 'd2', name: 'Store Two', clients: { id: 'c-mcdo' } },
        ]
        : table === 'employees' ? [{ id: 'e-sa', user_id: 'u1' }]
        : []
      const result = { data, error: null }
      const chain: unknown = new Proxy({}, {
        get: (_, prop) => prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain,
      })
      return chain
    },
    rpc: (name: string, args: Record<string, unknown>) => { rpcCalls.push([name, args]); return rpc(name, args) },
  }
}

const view = (totals: { attendance: number; uir: number; inspection: number }, warnings = 0) => ({
  totals,
  kind_counts: { attendance: {}, uir: {}, inspection: {} },
  leaders: { attendance: {}, uir: {}, inspection: {} },
  duty_warnings: Array.from({ length: warnings }, (_, i) => ({
    guard_id: `g${i}`, guard_name: `Guard ${i}`, guard_code: null, detachment_id: 'd1', detachment_name: 'Store One', sa_name: null,
    current_streak: 5, latest_work_date: '2026-10-05', shift: 'DS', streak_bounded: null, streak_start_evidence: null,
    action_key: `warning:duty:g${i}:2026-10-05`,
  })),
  pages: {},
})

let n = 0
// a fresh viewer per case: the view cache is module-level and keyed by viewer
const ctx = (over: Record<string, unknown> = {}) => ({
  role: 'sa', viewerUserId: `u${++n}`, employeeId: 'e-sa',
  sa: { clientFilter: 'McDonalds', clients: ['McDonalds'], viewerIsAdmin: true, viewerIsSa: false, headClientIds: [], ...over },
}) as unknown as RoleHomeContext

beforeEach(() => { rpcCalls.length = 0 })

describe('NonComplianceCard', () => {
  it('shows attendance + uir + inspection totals + duty warnings, from a view call with no table pages', async () => {
    supabase = stub(async () => ({ data: view({ attendance: 4, uir: 3, inspection: 2 }, 2), error: null }))
    render(await NonComplianceCard({ ctx: ctx() }))
    expect(screen.getByText('11 deviation(s) in the last 30 days.')).toBeTruthy()
    const viewCalls = rpcCalls.filter(([n]) => n === 'non_compliance_view')
    expect(viewCalls).toHaveLength(1)
    expect(viewCalls[0][1]).toMatchObject({ p_pages: {}, p_client_kind: 'mcdonalds', p_detachment_ids: ['d1', 'd2'] })
    // counts only: no "All" lookup, no action histories
    expect(rpcCalls.map(([n]) => n)).toEqual(['non_compliance_view'])
  })

  it('sums across both clients', async () => {
    supabase = stub(async () => ({ data: view({ attendance: 1, uir: 1, inspection: 1 }, 1), error: null }))
    render(await NonComplianceCard({ ctx: ctx({ clientFilter: 'all', clients: ['McDonalds', 'Planet Sports'] }) }))
    expect(screen.getByText('8 deviation(s) in the last 30 days.')).toBeTruthy()
  })

  it('a real zero reads "No deviations found."', async () => {
    supabase = stub(async () => ({ data: view({ attendance: 0, uir: 0, inspection: 0 }), error: null }))
    render(await NonComplianceCard({ ctx: ctx() }))
    expect(screen.getByText('No deviations found.')).toBeTruthy()
  })

  it('a failed view is the fatal card: hero "—", "not a zero", never "No deviations found."', async () => {
    supabase = stub(async () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }))
    render(await NonComplianceCard({ ctx: ctx() }))
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.getByText(/this is not a zero/)).toBeTruthy()
    expect(screen.queryByText('No deviations found.')).toBeNull()
  })

  it('an SA who heads the client is counted over the whole client (head-client widening stays a card rule)', async () => {
    supabase = stub(async () => ({ data: view({ attendance: 1, uir: 0, inspection: 0 }), error: null }))
    render(await NonComplianceCard({ ctx: ctx({ viewerIsAdmin: false, viewerIsSa: true, headClientIds: ['c-mcdo'] }) }))
    const call = rpcCalls.find(([n]) => n === 'non_compliance_view')!
    expect(call[1].p_detachment_ids).toEqual(['d1', 'd2'])
  })

  it('an SA who does not head it is limited to their own stores (none here, so no view call at all)', async () => {
    supabase = stub(async () => ({ data: view({ attendance: 9, uir: 0, inspection: 0 }), error: null }))
    render(await NonComplianceCard({ ctx: ctx({ viewerIsAdmin: false, viewerIsSa: true, headClientIds: [] }) }))
    expect(rpcCalls).toEqual([])
    expect(screen.getByText('No deviations found.')).toBeTruthy()
  })
})
