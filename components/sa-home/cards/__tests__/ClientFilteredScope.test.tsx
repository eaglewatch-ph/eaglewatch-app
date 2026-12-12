import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext, SaClientFilter } from '@/lib/dashboard/role-home/types'

const manpower = vi.fn()
const sparkline = vi.fn()
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/manpower-idof', () => ({
  getSaManpowerVsIdof: (...a: unknown[]) => manpower(...a),
}))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/coverage-sparkline', () => ({
  getSaCoverageSparkline: (...a: unknown[]) => sparkline(...a),
  buildSparklinePoints: () => [],
}))

import ManpowerIdofCard from '../ManpowerIdofCard'
import CoverageSparklineCard from '../CoverageSparklineCard'

// Planet Sports stores carry a NULL detachment_id (so the store rows alone name no PS detachment); the PS
// detachment reaches the SA through detachment_supervisors (ordinary SA) or the head grant (head SA).
function ctx(clientFilter: SaClientFilter, over: Partial<NonNullable<RoleHomeContext['sa']>> = {}): RoleHomeContext {
  return {
    role: 'sa',
    viewerUserId: 'u1',
    employeeId: 'e1',
    previewEmployeeId: null,
    detachmentIds: ['d-mcdo', 'd-ps', 'd-other'],
    sa: {
      viewerIsAdmin: false, viewerIsSa: true, headClientIds: [], headBoardDetachmentIds: [],
      storeIds: ['s-mcdo', 's-ps'],
      stores: [
        { id: 's-mcdo', name: 'Mcdo One', clientName: 'McDonalds', detachmentId: 'd-mcdo' },
        { id: 's-ps', name: 'PS One', clientName: 'Planet Sports', detachmentId: null },
      ],
      detachmentClients: { 'd-mcdo': 'McDonalds', 'd-ps': 'Planet Sports', 'd-other': 'Manulife' },
      clients: ['McDonalds', 'Planet Sports', 'Other'],
      clientFilter,
      ...over,
    },
  } as RoleHomeContext
}
const manpowerIds = () => (manpower.mock.calls.at(-1)![1] as { id: string }[]).map((d) => d.id)
const sparklineIds = () => sparkline.mock.calls.at(-1)![1] as string[]

beforeEach(() => {
  manpower.mockReset().mockResolvedValue({ understaffed: 0, total: 0 })
  sparkline.mockReset().mockResolvedValue({ days: [], latestPct: 0, readFailed: false })
})

describe.each([
  ['ManpowerIdofCard', async (c: RoleHomeContext) => { await ManpowerIdofCard({ ctx: c }) }, manpowerIds],
  ['CoverageSparklineCard', async (c: RoleHomeContext) => { await CoverageSparklineCard({ ctx: c }) }, sparklineIds],
] as const)('%s under a client filter', (_name, run, ids) => {
  it('Planet Sports filter scopes to the PS detachment even though no store row carries it (ordinary SA or head)', async () => {
    await run(ctx('Planet Sports'))
    expect(ids()).toEqual(['d-ps'])
    // head SA: the same detachment arrives via the head scope; identical outcome
    await run(ctx('Planet Sports', { headClientIds: ['c-ps'], headBoardDetachmentIds: ['d-ps'] }))
    expect(ids()).toEqual(['d-ps'])
  })

  it('the McDonalds filter excludes the PS detachment', async () => {
    await run(ctx('McDonalds'))
    expect(ids()).toEqual(['d-mcdo'])
  })

  it("the Other filter still works (detachments of non-McDo/PS clients)", async () => {
    await run(ctx('Other'))
    expect(ids()).toEqual(['d-other'])
  })

  it("'all' is unchanged: every scoped detachment", async () => {
    await run(ctx('all'))
    expect(ids()).toEqual(['d-mcdo', 'd-ps', 'd-other'])
  })

  it('a store-derived detachment is kept even if the client map lacks it (no regression)', async () => {
    await run(ctx('McDonalds', { detachmentClients: {} }))
    expect(ids()).toEqual(['d-mcdo'])
  })
})

// Catches (#2384): a failed IDOF read showing "0%" / "No soundoff data" (a real-looking zero) instead of an unknown state.
describe('CoverageSparklineCard read failure', () => {
  it('readFailed renders "Couldn\'t load coverage" with hero "—", never "0%"', async () => {
    sparkline.mockResolvedValue({ days: [{ date: '2026-10-14', pct: 0 }], latestPct: 0, readFailed: true })
    render(await CoverageSparklineCard({ ctx: ctx('all') }))
    expect(screen.getByText(/Couldn.t load coverage — this is not a zero\./)).toBeTruthy()
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.queryByText('0%')).toBeNull()
    expect(screen.queryByText(/No soundoff data/)).toBeNull()
  })
})
