// lib/ci-stats/export-ai-rates.rls.test.ts
//
// R1-B1, export path: attachSaAiRates goes through the REAL getCiSaCorrectionRates, so the CI export's AI columns
// inherit the "only CIs the caller can read" filter. Only the edges are mocked: the viewer's cookie client (the RLS
// read), the service-role RPC and the auth/settings gates.
// MUTATION (performed, then reverted): drop p_report_ids from the action's RPC body -> this file red.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertActiveAccount = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const getGrammarModes = vi.hoisted(() => vi.fn())
const getAdminAccess = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const userRange = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes, grammarConfigured: () => true }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'is', 'gte', 'lt', 'eq', 'order']) q[m] = () => q
    q.range = () => userRange()
    q.rpc = async () => ({ data: false, error: null }) // ai_grammar_viewer_reads_all: not a read-all viewer
    return q
  },
}))

import { attachSaAiRates } from './export-ai-rates'

const X = 'c0000000-0000-4000-8000-0000000000aa'
const RESULT = { by_sa: [{ sa_id: 'sa1', name: 'Ana', filed: 3 }] } as never
const RANGE = { from: '2026-09-01', to: '2026-09-30' }
const rows = (r: unknown) => (r as { by_sa: Record<string, unknown>[] }).by_sa

beforeEach(() => {
  vi.clearAllMocks()
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'u1' })
  requireSectionView.mockResolvedValue({ ok: true, access: {} })
  // a head SA: the broader scope includes head-client stores/detachments the CI policy does not
  requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: ['s1', 's-head-client'], detachmentIds: ['d1', 'd-head-client'] })
  getGrammarModes.mockResolvedValue({ ci_review: 'on' })
  getAdminAccess.mockResolvedValue({ isSuperAdmin: false })
  rpc.mockResolvedValue({ data: [{ sa_id: 'sa1', checked: 1, proposed: 1, accepted: 0 }], error: null })
})

describe('attachSaAiRates inherits the readable-CI filter', () => {
  it('the RPC behind the export receives exactly the ids the viewer can read; the AI columns come from that result', async () => {
    userRange.mockResolvedValue({ data: [{ id: X }], error: null, status: 200 })
    const out = await attachSaAiRates(RESULT, RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_report_ids: [X], p_store_ids: ['s1', 's-head-client'], p_detachment_ids: ['d1', 'd-head-client'] })
    expect(rows(out)[0]).toMatchObject({ sa_id: 'sa1', ai_checked: 1, ai_proposed: 1, ai_accepted: 0 })
  })
  it('nothing readable -> no RPC, and the export comes back untouched (the AI keys are omitted)', async () => {
    userRange.mockResolvedValue({ data: [], error: null, status: 200 })
    const out = await attachSaAiRates(RESULT, RANGE)
    expect(rpc).not.toHaveBeenCalled()
    expect(out).toBe(RESULT)
  })
})
