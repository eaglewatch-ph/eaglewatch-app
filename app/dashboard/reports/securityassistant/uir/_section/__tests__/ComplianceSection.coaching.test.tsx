import { describe, it, expect, beforeEach, vi } from 'vitest'

// Wiring: the server component asks uirCoachingAudience() and hands the answer to the dashboard as showCoaching.
const audience = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: () => audience() }))

// A thenable, chainable query builder: every method returns itself, awaiting yields an empty result.
const builder: any = new Proxy({}, {
  get: (_t, k) => (k === 'then' ? (res: (v: unknown) => void) => res({ data: [], error: null }) : () => builder),
})
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => builder }) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => ({ isAdmin: true, stores: [], storeIds: [], detachmentIds: [] }) }))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: async () => false }))
vi.mock('@/lib/ai-grammar/pending', () => ({ classifyPendingRows: async () => ({ counts: {}, fields: {} }) }))
vi.mock('@/lib/uir/scope', () => ({
  resolveClientUirScopeChecked: async () => ({ ok: true, scope: ({ storeIds: [], clientDetachmentIdsAll: [], clientStoreIdsAll: [], clientId: 'c1' }) }),
  applyUirClientFilter: (q: unknown) => q,
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-03' }))
vi.mock('@/components/nav/UirTabBar', () => ({ default: () => null }))
vi.mock('../../compliance/UirComplianceDashboard', () => ({ default: () => null }))

import UirComplianceSection from '../ComplianceSection'
import UirComplianceDashboard from '../../compliance/UirComplianceDashboard'
import { UIR_SECTIONS } from '@/lib/uir/sections'

// Walk the returned element tree for the dashboard element (the section does not render children itself).
function findDashboard(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === UirComplianceDashboard) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const f = findDashboard(k)
    if (f) return f
  }
  return null
}
const run = async () => {
  const tree = await UirComplianceSection({
    searchParams: Promise.resolve({}), section: UIR_SECTIONS.mcdonalds, tabBar: null,
  })
  return findDashboard(tree)
}

beforeEach(() => audience.mockReset())

// MUTATION: hard-code showCoaching true (or drop the prop) -> one of these goes red.
describe('ComplianceSection wiring', () => {
  it('uirCoachingAudience() false ⇒ showCoaching={false}', async () => {
    audience.mockResolvedValue(false)
    expect((await run()).props.showCoaching).toBe(false)
  })
  it('uirCoachingAudience() true ⇒ showCoaching={true}', async () => {
    audience.mockResolvedValue(true)
    expect((await run()).props.showCoaching).toBe(true)
  })
})
