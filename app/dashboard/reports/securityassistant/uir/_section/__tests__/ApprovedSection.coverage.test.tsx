import { describe, it, expect, beforeEach, vi } from 'vitest'

// A covering SA's approved-UIR page reads the covered sites too (RLS applies each window's dates), marks those rows view-only and
// leaves own rows unchanged; a non-coverer's filter is exactly the own scope.
const m = vi.hoisted(() => ({
  windows: { value: { ok: true, windows: [] } as { ok: boolean; windows?: Array<{ detachmentId: string; from: string; until: string }> } },
  orArgs: [] as string[],
  uirRows: [] as Array<Record<string, unknown>>,
}))
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: async () => m.windows.value }))
vi.mock('@/lib/ai-grammar/uir-review-hint', () => ({ uirAiRatesHint: async () => false }))
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: async () => false }))
const builder: any = new Proxy({}, {
  get: (_t, k) => {
    if (k === 'then') return (res: (v: unknown) => void) => res({ data: [], count: 0, error: null })
    if (k === 'range') return () => Promise.resolve({ data: m.uirRows, count: m.uirRows.length, error: null })
    if (k === 'or') return (arg: string) => { m.orArgs.push(arg); return builder }
    return () => builder
  },
})
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => builder }) }))
const sa = { userId: 'sa-1', isAdmin: false, roles: ['sa'], stores: [], storeIds: ['store-own'], detachmentIds: ['det-own'], headClientIds: [], ownStoreIds: ['store-own'], ownDetachmentIds: ['det-own'] }
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => sa }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canEditSection: () => true }))
vi.mock('@/lib/uir/scope', () => ({
  resolveClientUirScopeChecked: async () => ({
    ok: true,
    scope: { clientId: 'c1', storeIds: ['store-own'], detachmentIds: ['det-own'], clientStoreIdsAll: ['store-own'], clientDetachmentIdsAll: ['det-own', 'det-cov', 'det-x'] },
  }),
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-03' }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../approved/ApprovedUirDashboard', () => ({ default: () => null }))

import UirApprovedSection from '../ApprovedSection'
import ApprovedUirDashboard from '../../approved/ApprovedUirDashboard'
import { UIR_SECTIONS } from '@/lib/uir/sections'

function findDashboard(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === ApprovedUirDashboard) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const f = findDashboard(k)
    if (f) return f
  }
  return null
}
const run = async () => findDashboard(await UirApprovedSection({ searchParams: Promise.resolve({}), section: UIR_SECTIONS.mcdonalds, tabBar: null })).props
const urow = (id: string, store_id: string | null, detachment_id: string | null) => ({
  id, uir_ref: id, incident_date: '2026-11-02T00:00:00Z', created_at: '2026-11-02T00:00:00Z', approved_at: '2026-11-02T01:00:00Z',
  risk_category: 'blue', incident_type: null, store_id, stores: null, detachment_id, detachments: null, guards: null, guard_id: 'g', who_text: null, what_text: null,
})

beforeEach(() => {
  m.windows.value = { ok: true, windows: [] }
  m.orArgs.length = 0
  m.uirRows = [urow('u-own', null, 'det-own'), urow('u-cov', null, 'det-cov'), urow('u-cov-ownstore', 'store-own', 'det-cov')]
})

describe('Approved UIRs for a covering SA', () => {
  it('reads the covered site too, marks those rows view-only and leaves own rows alone', async () => {
    m.windows.value = { ok: true, windows: [
      { detachmentId: 'det-cov', from: '2026-10-30', until: '2026-11-10' },
      { detachmentId: 'det-own', from: '2026-10-30', until: '2026-11-10' },        // already own
      { detachmentId: 'det-elsewhere', from: '2026-10-30', until: '2026-11-10' },  // another client
    ] }
    const props = await run()
    // every query (rows, risk counts, trend) carries the same widened viewer filter: own scope + ONLY the covered detachment
    expect(m.orArgs.length).toBeGreaterThan(0)
    for (const arg of m.orArgs) {
      expect(arg).toContain('store_id.in.(store-own)')
      expect(arg).toContain('detachment_id.in.(det-cov)')
      expect(arg).not.toContain('det-elsewhere')
    }
    expect(props.rows.map((r: { id: string; view_only?: boolean }) => [r.id, !!r.view_only])).toEqual([
      ['u-own', false], ['u-cov', true], ['u-cov-ownstore', true],   // #2170: from an own store at a covered site is still view-only
    ])
  })

  it('a non-coverer sees nothing new: the own filter and no view-only rows', async () => {
    m.uirRows = [urow('u-own', null, 'det-own')]
    const props = await run()
    for (const arg of m.orArgs) expect(arg).not.toContain('det-cov')
    expect(props.rows.every((r: { view_only?: boolean }) => !r.view_only)).toBe(true)
  })

  it('a failed coverage read degrades to the own page', async () => {
    m.windows.value = { ok: false }
    await run()
    for (const arg of m.orArgs) expect(arg).not.toContain('det-cov')
  })
})
